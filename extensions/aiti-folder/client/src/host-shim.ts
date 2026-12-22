/**
 * host-shim —— JSX client bundle 的宿主桥（共享模板通用版）。
 *
 * 为什么需要它：浏览器不认识 JSX，扩展 client 要写 JSX 必须经过 esbuild 预编译
 * （vite lib mode）。esbuild 的 JSX 自动运行时（jsx: "automatic"）会生成
 * `jsx(type, props)` 调用，默认指向 React。但 pi-web 的扩展 client 不是 React——
 * 宿主经 register(ctx) 传入的是自己的渲染原语（h / useState / useEffect / apiUrl…）。
 *
 * 所以这里用 vite 的 resolve.alias 把 react / react/jsx-runtime 重定向到本 shim：
 *   组件里 import react 的 hooks → 本 shim 的 createElement/useState/… → 委托 ctx。
 * 产物里零 React 引用，宿主保持单渲染实例，npm 生态组件（只要用标准 react hooks）
 * 也能直接打包进来用。
 *
 * 使用：entry.tsx 的 register(ctx) 里第一件事调 `__setCtx(ctx)`（任何 JSX 渲染前）。
 * 需要的字段（apiUrl/t/useRef/useMemo…）按需在这里加一行委托即可。
 */
import { lastSeg } from "./lib";

// 模块级 ctx（entry.tsx 的 register 时设置；组件渲染时读取）
let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }

/** DI 方案 P2：跨扩展客户端服务读取（ctx.getExtService 的 shim 封装；提供方懒加载/缺席 → undefined，消费方必须降级） */
export function extSvc<T = unknown>(key: string): T | undefined {
  return (_ctx as any)?.getExtService?.(key) as T | undefined;
}

/** One action button on a toast (Undo, View…). The toast closes before it runs. */
export interface HostToastAction { id: string; label: string; onClick: () => void; }
/** The host toast's structured options (see pi-web's HostToastOptions). */
export interface HostToastOptions {
  ms?: number;
  detail?: string;
  note?: string;
  tone?: "success" | "error" | "warn" | "info";
  actions?: HostToastAction[];
}

/** The system's one toast queue (`pi-web.toast`). An old host without the
 *  service gets a console line instead of a silent loss. */
export function showToast(text: string, opts?: number | HostToastOptions): void {
  const o = typeof opts === "number" ? { ms: opts } : opts;
  try {
    const svc = extSvc<{ show?: (t: string, o?: HostToastOptions) => unknown }>("pi-web.toast");
    if (svc?.show) { svc.show(text, o); return; }
  } catch { /* old host: fall through */ }
  if (typeof console !== "undefined") console.info("[toast]", text, o ?? "");
}

/** 懒加载 v2：显式物化其他扩展的 client（aiti-git-review 等按需加载扩展，
 *  服务注册发生在其 client 加载后——跨扩展调用前先物化。旧宿主无此通道 → undefined。 */
export function extEnsureMaterialized(id: string): Promise<boolean> | undefined {
  const r = (_ctx as any)?.ensureMaterialized?.(id);
  return r instanceof Promise ? r : undefined;
}

/** Subscribe to cross-extension client service up/down (ctx.onExtServiceChange shim; old hosts → null). */
export function extOnSvcChange(cb: (key: string, phase: "up" | "down") => void): (() => void) | null {
  const fn = (_ctx as any)?.onExtServiceChange as ((cb: (key: string, phase: "up" | "down") => void) => (() => void)) | undefined;
  return typeof fn === "function" ? fn(cb) : null;
}

/** DI 方案 P2：注册跨扩展客户端服务（ctx.registerExtService 的 shim 封装；返回 disposer，旧宿主返回 null） */
export function regSvc(key: string, impl: unknown): (() => void) | null {
  const c = _ctx as any;
  return typeof c?.registerExtService === "function" ? c.registerExtService(key, impl) : null;
}
function c<T = (...args: never[]) => unknown>(name: string): T {
  return ((_ctx?.[name] ?? (() => undefined as never))) as T; // cast: the ctx bag is untyped at rest
}

// ---------- react 兼容导出（esbuild alias react → 本 shim） ----------
// React 的 Fragment 类型是 Symbol.for("react.fragment")——传给宿主 h 即生成真 Fragment。
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  return c("h").call(null, ...args);
}
// 自动运行时 jsx(type, props, key)——key 是独立第三参；宿主 h() = React.createElement
// 的第三参是 **children**。直接透传会把 key 当子元素（元素 key 丢失 + key 值覆盖
// props.children 成为真实内容）。因此必须把 key 合并回 props。
function mergeKey(args: unknown[]): unknown[] {
  const [type, props, key, ...rest] = args;
  if (props && typeof props === "object") {
    // key 一律合并进 props，createElement 恒收 (type, config) 两参：
    // 有 key → config.key 由 React 读为元素 key；key 为 undefined/null → 也必须剥掉第三参——
    // 否则 createElement(type, config, undefined) 按 legacy 语义（第三参=children）用 undefined
    // 覆盖 props.children，元素内容整体丢失（实证：aiti-editor ⋯ 菜单 key=undefined 的项全部空白）。
    const merged: Record<string, unknown> = { ...(props as Record<string, unknown>) };
    if (key !== undefined && key !== null) merged.key = key;
    return [type, merged, ...rest];
  }
  return args;
}
export const jsx = (...args: unknown[]) => createElement(...mergeKey(args));
export const jsxs = (...args: unknown[]) => {
  // React 自动运行时语义：jsxs（静态多子元素）创建时会对每个子元素调用
  // validateChildKeys → 标记 _store.validated = 1（"已校验，勿再告警"）。宿主 h()
  // 是 React.createElement，但它只创建元素、不做这个标记——不补的话，
  // `<div><A/><B/></div>` 这类“静态兄弟元素”（JSX 里无需写 key，React 自动运行时
  // 本应抑制该警告）会被 React 误报 “Each child in a list should have a unique key”
  // （dev-only，按 owner 去重一次）。值必须是 1（2 是另一特殊标记，仍会告警）。
  const props = (args as [unknown, { children?: unknown } | undefined, ...unknown[]])[1];
  const children = props?.children;
  if (Array.isArray(children)) {
    for (const c of children) {
      if (c && typeof c === "object" && (c as { _store?: { validated?: number } })._store) {
        (c as { _store: { validated: number } })._store.validated = 1;
      }
    }
  }
  return createElement(...mergeKey(args));
};

// ---------- React hooks 委托（按需增删） ----------
export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c<(...a: unknown[]) => unknown>("useEffect")(fn, deps);
export const useLayoutEffect = (fn: () => unknown, deps?: unknown[]) => c<(...a: unknown[]) => unknown>("useLayoutEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);
export const useSyncExternalStore = <T>(sub: () => () => void, get: () => T, getServer?: () => T) => c<(...a: unknown[]) => T>("useSyncExternalStore")(sub, get, getServer);

// ---------- 宿主工具委托（按需增删） ----------
/** apiUrl(p)：把相对路径拼成当前 basePath 下的完整 API URL（多实例 /dev 前缀安全）。 */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?)：扩展 i18n 翻译（index.ts ui.i18n 里的词条）。 */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}
/** getLocale()：current UI locale (follows the host language setting; navigator fallback). */
export function getLocale(): string {
  const fn = _ctx?.getLocale as (() => string) | undefined;
  return typeof fn === "function" ? fn() : (typeof navigator !== "undefined" ? navigator.language : "en");
}
/** getFileTabs()：当前打开 tab 清单（数组序=打开序；批量关闭原语；宿主未提供时返回空数组）。 */
export function getFileTabs(): { id: string; filePath: string; kind?: "file" | "folder"; pinned?: boolean }[] {
  const fn = _ctx?.getFileTabs as (() => unknown[]) | undefined;
  return typeof fn === "function" ? ((fn() || []) as ReturnType<typeof getFileTabs>) : [];
}
/** closeFileTabs(ids)：关闭指定 tab（仅状态移除+激活位重排；钉住保护由调用方负责）。 */
export function closeFileTabs(ids: string[]): void {
  const fn = _ctx?.closeFileTabs as ((ids: string[]) => void) | undefined;
  if (typeof fn === "function") fn(ids);
}
/** openFile(path, fileName?)：宿主打开文件标签页（sidebar 文件 dock 区块回调缺省用）。
 *  fileName 兜底 lastSeg(path)：宿主 handleOpenFile 的 fileName 为 tab.label 原料，缺省会
 *  致 FileIcons.getFileIcon(undefined) 崩溃（2026-09-15 dev 实捩：文件夹树点文件白屏）。 */
export function openFile(path: string, fileName?: string, options?: { modeHint?: "diff"; select?: boolean; lines?: { start: number; end: number } }): boolean {
  const fn = _ctx?.openFile as ((p: string, f?: string, o?: unknown) => void) | undefined;
  if (typeof fn !== "function") return false;
  fn(path, fileName ?? lastSeg(path), options);
  return true;
}
/** openFileDiff(path, fileName?)：以 git diff 视图打开文件（宿主 modeHint:"diff"，
 *  monaco diff 编辑器显示工作区 vs 暂存/HEAD——「查看 Git Diff」直达，不建审核任务）。 */
export function openFileDiff(path: string, fileName?: string): void {
  openFile(path, fileName, { modeHint: "diff" });
}
/** openFolder(path, folderName?)：宿主打开文件夹标签页（sidebar 文件 dock 区块回调缺省用）。 */
export function openFolder(path: string, folderName?: string): void {
  const fn = _ctx?.openFolder as ((p: string, f?: string) => void) | undefined;
  if (typeof fn === "function") fn(path, folderName ?? lastSeg(path));
}
/** getFeatures()：本扩展 feature 状态快照（boolean/string；extman 改动即时反映）。
 *  注意：folder-dock 被双 bundle 内联——配额强制只在 session-manager 侧发生，
 *  故 sidebar.folder-quota 声明在 session-manager（getFeatures 只读声明方自己的）。 */
export function getFeatures(): Record<string, boolean | string> {
  const fn = _ctx?.getFeatures as (() => Record<string, boolean | string>) | undefined;
  return typeof fn === "function" ? (fn() || {}) : {};
}

/** createPortal(children, container) — delegate to the host's React portal. */
export function createPortal(children: unknown, container: Element | DocumentFragment): unknown {
  const fn = (_ctx as any)?.createPortal as ((c: unknown, el: Element | DocumentFragment) => unknown) | undefined;
  return typeof fn === "function" ? fn(children, container) : children;
}
