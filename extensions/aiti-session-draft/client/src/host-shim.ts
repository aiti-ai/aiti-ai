/**
 * host-shim: the bridge between the JSX bundle and the host's renderer.
 *
 * pi-web extension clients do not own React: register(ctx) hands over the host's
 * primitives (h / useState / useEffect …). esbuild's automatic JSX runtime emits
 * jsx(type, props) imported from "react/jsx-runtime", so vite aliases react and
 * react/jsx-runtime here (see vite.config.ts). The bundle therefore carries zero
 * React and the host keeps the single renderer instance.
 *
 * entry.tsx calls __setCtx(ctx) before any JSX renders.
 */

import type { ReactElement } from "react";

let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }
export function hostCtx(): Record<string, unknown> | null { return _ctx; }

/** Cross-extension client service read (undefined while the provider is absent). */
export function extSvc<T = unknown>(key: string): T | undefined {
  return (_ctx as any)?.getExtService?.(key) as T | undefined;
}

/** Cross-extension client service registration (returns a disposer, or null on an old host). */
export function regSvc(key: string, impl: unknown): (() => void) | null {
  const c = _ctx as any;
  return typeof c?.registerExtService === "function" ? c.registerExtService(key, impl) : null;
}

/** Watch cross-extension service up/down events (empty disposer on an old host). */
export function onExtServiceChange(cb: (key: string, phase: string) => void): () => void {
  const c = _ctx as any;
  if (typeof c?.onExtServiceChange !== "function") return () => {};
  return c.onExtServiceChange(cb) as () => void;
}

/** Opt-in console tracing: localStorage "aiti-session-draft:debug" = "1". */
export function debugLog(...args: unknown[]): void {
  try { if (localStorage.getItem("aiti-session-draft:debug") === "1") console.log("[draft-pad]", ...args); } catch { /* ignore */ }
}

/** getFeatures(): this extension's feature switches as currently applied (empty on an old host). */
export function getFeatures(): Record<string, boolean | string> {
  const fn = _ctx?.getFeatures as (() => Record<string, boolean | string>) | undefined;
  return typeof fn === "function" ? fn() : {};
}

/** onFeatureChange(cb): subscribe to feature switches (empty disposer on an old host). */
export function onFeatureChange(cb: () => void): () => void {
  const fn = _ctx?.onFeatureChange as ((cb: () => void) => () => void) | undefined;
  return typeof fn === "function" ? fn(cb) : () => {};
}

function c<T = (...args: any[]) => unknown>(name: string): T {
  return ((_ctx?.[name] as T) ?? (() => undefined as never)) as T;
}

// ── react-compatible exports (esbuild aliases react → this shim) ──
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  return c("h").call(null, ...args);
}
export function createPortal(children: ReactElement, container: Element | DocumentFragment): ReactElement {
  const fn = _ctx?.createPortal as ((c: ReactElement, el: Element | DocumentFragment) => ReactElement) | undefined;
  return typeof fn === "function" ? fn(children, container) : children;
}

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

// ── hooks delegated to the host ──
export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c("useEffect")(fn, deps);
export const useLayoutEffect = (fn: () => unknown, deps?: unknown[]) => c("useLayoutEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);

// ── host utilities ──
/** apiUrl(p): prefix the current instance basePath (multi-instance safe). */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?): this extension's i18n table (declared in index.ts ui.i18n). */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  const out = typeof fn === "function" ? fn(key, params) : key;
  if (!params) return out;
  return out.replace(/\{(\w+)\}/g, (_m, name: string) => String(params[name] ?? `{${name}}`));
}
