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

// 模块级 ctx（entry.tsx 的 register 时设置；组件渲染时读取）
let _ctx: Record<string, unknown> | null = null;
/**
 * 薄壳拆分后 host-shim 存在多份模块实例（批量包内联的 shell 副本 / panels chunk 自己的
 * 副本 / panels 经相对 import 拉起的 entry 文件副本）——每份实例的 __setCtx 只写自己的
 * `_ctx`。把宿主 ctx 同时挂 globalThis，未注入过的副本按需回读，否则它们拿到的 hooks
 * 全是 undefined（拆包后实测：`v is not a function or its return value is not iterable`）。
 */
function getCtx(): Record<string, unknown> | null {
  if (_ctx) return _ctx;
  try { return ((globalThis as any).__aitiGitTraceHostCtx as Record<string, unknown>) ?? null; } catch { return null; }
}
export function __setCtx(ctx: Record<string, unknown>): void {
  _ctx = ctx;
  try { (globalThis as any).__aitiGitTraceHostCtx = ctx; } catch { /* 隐私模式等：忽略 */ }
}

/** DI 方案 P2：跨扩展客户端服务读取（ctx.getExtService 的 shim 封装；提供方懒加载/缺席 → undefined，消费方必须降级） */
export function extSvc<T = unknown>(key: string): T | undefined {
  return (getCtx() as any)?.getExtService?.(key) as T | undefined;
}

/** Lazy-load v2: explicitly materialize another extension's client (aiti-git-review etc.
 *  load on demand — their services register only after the client loads, so materialize
 *  before any cross-extension call. Old hosts without the channel → undefined. */
export function extEnsureMaterialized(id: string): Promise<boolean> | undefined {
  const r = (getCtx() as any)?.ensureMaterialized?.(id);
  return r instanceof Promise ? r : undefined;
}

/** Subscribe to cross-extension client service up/down (ctx.onExtServiceChange shim;
 *  old hosts without the channel → null). */
export function onSvcChange(cb: (key: string, phase: "up" | "down") => void): (() => void) | null {
  const fn = getCtx()?.onExtServiceChange as ((cb: (key: string, phase: "up" | "down") => void) => (() => void)) | undefined;
  return typeof fn === "function" ? fn(cb) : null;
}

/** DI 方案 P2：注册跨扩展客户端服务（ctx.registerExtService 的 shim 封装；返回 disposer，旧宿主返回 null） */
export function regSvc(key: string, impl: unknown): (() => void) | null {
  const c = getCtx() as any;
  return typeof c?.registerExtService === "function" ? c.registerExtService(key, impl) : null;
}
function c<T = (...args: never[]) => unknown>(name: string): T {
  return ((getCtx()?.[name] as T) ?? (() => undefined as never)) as T;
}

// ---------- react 兼容导出（esbuild alias react → 本 shim） ----------
// React 的 Fragment 类型是 Symbol.for("react.fragment")——传给宿主 h 即生成真 Fragment。
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  return c("h").call(null, ...args);
}

/** createPortal(children, container) — delegate to the host's React portal (ctx.createPortal);
 *  returns children unchanged when the host offers no portal → caller renders in place. */
export function createPortal(children: unknown, container: Element | DocumentFragment): unknown {
  const fn = _ctx?.createPortal as ((c: unknown, el: Element | DocumentFragment) => unknown) | undefined;
  return typeof fn === "function" ? fn(children, container) : children;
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
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c<(fn: () => unknown, deps?: unknown[]) => unknown>("useEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);

// ---------- 宿主工具委托（按需增删） ----------
/** apiUrl(p)：把相对路径拼成当前 basePath 下的完整 API URL（多实例 /dev 前缀安全）。 */
export function apiUrl(p: string): string {
  const fn = getCtx()?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?)：扩展 i18n 翻译（index.ts ui.i18n 里的词条）。 */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = getCtx()?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}
/** appendText(text)：把文本注入 AI 输入框（plan-first「一键插入」同通道；旧宿主无此方法 → 静默跳过）。 */
export function appendText(text: string): void {
  const fn = getCtx()?.appendText as ((text: string) => void) | undefined;
  try { if (typeof fn === "function") fn(text); } catch { /* 宿主未就绪时忽略 */ }
}
/** openFile(path, fileName?, options?): open a file tab in the right dock (ctx.openFile, same dock as aiti-doc-center / aiti-folder; silently skipped on hosts without the capability). options.atRevision opens a historical version (read-only). */
export function openFile(path: string, fileName?: string, options?: Record<string, unknown>): void {
  const fn = getCtx()?.openFile as ((path: string, fileName?: string, options?: Record<string, unknown>) => void) | undefined;
  try { if (typeof fn === "function") fn(path, fileName, options); } catch { /* host not ready — ignore */ }
}
