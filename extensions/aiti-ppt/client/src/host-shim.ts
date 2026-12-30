/**
 * host-shim - bridge between the JSX client bundle and the pi-web host.
 *
 * Browsers do not understand JSX, so the extension client is precompiled by
 * esbuild (vite lib mode). The automatic JSX runtime emits `jsx(type, props)`
 * calls that normally point at React - but a pi-web extension client is not
 * React: the host passes its own render primitives (h / useState / useEffect /
 * apiUrl...) into register(ctx).
 *
 * vite aliases react and react/jsx-runtime to this shim, so hooks imported from
 * "react" resolve to the delegates below. The bundle contains no React copy and
 * the host keeps a single renderer; npm components that only use standard React
 * hooks can still be bundled.
 *
 * Usage: entry.tsx calls `__setCtx(ctx)` first in register(ctx), before any JSX
 * renders. Add one delegate line here for every host field you need.
 */

// Module-level ctx: set in register(), read while components render.
let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }
function c<T = (...args: never[]) => unknown>(name: string): T {
  return ((_ctx?.[name] as T) ?? (() => undefined as never)) as T;
}

// ---------- React-compatible exports (esbuild aliases react here) ----------
// React's Fragment is Symbol.for("react.fragment"); passing it to the host h() renders a real Fragment.
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  return c<(...a: unknown[]) => unknown>("h").call(null, ...args);
}
// Automatic runtime: jsx(type, props, key) - key is a separate third argument, while
// the host h() (= React.createElement) treats its third argument as *children*.
// Forwarding blindly would turn the key into a child element (losing the element key
// and replacing props.children with the key value), so merge the key back into props.
function mergeKey(args: unknown[]): unknown[] {
  const [type, props, key, ...rest] = args;
  if (props && typeof props === "object") {
    // Always call createElement with exactly (type, config): a defined key becomes
    // config.key; an undefined/null key must still drop the third argument, otherwise
    // createElement(type, config, undefined) uses legacy semantics (third arg = children)
    // and wipes props.children (observed: every aiti-editor "..." menu item went blank).
    const merged: Record<string, unknown> = { ...(props as Record<string, unknown>) };
    if (key !== undefined && key !== null) merged.key = key;
    return [type, merged, ...rest];
  }
  return args;
}
export const jsx = (...args: unknown[]) => createElement(...mergeKey(args));
export const jsxs = (...args: unknown[]) => {
  // React's automatic runtime marks every child of a static multi-child element as
  // _store.validated = 1 after validateChildKeys, suppressing the dev-only
  // "Each child in a list should have a unique key" warning. The host h() creates
  // elements but does not set that mark, so replicate it: value must be 1
  // (2 is a different marker and still warns).
  const props = (args as [unknown, { children?: unknown } | undefined, ...unknown[]])[1];
  const children = props?.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (child && typeof child === "object" && (child as { _store?: { validated?: number } })._store) {
        (child as { _store: { validated: number } })._store.validated = 1;
      }
    }
  }
  return createElement(...mergeKey(args));
};

// ---------- React hooks delegated to the host (add/remove as needed) ----------
export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c<(fn: () => unknown, deps?: unknown[]) => unknown>("useEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useLayoutEffect = (fn: () => unknown, deps?: unknown[]) => c<(fn: () => unknown, deps?: unknown[]) => unknown>("useLayoutEffect")(fn, deps);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);

// ---------- Host utilities (add/remove as needed) ----------
/** getLocale(): current host UI locale (follows the pi-web language setting; navigator fallback). */
export function getLocale(): string {
  const fn = _ctx?.getLocale as (() => string) | undefined;
  if (typeof fn === "function") {
    try {
      const v = fn();
      if (typeof v === "string" && v.trim()) return v;
    } catch { /* fall through */ }
  }
  try { return String((globalThis as any).localStorage?.getItem?.("pi-locale") || (typeof navigator !== "undefined" ? navigator.language : "") || "en"); } catch { return "en"; }
}
/** apiUrl(p): prefix a relative path with the current basePath (safe for multi-instance /dev). */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?): extension i18n lookup (entries declared in index.ts ui.i18n). */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}

/** Portal helper for fixed overlays (falls back to inline rendering on an old host). */
export function createPortal(children: unknown, container: Element): unknown {
  const fn = (_ctx as any)?.createPortal as ((children: unknown, container: Element) => unknown) | undefined;
  return typeof fn === "function" ? fn(children, container) : children;
}

/** Open a folder tab in the host's file panel (display-only; does not change cwd). */
export function openFolder(path: string, name?: string): void {
  const fn = (_ctx as any)?.openFolder as ((p: string, n?: string) => unknown) | undefined;
  if (typeof fn !== "function" || !path) return;
  const fallback = String(path).split(/[\\/]/).filter(Boolean).pop() || path;
  try { void fn(path, name || fallback); } catch { /* ignore */ }
}
/** Open a file tab through the host API. */
export function openFile(path: string, name?: string): void {
  const fn = (_ctx as any)?.openFile as ((p: string, n?: string) => unknown) | undefined;
  if (typeof fn !== "function" || !path) return;
  const fallback = String(path).split(/[\\/]/).filter(Boolean).pop() || path;
  try { void fn(path, name || fallback); } catch { /* ignore */ }
}

// ---------- Cross-extension client services ----------
/** Read a cross-extension client service (ctx.getExtService); undefined when the provider is absent or lazy. */
export function extSvc<T = unknown>(key: string): T | undefined {
  return (_ctx as any)?.getExtService?.(key) as T | undefined;
}
/** Watch cross-extension service up/down events (empty disposer on an old host). */
export function onExtServiceChange(cb: (key: string, phase: string) => void): () => void {
  const c = _ctx as any;
  if (typeof c?.onExtServiceChange !== "function") return () => {};
  return c.onExtServiceChange(cb) as () => void;
}
/** Materialize a lazy extension's client on demand (ctx.ensureMaterialized); null when the host lacks the capability. */
export function ensureMaterialized(id: string): Promise<unknown> | null {
  const fn = (_ctx as any)?.ensureMaterialized as ((extId: string) => unknown) | undefined;
  return typeof fn === "function" ? Promise.resolve(fn(id)) : null;
}

// ---------- Chat bridge (same outlet as the user's own input) ----------
/** sendChatMessage(text, mode?, images?): send through the active chat composer pipeline. */
export function sendChatMessage(
  text: string,
  mode: "steer" | "followUp" = "followUp",
  images?: Array<{ data: string; mimeType: string }>,
): boolean {
  const fn = _ctx?.sendChatMessage as ((text: string, mode: string, images?: Array<{ data: string; mimeType: string }>) => void) | undefined;
  if (typeof fn !== "function") return false;
  try { fn(text, mode, images && images.length > 0 ? images : undefined); return true; } catch { return false; }
}
