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

/** DI 方案 P2：注册跨扩展客户端服务（ctx.registerExtService 的 shim 封装；返回 disposer，旧宿主返回 null） */
export function regSvc(key: string, impl: unknown): (() => void) | null {
  const c = _ctx as any;
  return typeof c?.registerExtService === "function" ? c.registerExtService(key, impl) : null;
}

/** getTopicItems(topic): synchronous cross-extension topic providers (registered at client boot). */
export function getTopicItems<T = unknown>(topic: string): T[] {
  const fn = (_ctx as any)?.getTopicItems as ((topic: string) => T[]) | undefined;
  try { return fn ? fn(topic) : []; } catch { return []; }
}

/** ensureMaterialized(id): materialize a lazy extension client on demand. */
export function ensureMaterialized(id: string): Promise<boolean> {
  const fn = (_ctx as any)?.ensureMaterialized as ((id: string) => Promise<boolean>) | undefined;
  return typeof fn === "function" ? fn(id) : Promise.resolve(false);
}
function c<T = (...args: never[]) => unknown>(name: string): T {
  return ((_ctx?.[name] as T) ?? (() => undefined as never)) as T;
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
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** addImages(files): attach the image to the chat composer (no send); false when no composer is mounted. */
export function addImages(files: File[]): boolean {
  const fn = _ctx?.addImages as ((files: File[]) => boolean) | undefined;
  return typeof fn === "function" ? fn(files) : false;
}

/** appendText(text): append text to the chat composer (no send); false when no composer is mounted. */
export function appendText(text: string): boolean {
  const fn = _ctx?.appendText as ((text: string) => void | Promise<void>) | undefined;
  if (typeof fn !== "function") return false;
  void fn(text);
  return true;
}

/** getFeatures(): effective extension feature state (declared defaults applied). */
export function getFeatures(): Record<string, unknown> {
  const fn = _ctx?.getFeatures as (() => Record<string, unknown>) | undefined;
  return fn ? fn() : {};
}

/** onFeatureChange(cb): subscribe to extman feature toggles; returns the unsubscribe. */
export function onFeatureChange(cb: () => void): () => void {
  const fn = _ctx?.onFeatureChange as ((cb: () => void) => () => void) | undefined;
  return fn ? fn(cb) : () => {};
}

/** t(key, params?)：扩展 i18n 翻译（index.ts ui.i18n 里的词条）。 */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}

// ---------- 路径票据（安全基线：文件路径不进 URL，access log 不泄露路径） ----------
// 服务端票据 1h 滑动过期且扩展 reload 即整体失效——客户端缓存不能无限期复用，
// 按 expiresIn 提前 5min 过期（保守值；服务端滑动续期只会长不会短）。
type EditorTicketEntry = { ticket: string; exp: number };
const EDITOR_TICKET_CLIENT_TTL_MARGIN_MS = 5 * 60 * 1000;
const _editorTicketCache = new Map<string, EditorTicketEntry>();
const _editorTicketInflight = new Map<string, Promise<string>>();
/** Cache key includes the ticket root: the same file can be previewed under different namespaces. */
function ticketKey(filePath: string, root?: string): string {
  return String(filePath) + (root ? "\0" + String(root) : "");
}
/** aiti-editor 扩展 API 基地址（basePath 感知）。 */
export function editorBase(): string {
  return apiUrl("/api/extensions/aiti-editor");
}
/** Issue/reuse a path ticket (server TTL 1h sliding; force=fresh; root=preview namespace root). */
export async function ensureEditorTicket(filePath: string, root?: string, force = false): Promise<string> {
  const key = ticketKey(filePath, root);
  if (!force) {
    const hit = _editorTicketCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.ticket;
    if (hit) _editorTicketCache.delete(key);
    const inflight = _editorTicketInflight.get(key);
    if (inflight) return inflight;
  }
  const pr = fetch(editorBase() + "/ticket", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(root ? { filePath, root } : { filePath }),
  })
    .then((r) => r.json())
    .then((d: { ticket?: string; error?: string; expiresIn?: number }) => {
      if (!d.ticket) throw new Error(d.error || t("ticket 签发失败"));
      const ttl = (typeof d.expiresIn === "number" && d.expiresIn > 0 ? d.expiresIn * 1000 : 3600_000)
        - EDITOR_TICKET_CLIENT_TTL_MARGIN_MS;
      _editorTicketCache.set(key, { ticket: d.ticket, exp: Date.now() + Math.max(ttl, 60_000) });
      _editorTicketInflight.delete(key);
      return d.ticket as string;
    })
    .catch((e) => { _editorTicketInflight.delete(key); throw e; });
  if (!force) _editorTicketInflight.set(key, pr);
  return pr;
}
/**
 * Rewrite legacy endpoints carrying ?filePath= into /t/<ticket>/<endpoint> (other query params kept as-is). // cjk-ok
 * force=true forces a fresh ticket: the server-side ticket map is cleared on extension reload / dev HMR // cjk-ok
 * while this page still caches the old ticket (up to 55min), so callers retry after a 403. // cjk-ok
 */
export async function ticketedEditorPath(p: string, force = false): Promise<string> {
  const qIdx = p.indexOf("?");
  const qs = new URLSearchParams(qIdx >= 0 ? p.slice(qIdx + 1) : "");
  const path = qIdx >= 0 ? p.slice(0, qIdx) : p;
  const fp = qs.get("filePath") || qs.get("archivePath") || "";
  if (!fp) return p;
  qs.delete("filePath");
  qs.delete("archivePath");
  const ticket = await ensureEditorTicket(fp, undefined, force);
  const rest = qs.toString();
  return `/t/${ticket}${path}${rest ? "?" + rest : ""}`;
}
