/**
 * composer-archive child-session confirmation regression — node --test.
 *
 * Requirement: archiving a single session must recognize forks/sub-sessions (descendants via
 * parentSessionId) and offer two confirmation actions: "this session only" and "archive the N
 * children too" (the latter is the primary button). The pending-archive confirmation for a
 * running session does the same and hands childIds to the server-side queue.
 *
 * Pattern: mirror composer-archive.tsx into an isolated dir + stub sibling deps, bundle with
 * esbuild (react → minimal createElement tree stub), then call the component function directly
 * and drive the confirm callbacks.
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
export function getFeatures() { return {}; }
`;
const STORE_STUB = `
export const calls = { archive: [], rollbacks: [] };
export let store = { sessions: [], archived: [], running: new Set() };
let _kids = [];
let _outcome = { ok: true, skippedIds: [] };
export function __setStore(s) { store = s; }
export function __setKids(k) { _kids = k; }
export function __setArchiveOutcome(o) { _outcome = o; }
export function useStore() { return store; }
export function collectSubtreeIds() { return _kids; }
export function beginOptimisticRemoval(entries) { return () => { for (const e of entries) calls.rollbacks.push(e.id); }; }
export async function archiveSessions(ids) { calls.archive.push(ids); return _outcome; }
export async function hideExtSession() { return { ok: true }; }
`;
const CONFIRM_STUB = `
export const confirms = [];
export function showConfirm(opts) { confirms.push(opts); }
`;
const TOAST_STUB = `export function showToast() {}\n`;
const PENDING_STUB = `
export const calls = { arm: [], cancel: [], reset: [] };
export function resetViewIfArchived(id) { calls.reset.push(id); }
export function canonicalId(id) { return String(id ?? "").replace(/^pi:/, ""); }
export function usePendingArchive() { return { items: [] }; }
export async function armPending(...args) { calls.arm.push(args); return { mode: "pending", item: { sessionId: args[0] } }; }
export async function cancelPending(id) { calls.cancel.push(id); return "ok"; }
`;
const HELPERS_STUB = `
export function ensureReadability(c) { return c; }
export const SIc = () => null;
`;
const ARCHIVE_MENU_STUB = `export function openArchiveMenuAt() {}\n`;
const ENTRY = `
export * from "./composer-archive.tsx";
export { __setStore, __setKids, __setArchiveOutcome, calls as storeCalls } from "./store.ts";
export { confirms } from "./confirm-dialog.ts";
export { calls as pendingCalls } from "./pending-archive-state.ts";
`;

async function loadComposer(t) {
  const dir = mkdtempSync(join(tmpdir(), "sm-composer-archive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "client", "src");
  mkdirSync(src, { recursive: true });
  for (const file of ["composer-archive.tsx", "composer-archive.pure.ts"]) {
    writeFileSync(join(src, file), readFileSync(join(srcRoot, file), "utf8"));
  }
  writeFileSync(join(src, "host-shim.ts"), HOST_SHIM_STUB);
  writeFileSync(join(src, "store.ts"), STORE_STUB);
  writeFileSync(join(src, "confirm-dialog.ts"), CONFIRM_STUB);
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

function storeWith(ids) {
  return { sessions: ids.map((id) => ({ id })), archived: [], running: new Set() };
}

test("immediate archive with children: two actions, together archives the whole subtree", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["main", "child", "grand"]));
  mod.__setKids(["child", "grand"]);
  const tree = mod.ComposerArchiveButton({ sessionId: "main", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  const opts = mod.confirms.at(-1);
  assert.ok(opts, "confirm opened");
  assert.equal(opts.actions?.length, 1, "one secondary action (this session only)");
  assert.equal(opts.actions[0].label, "sm.composerArchiveOnly");
  assert.equal(opts.confirmLabel, "sm.composerArchiveTogether");

  await opts.onConfirm();
  assert.deepEqual(mod.storeCalls.archive.at(-1), ["main", "child", "grand"], "main first, then descendants");
  await opts.actions[0].onConfirm();
  assert.deepEqual(mod.storeCalls.archive.at(-1), ["main"], "secondary archives only the main session");
});

test("running children stay out of the archive batch and are reported", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore({ sessions: [{ id: "main" }, { id: "child" }, { id: "grand" }], archived: [], running: new Set(["pi:child"]) });
  mod.__setKids(["child", "grand"]);
  const tree = mod.ComposerArchiveButton({ sessionId: "main", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  const opts = mod.confirms.at(-1);
  assert.equal(opts.confirmLabel, "sm.composerArchiveTogether", "only the idle child counts");
  assert.match(opts.message, /sm\.composerArchiveChildrenRunning/, "the confirm says running children are skipped");
  await opts.onConfirm();
  assert.deepEqual(mod.storeCalls.archive.at(-1), ["main", "grand"], "running child excluded, idle grandchild kept");
});

test("a partially skipped batch rolls back only the skipped child", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["main", "child", "grand"]));
  mod.__setKids(["child", "grand"]);
  mod.__setArchiveOutcome({ ok: true, skippedIds: ["child"] });
  const tree = mod.ComposerArchiveButton({ sessionId: "main", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await mod.confirms.at(-1).onConfirm();
  assert.deepEqual(mod.storeCalls.rollbacks, ["child"], "only the skipped row rolls back");
  assert.deepEqual(mod.pendingCalls.reset, ["main"], "the main session was archived → view reset");
});

test("a skipped main session keeps the current view", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["main", "child"]));
  mod.__setKids(["child"]);
  mod.__setArchiveOutcome({ ok: true, skippedIds: ["main"] });
  const tree = mod.ComposerArchiveButton({ sessionId: "main", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await mod.confirms.at(-1).onConfirm();
  assert.deepEqual(mod.storeCalls.rollbacks, ["main"]);
  assert.deepEqual(mod.pendingCalls.reset, [], "main is still live → no view reset");
});

test("a skipped child in another spelling still rolls back the row", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["pi:main", "pi:child"]));
  mod.__setKids(["pi:child"]);
  mod.__setArchiveOutcome({ ok: true, skippedIds: ["child"] });
  const tree = mod.ComposerArchiveButton({ sessionId: "pi:main", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await mod.confirms.at(-1).onConfirm();
  assert.deepEqual(mod.storeCalls.rollbacks, ["pi:child"], "canonical match rolls the row back");
  assert.deepEqual(mod.pendingCalls.reset, ["main"], "the main session was archived → view reset");
});

test("a skipped main in another spelling keeps the current view", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["pi:main"]));
  mod.__setKids(["pi:child"]);
  mod.__setArchiveOutcome({ ok: true, skippedIds: ["main"] });
  const tree = mod.ComposerArchiveButton({ sessionId: "pi:main", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  await mod.confirms.at(-1).onConfirm();
  assert.deepEqual(mod.storeCalls.rollbacks, ["pi:main"]);
  assert.deepEqual(mod.pendingCalls.reset, [], "main is still live → no view reset");
});

test("immediate archive without children keeps the single-button confirm", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["solo"]));
  mod.__setKids([]);
  const tree = mod.ComposerArchiveButton({ sessionId: "solo", streaming: false, cwd: "/w" });
  await tree.props.onClick();
  const opts = mod.confirms.at(-1);
  assert.equal(opts.actions, undefined);
  assert.equal(opts.confirmLabel, "sm.archive");
  await opts.onConfirm();
  assert.deepEqual(mod.storeCalls.archive.at(-1), ["solo"]);
});

test("pending arm with children: two actions, together passes childIds to the server", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["main", "child"]));
  mod.__setKids(["child"]);
  const tree = mod.ComposerArchiveButton({ sessionId: "main", streaming: true, cwd: "/w" });
  await tree.props.onClick();
  const opts = mod.confirms.at(-1);
  assert.equal(opts.actions?.length, 1);
  assert.equal(opts.actions[0].label, "sm.pendingArmOnly");
  assert.equal(opts.confirmLabel, "sm.pendingArmTogether");

  await opts.onConfirm();
  assert.deepEqual(mod.pendingCalls.arm.at(-1), ["main", "/w", undefined, ["child"]]);
  await opts.actions[0].onConfirm();
  assert.deepEqual(mod.pendingCalls.arm.at(-1), ["main", "/w", undefined, []]);
});

test("pending arm without children keeps the original confirm", async (t) => {
  const mod = await loadComposer(t);
  mod.__setStore(storeWith(["solo"]));
  mod.__setKids([]);
  const tree = mod.ComposerArchiveButton({ sessionId: "solo", streaming: true, cwd: "/w" });
  await tree.props.onClick();
  const opts = mod.confirms.at(-1);
  assert.equal(opts.actions, undefined);
  assert.equal(opts.confirmLabel, "sm.pendingArmConfirmOk");
});

/* i18n coverage: every t("…") used by the confirm flows must exist in the full locale tables. */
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
