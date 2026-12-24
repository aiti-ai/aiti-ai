/**
 * composer archive button → shared archive options menu (2026-12-21 unification).
 *
 * Requirement: the composer toolbar archive button no longer runs its own confirmation
 * flows. Everything except a pending entry opens the shared 📦 ArchiveMenu:
 *   - idle / running pi session → openArchiveMenuAt(rowId, trigger, { running });
 *   - external-source row      → the same menu (its own remove / true-archive items);
 *   - pending entry            → click cancels the pending archive (the only direct action).
 * Running sessions get the three archive items only (no delete) inside the menu; that branch
 * lives in archive-menu and is covered by archive-menu-extrow.test.mjs.
 *
 * Pattern: mirror composer-archive.tsx into an isolated dir + stub sibling deps, bundle with
 * esbuild (react → minimal createElement tree stub), then call the component function directly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..", "src");

const REACT_STUB = `
export const Fragment = Symbol.for("react.fragment");
export function createElement(type, props, ...children) {
  const p = { ...(props || {}) };
  if (children.length) p.children = children.length === 1 ? children[0] : children;
  return { type, props: p };
}
export function useState(v) { return [typeof v === "function" ? v() : v, () => {}]; }
export const useEffect = () => {};
export const useLayoutEffect = () => {};
export const useRef = (v) => ({ current: v ?? null });
export const useMemo = (f) => f();
export const useCallback = (f) => f;
export const memo = (f) => f;
`;
const JSX_RUNTIME_STUB = `
export const Fragment = Symbol.for("react.fragment");
export const jsx = (type, props) => ({ type, props });
export const jsxs = jsx;
export const jsxDEV = jsx;
`;
const HOST_SHIM_STUB = `
export function t(key) { return key; }
`;
const STORE_STUB = `
export let store = { sessions: [], archived: [], running: new Set() };
export function __setStore(s) { store = s; }
export function useStore() { return store; }
export function beginOptimisticRemoval() { return () => {}; }
export async function hideExtSession() { return { ok: true }; }
`;
const TOAST_STUB = `export function showToast() {}\n`;
const PENDING_STUB = `
export const calls = { cancel: [], reset: [] };
let _items = [];
export function __setPending(items) { _items = items; }
export function usePendingArchive() { return { items: _items }; }
export function canonicalId(id) { return String(id ?? "").replace(/^pi:/, ""); }
export function resetViewIfArchived() {}
export async function cancelPending(id) { calls.cancel.push(id); return "ok"; }
`;
const HELPERS_STUB = `
export function ensureReadability(c) { return c; }
export const SIc = () => null;
`;
const ARCHIVE_MENU_STUB = `
export const calls = [];
export function openArchiveMenuAt(id, el, opts) { calls.push([id, opts]); }
`;
const ENTRY = `
export * from "./composer-archive.tsx";
export { __setStore } from "./store.ts";
export { calls as menuCalls } from "./archive-menu.ts";
export { calls as pendingCalls, __setPending } from "./pending-archive-state.ts";
`;

async function loadComposer(t) {
  const dir = mkdtempSync(join(tmpdir(), "sm-composer-archive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "client", "src");
  mkdirSync(src, { recursive: true });
  for (const file of ["composer-archive.tsx", "composer-archive.pure.ts", "chat-session-binding.ts"]) {
    writeFileSync(join(src, file), readFileSync(join(srcRoot, file), "utf8"));
  }
  writeFileSync(join(src, "host-shim.ts"), HOST_SHIM_STUB);
  writeFileSync(join(src, "store.ts"), STORE_STUB);
  writeFileSync(join(src, "toast.ts"), TOAST_STUB);
  writeFileSync(join(src, "pending-archive-state.ts"), PENDING_STUB);
  writeFileSync(join(src, "archive-menu.ts"), ARCHIVE_MENU_STUB);
  writeFileSync(join(src, "helpers.ts"), HELPERS_STUB);
  writeFileSync(join(src, "__test-entry.ts"), ENTRY);
  const reactStub = join(dir, "react-stub.js");
  const runtimeStub = join(dir, "jsx-runtime-stub.js");
  writeFileSync(reactStub, REACT_STUB);
  writeFileSync(runtimeStub, JSX_RUNTIME_STUB);
  const outfile = join(dir, "bundle.mjs");
  await build({
    entryPoints: [join(src, "__test-entry.ts")],
    bundle: true, format: "esm", platform: "node", jsx: "automatic",
    alias: { react: reactStub, "react/jsx-runtime": runtimeStub },
    outfile, logLevel: "silent",
  });
  return import(pathToFileURL(outfile).href);
}

/** The lazy chunk import in openMenu resolves on a microtask chain; one macrotask flushes it. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("idle pi session: the archive button opens the shared menu (not a confirm)", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore({ sessions: [{ id: "solo" }], archived: [], running: new Set() });
  const tree = mod.ComposerArchiveButton({ sessionId: "solo", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await flush();
  assert.deepEqual(mod.menuCalls.at(-1), ["solo", { running: false }]);
});

test("running session (streaming): the menu is told it is running", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore({ sessions: [{ id: "main" }], archived: [], running: new Set() });
  const tree = mod.ComposerArchiveButton({ sessionId: "main", streaming: true, cwd: "/w" });
  await tree.props.onClick();
  await flush();
  assert.deepEqual(mod.menuCalls.at(-1), ["main", { running: true }]);
});

test("running session (running set, prefixed id): still recognized", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore({ sessions: [{ id: "pi:main" }], archived: [], running: new Set(["pi:main"]) });
  const tree = mod.ComposerArchiveButton({ sessionId: "pi:main", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await flush();
  assert.deepEqual(mod.menuCalls.at(-1), ["pi:main", { running: true }]);
});

test("external-source row: opens the same menu", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore({ sessions: [{ id: "qoder:s1", agent: "qoder" }], archived: [], running: new Set() });
  const tree = mod.ComposerArchiveButton({ sessionId: "qoder:s1", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await flush();
  assert.deepEqual(mod.menuCalls.at(-1), ["qoder:s1", { running: false }]);
});

test("pending entry: a click cancels it and opens no menu", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore({ sessions: [{ id: "solo" }], archived: [], running: new Set() });
  mod.__setPending([{ sessionId: "solo" }]);
  const tree = mod.ComposerArchiveButton({ sessionId: "solo", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await flush();
  assert.deepEqual(mod.pendingCalls.cancel, ["solo"]);
  assert.equal(mod.menuCalls.length, 0);
});

test("no session id: the button does not render", async (t) => {
  const mod = await loadComposer(t);
  assert.equal(mod.ComposerArchiveButton({ sessionId: null }), null);
});

/* i18n coverage: every t("…") used by the button / pending state must exist in the locale tables. */
function localeTables(indexSrc) {
  const lines = indexSrc.split("\n");
  const start = lines.findIndex((l) => /^\s*i18n: \{$/.test(l));
  const ind = lines[start].match(/^\s*/)[0].length;
  const isEnd = new RegExp(`^\\s{${ind}}\\},?$`);
  const isLoc = new RegExp(`^\\s{${ind + 2}}"?([A-Za-z]{2}(?:-[A-Za-z]{2})?)"?: \\{$`);
  const isKey = new RegExp(`^\\s{${ind + 4}}"([^"]+)"\\s*:`);
  const tables = {};
  let cur = null;
  for (let i = start + 1; i < lines.length && !isEnd.test(lines[i]); i++) {
    const loc = lines[i].match(isLoc);
    if (loc) { cur = tables[loc[1]] = new Set(); continue; }
    const key = lines[i].match(isKey);
    if (key && cur) cur.add(key[1]);
  }
  return tables;
}

test("composer archive / pending keys exist in en, zh-CN and zh-TW", () => {
  const files = ["composer-archive.tsx", "pending-archive-state.ts"];
  const used = files.flatMap((f) =>
    [...readFileSync(join(srcRoot, f), "utf8").matchAll(/\bt\("([^"]+)"/g)].map((m) => m[1]));
  const tables = localeTables(readFileSync(join(here, "..", "..", "index.ts"), "utf8"));
  for (const l of ["en", "zh-CN", "zh-TW"]) {
    // zh-TW is a partial translation: the size guard only proves the parser found the table.
    assert.ok(tables[l]?.size > 100, `locale table parse failed: ${l}`);
    for (const key of new Set(used)) {
      assert.ok(tables[l].has(key), `${key} missing from ${l}`);
    }
  }
});
