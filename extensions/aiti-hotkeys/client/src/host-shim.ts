/**
 * host-shim — the bridge between this bundle and the host's renderer.
 *
 * The extension's client is not React: `register(ctx)` receives the host's own
 * primitives (`h`, hooks, `t`, `apiUrl`, the service locator). Vite aliases
 * `react` and `react/jsx-runtime` onto this file, so JSX and react-style hooks in
 * this extension compile to host calls and the bundle ships no React copy.
 *
 * `__setCtx` must run first thing in `register(ctx)`, before any render.
 */

let ctx: Record<string, unknown> | null = null;

export function __setCtx(next: Record<string, unknown>): void {
  ctx = next;
}

export function getCtx(): Record<string, unknown> | null {
  return ctx;
}

/** A cross-extension client service (absent provider → undefined, callers degrade). */
export function extSvc<T = unknown>(key: string): T | undefined {
  return (ctx as { getExtService?: (key: string) => unknown } | null)?.getExtService?.(key) as T | undefined;
}

function delegate<T>(name: string, fallback: T): T {
  const value = ctx?.[name];
  return (typeof value === "function" ? value : fallback) as T;
}

export function t(key: string, params?: Record<string, string | number>): string {
  const translate = delegate<(key: string, params?: Record<string, string | number>) => string>("t", (raw) => raw);
  return translate(key, params);
}

export function apiUrl(path: string): string {
  return delegate<(path: string) => string>("apiUrl", (raw) => raw)(path);
}

// ── react compatibility (esbuild's automatic runtime imports these) ──
export const Fragment = typeof Symbol !== "undefined" && Symbol.for ? Symbol.for("react.fragment") : 0xacb;

export function createElement(...args: unknown[]): unknown {
  return (delegate("h", (() => null) as unknown as (...a: unknown[]) => unknown))(...args);
}

export const useState = ((...args: unknown[]) => delegate<(...a: unknown[]) => unknown>("useState", () => undefined as never)(...args)) as any;
export const useRef = ((...args: unknown[]) => delegate<(...a: unknown[]) => unknown>("useRef", () => ({ current: null }) as never)(...args)) as any;
export const useMemo = ((...args: unknown[]) => delegate<(...a: unknown[]) => unknown>("useMemo", () => undefined as never)(...args)) as any;
export const useEffect = ((...args: unknown[]) => delegate<(...a: unknown[]) => unknown>("useEffect", () => undefined as never)(...args)) as any;
export const useCallback = ((...args: unknown[]) => delegate<(...a: unknown[]) => unknown>("useCallback", () => undefined as never)(...args)) as any;
export const useLayoutEffect = ((...args: unknown[]) => delegate<(...a: unknown[]) => unknown>("useLayoutEffect", () => undefined as never)(...args)) as any;

/**
 * The automatic runtime calls `jsx(type, props, key)` / `jsxs(type, props, key)`
 * with the children **inside props**; the host's `h` is `React.createElement`,
 * whose children are the arguments after props. Two translations therefore
 * matter, or the rendered tree is wrong:
 *   - `key` goes back into props (as a third argument it would become a child);
 *   - `props.children` is spread into the arguments. Handing React an array
 *     child makes every element look like an unkeyed list entry, which warns
 *     once per static multi-child element.
 */
function toElementArgs(args: unknown[]): unknown[] {
  const [type, props, key] = args;
  if (!props || typeof props !== "object") return args;
  const { children, ...rest } = props as Record<string, unknown> & { children?: unknown };
  const merged: Record<string, unknown> = rest;
  if (key !== undefined && key !== null) merged.key = key;
  if (Array.isArray(children)) return [type, merged, ...children];
  if (children !== undefined) return [type, merged, children];
  return [type, merged];
}

export const jsx = (...args: unknown[]): unknown => createElement(...toElementArgs(args));
export const jsxs = (...args: unknown[]): unknown => createElement(...toElementArgs(args));