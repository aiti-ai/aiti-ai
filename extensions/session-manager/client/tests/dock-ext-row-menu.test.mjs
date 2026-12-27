/**
 * dock 左栏行「⋮」菜单：外部 agent 行（复合 id `<agent>:<sid>`）只给通用项。
 *
 * pi-only 入口（重命名/生成名字/移动到…/跨重启启动）读写宿主 pi 会话文件，
 * 复合 id 上解析不到文件——qoder 行点「生成名字」就是 404。ext 行改走
 * buildExtRowMenuItems（置顶 + 相关文档/引用/导出/时间线 + 扩展主题项）。
 *
 * 与 row-menu-detach.test.mjs 同一套 loader：镜像 row-menu.tsx，stub 兄弟模块，
 * esbuild 打包后断言行菜单的 key 集合。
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
export function createElement(type, props, ...children) { return { type, props }; }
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
export function t() { return undefined; }
export function apiUrl(p) { return p; }
export function getCtx() { return undefined; }
export function getExtService() { return undefined; }
`;
const HELPERS_STUB = `
export function ensureReadability(c) { return c; }
export function sessionTitle(s) { return s.title || s.id; }
export const SIc = () => null;
`;
const STORE_STUB = `
export function refreshSessions() {}
export function applySessionNameLocal() {}
`;
const STUBS = {
  "related-docs.ts": `export function showRelatedDocs() {}\n`,
  "toast.ts": `export function showToast() {}\n`,
  "export-dialog.tsx": `export function openExportDialog() {}\n`,
};
const CLIPBOARD_STUB = `export function copyText() { return Promise.resolve(true); }\n`;

async function loadRowMenu(t) {
  const dir = mkdtempSync(join(tmpdir(), "sm-ext-menu-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "client", "src");
  mkdirSync(join(src, "sidebar"), { recursive: true });
  writeFileSync(join(src, "row-menu.tsx"), readFileSync(join(srcRoot, "row-menu.tsx"), "utf8"));
  writeFileSync(join(src, "sidebar", "session-ref.ts"), readFileSync(join(srcRoot, "sidebar", "session-ref.ts"), "utf8"));
  writeFileSync(join(src, "session-owner.pure.ts"), readFileSync(join(srcRoot, "session-owner.pure.ts"), "utf8"));
  writeFileSync(join(src, "host-shim.ts"), HOST_SHIM_STUB);
  writeFileSync(join(src, "helpers.ts"), HELPERS_STUB);
  writeFileSync(join(src, "store.ts"), STORE_STUB);
  for (const [name, body] of Object.entries(STUBS)) writeFileSync(join(src, name), body);
  writeFileSync(join(src, "__test-entry.ts"), `export * from "./row-menu.tsx";\n`);
  const reactStub = join(dir, "react-stub.js");
  const runtimeStub = join(dir, "jsx-runtime-stub.js");
  writeFileSync(reactStub, REACT_STUB);
  writeFileSync(runtimeStub, JSX_RUNTIME_STUB);
  const clipboardStub = join(dir, "clipboard-stub.js");
  writeFileSync(clipboardStub, CLIPBOARD_STUB);
  const outfile = join(dir, "bundle.mjs");
  await build({
    entryPoints: [join(src, "__test-entry.ts")],
    bundle: true, format: "esm", platform: "node", jsx: "automatic",
    alias: {
      react: reactStub,
      "react/jsx-runtime": runtimeStub,
      "@aiti-ai/ext-shared/clipboard": clipboardStub,
    },
    outfile, logLevel: "silent",
  });
  return import(pathToFileURL(outfile).href);
}

const EXT_SESS = { id: "qodercn:04924dda-0429-47ee-8d43-33e053266356", agent: "qodercn", cwd: "D:/workspace/pi-web" };
const PI_ONLY = ["rename", "autoname", "move", "inprocess-start", "detach-start"];

test("外部行菜单没有 pi-only 入口，保留置顶与通用项", async (t) => {
  const mod = await loadRowMenu(t);
  const keys = mod.buildExtRowMenuItems({ sess: EXT_SESS, pin: { pinned: false, onToggle: () => {} } }).map((i) => i.key);
  assert.deepEqual(keys, ["pin", "sep", "insert-into-chat", "copy-id", "related-docs", "export-json", "sep", "timeline"]);
  for (const k of PI_ONLY) assert.equal(keys.includes(k), false, `${k} 不应出现在外部行菜单里`);
});

test("源支持按自身格式改名时（startRename 传入），ext 菜单给出重命名", async (t) => {
  const mod = await loadRowMenu(t);
  const keys = mod.buildExtRowMenuItems({
    sess: EXT_SESS,
    pin: { pinned: true, onToggle: () => {} },
    startRename: () => {},
  }).map((i) => i.key);
  assert.deepEqual(keys, ["pin", "rename", "sep", "insert-into-chat", "copy-id", "related-docs", "export-json", "sep", "timeline"]);
});

test("dock 行按 session.canRename 传入 startRename", () => {
  const src = readFileSync(join(srcRoot, "sidebar", "session-row.tsx"), "utf8");
  assert.match(src, /const canRename = !isPi && session\.canRename === true;/);
  assert.match(src, /\.\.\.\(canRename \? \{ startRename: \(\) => startRename\(\{ stopPropagation\(\) \{\} \}\) \} : \{\}\)/);
});

test("同一份通用尾部仍挂在 pi 全量菜单上（抽取无回归）", async (t) => {
  const mod = await loadRowMenu(t);
  const keys = mod.buildLivePiRowMenuItems({
    sess: { id: "11111111-1111-1111-1111-111111111111", cwd: "/tmp" },
    running: false, startRename: () => {}, onMove: () => {},
  }).map((i) => i.key);
  for (const k of ["rename", "autoname", "move", "detach-start", "related-docs", "insert-into-chat", "copy-id", "export-json", "timeline"]) {
    assert.ok(keys.includes(k), `pi 菜单应含 ${k}，实际 ${JSON.stringify(keys)}`);
  }
});

test("运行中的 pi 行仍提供生成名字，但隐藏移动到…与生命周期项", async (t) => {
  const mod = await loadRowMenu(t);
  const keys = mod.buildLivePiRowMenuItems({
    sess: { id: "11111111-1111-1111-1111-111111111111", cwd: "/tmp" },
    running: true, startRename: () => {}, onMove: () => {},
  }).map((i) => i.key);
  assert.ok(keys.includes("rename"), `运行中仍应能重命名，实际 ${JSON.stringify(keys)}`);
  assert.ok(keys.includes("autoname"), `运行中仍应能生成名字，实际 ${JSON.stringify(keys)}`);
  for (const k of ["move", "inprocess-start", "detach-start"]) {
    assert.equal(keys.includes(k), false, `${k} 在运行中应隐藏`);
  }
});

test("dock 行按 session.agent 选择菜单构建器", () => {
  const src = readFileSync(join(srcRoot, "sidebar", "session-row.tsx"), "utf8");
  assert.match(src, /const isPi = !session\.agent \|\| session\.agent === "pi";/);
  assert.match(src, /isPi\s*\n?\s*\? rm\.buildLivePiRowMenuItems\(/);
  assert.match(src, /: rm\.buildExtRowMenuItems\(\{/);
});

test("全部会话面板：ext 行按 canRename 给「重命名」，提交走 rename-ext", () => {
  const src = readFileSync(join(srcRoot, "sessions-panel.tsx"), "utf8");
  assert.match(src, /if \(sess\.canRename === true\) \{\s*\n\s*items\.push\(\{\s*\n\s*key: "rename"/);
  assert.match(src, /apiUrl\("\/api\/extensions\/session-manager\/rename-ext"\)/);
  assert.match(src, /const isPi = !sess\?\.agent \|\| sess\.agent === "pi";/);
});

test("菜单项打开行内改名时，closeRowMenu 的延迟聚焦不得抢走输入框焦点", () => {
  // 事故（2026-12-11）：点「重命名」后 closeRowMenu(true) 的 0ms 定时把焦点还给 ⋮，
  // 刚挂载并 autoFocus 的输入框立刻 blur → onBlur 用种子值提交，改名对话框一闪而过。
  const src = readFileSync(join(srcRoot, "row-menu.tsx"), "utf8");
  assert.match(src, /active\.tagName === "INPUT" \|\| active\.tagName === "TEXTAREA" \|\| active\.isContentEditable/);
});
