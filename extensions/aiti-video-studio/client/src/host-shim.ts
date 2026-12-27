/**
 * host-shim — host bridge for the JSX client bundle (shared template variant).
 *
 * Why it exists: browsers do not understand JSX. Extension clients must be
 * pre-compiled by esbuild (vite lib mode). esbuild's automatic JSX runtime
 * (`jsx: "automatic"`) emits `jsx(type, props)` calls that point at React by
 * default, but pi-web extension clients do not run a React instance: the host
 * passes its own render primitives into `register(ctx)` (h / useState /
 * useEffect / apiUrl, ...).
 *
 * So this shim uses vite's `resolve.alias` to redirect react / react/jsx-runtime
 * here:
 *    components importing React hooks → this shim's createElement/useState/… → ctx.
 * The bundle carries zero React references, the host keeps a single renderer
 * instance, and npm ecosystem components (as long as they use standard React
 * hooks) can be bundled in directly.
 *
 * Usage: call `__setCtx(ctx)` first inside `entry.tsx`'s `register(ctx)` (before
 * any JSX renders). Add one more delegation line here when a new field
 * (apiUrl/t/useRef/useMemo/…) is needed.
 */

import { translateUiText } from "./ui-i18n";
// Module-level ctx (set by entry.tsx register, read while components render)
let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }

/** Cross-extension client service lookup (shim over ctx.getExtService; lazy/absent provider → undefined, callers must degrade) */
export function extSvc<T = unknown>(key: string): T | undefined {
  return (_ctx as any)?.getExtService?.(key) as T | undefined;
}

/** Render a host extension slot (returns the host ExtSlot element embedded in this tree; null when absent). */
export function renderSlot(name: string, props?: { currentSession?: unknown; extra?: Record<string, unknown> }): unknown {
  const c = _ctx as any;
  return typeof c?.renderSlot === "function" ? c.renderSlot(name, props) : null;
}

/** Register a cross-extension client service (shim over ctx.registerExtService; returns a disposer, null on older hosts) */
export function regSvc(key: string, impl: unknown): (() => void) | null {
  const c = _ctx as any;
  return typeof c?.registerExtService === "function" ? c.registerExtService(key, impl) : null;
}
function c<T = (...args: any[]) => any>(name: string): T {
  return (_ctx?.[name] as T) ?? ((() => undefined) as unknown as T);
}

// ---------- React compatibility exports (esbuild alias react → this shim) ----------
// React Fragment is Symbol.for("react.fragment") — passing it to host h yields a real Fragment.
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  return c("h").call(null, ...args);
}
// Automatic runtime jsx(type, props, key) — key is the third argument; host h() =
// React.createElement where the third argument is **children**. Forwarding directly
// would treat key as a child (element key lost + key value overwriting
// props.children as real content). So key must be merged back into props.
function mergeKey(args: unknown[]): unknown[] {
  const [type, props, key, ...rest] = args;
  if (props && typeof props === "object") {
    // Always merge key into props: createElement takes exactly two args (type, config).
    // With a key → React reads config.key as the element key; undefined/null → the third
    // argument must still be dropped, otherwise createElement(type, config, undefined)
    // applies legacy semantics (third arg = children) and overwrites props.children with
    // undefined, losing the element content (observed: aiti-editor ⋯ menu rows with
    // key=undefined rendered blank).
    const merged: Record<string, unknown> = { ...(props as Record<string, unknown>) };
    if (key !== undefined && key !== null) merged.key = key;
    return [type, merged, ...rest];
  }
  return args;
}
const TEXT_PROPS = new Set(["title", "placeholder", "aria-label", "alt", "label"]);

function localizeValue(v: unknown): unknown {
  if (typeof v === "string") return translateUiText(v);
  if (Array.isArray(v)) return v.map(localizeValue);
  return v;
}

function localizeArgs(args: unknown[]): unknown[] {
  const [type, props, ...rest] = args;
  if (!props || typeof props !== "object") return args;
  const source = props as Record<string, unknown>;
  const localized: Record<string, unknown> = { ...source };
  for (const [k, v] of Object.entries(source)) {
    if (k === "children") localized[k] = localizeValue(v);
    else if (TEXT_PROPS.has(k) && typeof v === "string") localized[k] = translateUiText(v);
  }
  return [type, localized, ...rest];
}

export const jsx = (...args: unknown[]) => createElement(...mergeKey(localizeArgs(args)));
export const jsxs = (...args: unknown[]) => {
  // React automatic runtime semantics: jsxs (static multiple children) calls
  // validateChildKeys per child → marks _store.validated = 1 ("already validated, do not
  // warn again"). Host h() is React.createElement: it creates elements but never sets
  // that marker. Without it, static siblings like `<div><A/><B/></div>` (no key needed
  // in JSX; the automatic runtime should suppress the warning) trigger React's false
  // "Each child in a list should have a unique key" warning (dev-only, deduped per
  // owner). The value must be 1 (2 is the other special marker and still warns).
  const localized = localizeArgs(args);
  const props = (localized as [unknown, { children?: unknown } | undefined, ...unknown[]])[1];
  const children = props?.children;
  if (Array.isArray(children)) {
    for (const c of children) {
      if (c && typeof c === "object" && (c as { _store?: { validated?: number } })._store) {
        (c as { _store: { validated: number } })._store.validated = 1;
      }
    }
  }
  return createElement(...mergeKey(localized));
};

// ---------- React hook delegates (add/remove as needed) ----------
export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c("useEffect")(fn, deps);
export const useLayoutEffect = (fn: () => unknown, deps?: unknown[]) => c("useLayoutEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);

// ---------- Host utility delegates (add/remove as needed) ----------
/** apiUrl(p): resolve a relative path into a full API URL under the current basePath (safe for multi-instance /dev prefixes). */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?): extension i18n lookup (entries from index.ts ui.i18n). */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}

/** Raw register ctx (for host capabilities such as appendText/openFile that skip delegation; same as aiti-editor getCtx) */
export function getHostCtx(): Record<string, any> | null {
  return _ctx as Record<string, any> | null;
}
