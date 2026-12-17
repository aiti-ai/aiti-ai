/**
 * host-shim — the host bridge for the JSX client bundle (shared template, generic form).
 *
 * Why it exists: the browser cannot run JSX, so a JSX client must be pre-compiled
 * (vite lib mode). esbuild's automatic JSX runtime emits `jsx(type, props)` calls
 * that default to React — but pi-web extension clients are not React: the host
 * injects its own render primitives (h / useState / useEffect / apiUrl…) through
 * register(ctx).
 *
 * vite's resolve.alias therefore redirects react / react/jsx-runtime to this shim:
 * component imports of react hooks land on this shim's createElement/useState/…
 * which delegate to the host ctx. The built bundle carries zero React references,
 * the host keeps a single renderer instance, and npm-ecosystem components (any that
 * stick to the standard react hooks) can be bundled in as-is.
 *
 * Usage: the FIRST thing entry.tsx's register(ctx) does is `__setCtx(ctx)` (before
 * any JSX renders). Add one delegation line per field you need (apiUrl/t/useRef/…).
 */

// Module-level ctx (set by entry.tsx's register; read while components render)
let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }

/** DI scheme P2: cross-extension client service lookup (shim around ctx.getExtService; lazy provider / absent → undefined, the consumer must degrade) */
export function extSvc<T = unknown>(key: string): T | undefined {
  return (_ctx as any)?.getExtService?.(key) as T | undefined;
}

/** DI scheme P2: register a cross-extension client service (shim around ctx.registerExtService; returns a disposer, older hosts return null) */
export function regSvc(key: string, impl: unknown): (() => void) | null {
  const c = _ctx as any;
  return typeof c?.registerExtService === "function" ? c.registerExtService(key, impl) : null;
}
function c<T = (...args: any[]) => unknown>(name: string): T {
  return ((_ctx?.[name] as T) ?? (() => undefined as never)) as T;
}

// ---------- react-compatible exports (esbuild alias react → this shim) ----------
// React's Fragment type is Symbol.for("react.fragment") — passing it to the host's
// h() produces a real Fragment.
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  return c("h").call(null, ...args);
}
// Automatic-runtime jsx(type, props, key) — key arrives as a separate third argument;
// the host's h() (React.createElement semantics) takes **children** as the third
// argument. Passing through naively would treat the key as a child (key lost and
// its value overwriting props.children). The key MUST be merged back into props.
function mergeKey(args: unknown[]): unknown[] {
  const [type, props, key, ...rest] = args;
  if (props && typeof props === "object") {
    // The key is always merged into props and createElement always receives
    // (type, config): with a key → config.key is read as the element key; when the
    // key is undefined/null the third argument must still be stripped — otherwise
    // createElement(type, config, undefined) applies legacy semantics (third
    // argument = children) and overwrites props.children with undefined, losing
    // the element's content (observed: aiti-editor's ⋯ menu items with
    // key=undefined rendered blank).
    const merged: Record<string, unknown> = { ...(props as Record<string, unknown>) };
    if (key !== undefined && key !== null) merged.key = key;
    return [type, merged, ...rest];
  }
  return args;
}
export const jsx = (...args: unknown[]) => createElement(...mergeKey(args));
export const jsxs = (...args: unknown[]) => {
  // React automatic-runtime semantics: jsxs (static multiple children) runs
  // validateChildKeys on every child at creation time and sets
  // _store.validated = 1 ("already validated, do not warn again"). The host's h()
  // is React.createElement but only creates elements — it does not set this flag,
  // so without this compensation React would raise a false
  // "Each child in a list should have a unique key" for static siblings
  // (dev-only, deduplicated per owner once). The value must be 1 (2 is another
  // special marker and still warns).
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

// ---------- React hook delegations (add/remove as needed) ----------
export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c("useEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);

// ---------- Host utility delegations (add/remove as needed) ----------
/** apiUrl(p): prefixes a relative path with the current basePath (multi-instance /dev-prefix safe). */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?): extension i18n translation (entries from index.ts ui.i18n). */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}

/** Direct access to the register ctx (for host abilities that skip the delegation helpers; same as aiti-editor's getCtx). */
export function getHostCtx(): Record<string, any> | null {
  return _ctx as Record<string, any> | null;
}
