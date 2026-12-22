/**
 * host-shim — the host bridge for a JSX client bundle.
 *
 * A browser cannot read JSX, so extension clients are pre-built (vite lib mode).
 * esbuild's automatic JSX runtime emits `jsx(type, props, key)`, which by
 * default points at React — but a pi-web extension client is not React: the
 * host hands its own render primitives (h / useState / useEffect / apiUrl…) to
 * `register(ctx)`. vite's resolve.alias therefore maps react / react/jsx-runtime
 * onto this file, so components import standard React hooks and the bundle ends
 * up with zero React references, one renderer only (the host's).
 *
 * Entry rules:
 *   - `__setCtx(ctx)` first, before any JSX renders.
 *   - list children / svg path arrays need keys (the host is React).
 */

let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }
/** The registration context (set before the first render). */
export function getCtx(): Record<string, unknown> | null { return _ctx; }
function c<T = (...args: any[]) => unknown>(name: string): T {
  return ((_ctx?.[name] as T) ?? (() => undefined as never)) as T;
}

// ---------- react-compatible exports (esbuild alias react -> this file) ----------
// React's Fragment type is Symbol.for("react.fragment"); handing it to the host's h() yields a real Fragment.
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  return c("h").call(null, ...args);
}
// The automatic runtime calls jsx(type, props, key) — key is the third, separate
// argument, while the host's h() (React.createElement) takes **children** third.
// Passing it through would make the key a child and drop element keys, so merge
// key into props and always call createElement with exactly (type, config).
function mergeKey(args: unknown[]): unknown[] {
  const [type, props, key, ...rest] = args;
  if (props && typeof props === "object") {
    const merged: Record<string, unknown> = { ...(props as Record<string, unknown>) };
    // createElement(type, config, undefined) would treat undefined as children
    // and wipe props.children, so a nullish key is stripped entirely.
    if (key !== undefined && key !== null) merged.key = key;
    return [type, merged, ...rest];
  }
  return args;
}
export const jsx = (...args: unknown[]) => createElement(...mergeKey(args));
export const jsxs = (...args: unknown[]) => {
  // Static sibling JSX elements would otherwise trigger React's dev-only
  // "unique key" warning; the automatic runtime marks them as validated, and
  // the host's createElement does not — so mark them here (1 = validated).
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

// ---------- React hooks (delegated to the host) ----------
export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c("useEffect")(fn, deps);
export const useLayoutEffect = (fn: () => unknown, deps?: unknown[]) => c("useLayoutEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);

// ---------- Host capabilities ----------
/** apiUrl(p): resolve a relative path under the current base path (multi-instance safe). */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?): this extension's i18n lookup (entries live in index.ts ui.i18n). */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}
/** tOr(key, fallback): t() with a readable fallback when the host has no entry yet. */
export function tOr(key: string, fallback: string, params?: Record<string, unknown>): string {
  const value = t(key, params);
  return !value || value === key ? fallback : value;
}
/** getLocale(): current UI locale. */
export function getLocale(): string {
  const fn = _ctx?.getLocale as (() => string) | undefined;
  return typeof fn === "function" ? fn() : (typeof navigator !== "undefined" ? navigator.language : "en");
}
/** getFeatures(): this extension's feature switches as currently applied. */
export function getFeatures(): Record<string, boolean | string> {
  const fn = _ctx?.getFeatures as (() => Record<string, boolean | string>) | undefined;
  return typeof fn === "function" ? fn() : {};
}
/** onFeatureChange(cb): subscribe to feature switches (returns the unsubscribe). */
export function onFeatureChange(cb: () => void): () => void {
  const fn = _ctx?.onFeatureChange as ((cb: () => void) => () => void) | undefined;
  return typeof fn === "function" ? fn(cb) : () => {};
}
/** getExtService(key): read a cross-extension client service (undefined when absent). */
export function getExtService<T>(key: string): T | undefined {
  const fn = _ctx?.getExtService as ((name: string) => T | undefined) | undefined;
  return typeof fn === "function" ? fn(key) : undefined;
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
    const svc = getExtService<{ show?: (t: string, o?: HostToastOptions) => unknown }>("pi-web.toast");
    if (svc?.show) { svc.show(text, o); return; }
  } catch { /* old host: fall through */ }
  if (typeof console !== "undefined") console.info("[toast]", text, o ?? "");
}
/** onExtServiceChange(cb): subscribe to service up/down transitions. */
export function onExtServiceChange(cb: (key: string, phase: "up" | "down") => void): () => void {
  const fn = _ctx?.onExtServiceChange as ((cb: (key: string, phase: "up" | "down") => void) => () => void) | undefined;
  return typeof fn === "function" ? fn(cb) : () => {};
}
