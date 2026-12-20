/**
 * host-shim — JSX client bundle host bridge (shared template, sysmon copy).
 *
 * vite aliases react / react/jsx-runtime to this shim so JSX components compile
 * against the host rendering primitives passed via register(ctx). Extended with
 * `extFeatures()` / `onFeatureChange()` helpers for feature-state reads.
 *
 * Usage: entry.tsx register(ctx) calls `__setCtx(ctx)` first (before any JSX render).
 */

// Module-level ctx (set at register time; read during component render).
let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }

function c<T = (...args: any[]) => unknown>(name: string): T {
  return ((_ctx?.[name] as T) ?? (() => undefined as never)) as T;
}

// ---------- react-compatible exports (esbuild alias react → this shim) ----------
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
// Automatic runtime jsx(type, props, key) — merge the standalone key back into
// props (host h() = React.createElement whose 3rd param is children, not key).
function mergeKey(args: unknown[]): unknown[] {
  const [type, props, key, ...rest] = args;
  if (props && typeof props === "object") {
    const merged: Record<string, unknown> = { ...(props as Record<string, unknown>) };
    if (key !== undefined && key !== null) merged.key = key;
    return [type, merged, ...rest];
  }
  return args;
}
export const jsx = (...args: unknown[]) => createElement(...mergeKey(args));
export const jsxs = (...args: unknown[]) => {
  // React automatic-runtime semantics: jsxs marks static sibling children as
  // key-validated (_store.validated = 1) to suppress dev-only duplicate-key
  // warnings; the host h() does not mark, so do it here.
  const props = (args as [unknown, { children?: unknown } | undefined, ...unknown[]])[1];
  const children = props?.children;
  if (Array.isArray(children)) {
    for (const ch of children) {
      if (ch && typeof ch === "object" && (ch as { _store?: { validated?: number } })._store) {
        (ch as { _store: { validated: number } })._store.validated = 1;
      }
    }
  }
  return createElement(...mergeKey(args));
};

// ---------- React hooks delegation ----------
export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => void | (() => void), deps?: unknown[]) => c("useEffect")(fn, deps);
export const useLayoutEffect = (fn: () => void | (() => void), deps?: unknown[]) => c("useLayoutEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);

// ---------- host util delegation ----------
/** apiUrl(p): join a relative path into the full API URL under the current basePath. */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?): extension i18n translation (ui.i18n tables in index.ts). */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}
type SessionSnapshot = { sessionId?: string | null };

/** Session-state snapshot service ("pi-web.session"): get() = imperative snapshot. */
export function sessionSnapshot(): SessionSnapshot | undefined {
  const svc = getExtService<{ get?: () => SessionSnapshot }>("pi-web.session");
  try { return svc?.get?.(); } catch { return undefined; }
}
/** Subscribe to session-state changes (session switches included); returns unsubscribe. */
export function subscribeSession(cb: (snap: SessionSnapshot) => void): (() => void) | null {
  const svc = getExtService<{ subscribe?: (cb: (snap: SessionSnapshot) => void) => () => void }>("pi-web.session");
  try { return svc?.subscribe?.(cb) ?? null; } catch { return null; }
}

/** appendComposerText(text): append to the composer without sending (host ctx.appendText).
 *  Returns false on old hosts without the capability, so callers can fall back. */
export function appendComposerText(text: string): boolean {
  const fn = _ctx?.appendText as ((t: string) => void) | undefined;
  if (typeof fn !== "function") return false;
  try { fn(text); return true; } catch { return false; }
}

/** getExtService(name): another extension's registered client service (undefined when absent). */
export function getExtService<T = unknown>(name: string): T | undefined {
  const fn = _ctx?.getExtService as ((name: string) => T | undefined) | undefined;
  return typeof fn === "function" ? fn(name) : undefined;
}
/** extFeatures(): the extension's feature-state map (id → value); empty on old hosts. */
export function extFeatures(): Record<string, unknown> {
  const fn = _ctx?.getFeatures as (() => Record<string, unknown>) | undefined;
  try { return (typeof fn === "function" && fn()) || {}; } catch { return {}; }
}
/** onFeatureChange(fn): subscribe to feature edits; returns an unsubscribe function. */
export function onFeatureChange(fn: () => void): () => void {
  const fn2 = _ctx?.onFeatureChange as ((cb: () => void) => () => void) | undefined;
  if (typeof fn2 === "function") { try { return fn2(fn); } catch { /* old host */ } }
  return () => {};
}
