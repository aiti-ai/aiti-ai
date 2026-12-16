/**
 * host-shim — the extension's bridge to the host renderer and context.
 *
 * Vite aliases `react` and `react/jsx-runtime` here (see vite.config.ts), so JSX
 * compiles to the host's `h` and the hooks delegate to the host's React instance
 * instead of shipping a second copy. The context is set once by `register(ctx)`.
 */

let _ctx: Record<string, unknown> | null = null;
export function __setCtx(ctx: Record<string, unknown>): void { _ctx = ctx; }
export function getCtx(): Record<string, unknown> | null { return _ctx; }
function c<T = (...args: never[]) => unknown>(name: string): T {
  return ((_ctx?.[name] as T) ?? (() => undefined as never)) as T;
}

// ---------- react-compatible exports (esbuild aliases react here) ----------
export const Fragment = (typeof Symbol !== "undefined" && Symbol.for) ? Symbol.for("react.fragment") : 0xacb;
export function createElement(...args: unknown[]): unknown {
  const h = c<(...a: unknown[]) => unknown>("h");
  return h(...args);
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

export const useState = <T>(init: T | (() => T)) => c<(...a: unknown[]) => [T, (v: T | ((prev: T) => T)) => void]>("useState")(init);
export const useEffect = (fn: () => unknown, deps?: unknown[]) => c<(fn: () => unknown, deps?: unknown[]) => unknown>("useEffect")(fn, deps);
export const useRef = <T>(v: T) => c<(...a: unknown[]) => { current: T }>("useRef")(v);
export const useCallback = <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useCallback")(fn, deps);
export const useMemo = <T>(fn: () => T, deps?: unknown[]) => c<(...a: unknown[]) => T>("useMemo")(fn, deps);
/** Live display label of a command's shortcut, kept current across rebinds (pi-web.keybindings). */
export function useKeybindingLabel(command: string | undefined): string | undefined {
  const kb = extSvc<{ label?: (command: string) => string; subscribe?: (cb: () => void) => () => void }>("pi-web.keybindings");
  const [label, setLabel] = useState<string | undefined>(() => (command ? kb?.label?.(command) : undefined));
  useEffect(() => {
    if (!command || !kb?.label) return undefined;
    const update = () => setLabel(kb.label?.(command));
    update();
    return kb.subscribe?.(update);
  }, [command, kb]);
  return label;
}

// ---------- host utilities ----------
/** apiUrl(p): the path under this instance's basePath (/dev-safe). */
export function apiUrl(p: string): string {
  const fn = _ctx?.apiUrl as ((p: string) => string) | undefined;
  return typeof fn === "function" ? fn(p) : p;
}
/** t(key, params?): this extension's i18n table (index.ts ui.i18n). */
export function t(key: string, params?: Record<string, unknown>): string {
  const fn = _ctx?.t as ((key: string, params?: Record<string, unknown>) => string) | undefined;
  return typeof fn === "function" ? fn(key, params) : key;
}
/** A client service from another extension; absent service → undefined (never throws). */
export function extSvc<T>(key: string): T | undefined {
  try {
    return (_ctx?.getExtService as ((k: string) => unknown) | undefined)?.(key) as T | undefined;
  } catch {
    return undefined;
  }
}
/** The active session id (pi-web.session snapshot), when one is open. */
export function currentSessionId(): string | undefined {
  const svc = extSvc<{ get?: () => { sessionId?: string | null } }>("pi-web.session");
  const id = svc?.get?.()?.sessionId;
  return typeof id === "string" && id ? id : undefined;
}
/** Appends text to the composer (never sends); false when the host has no composer service. */
export function insertIntoComposer(text: string, kind: "text" | "file" = "text"): boolean {
  if (!text) return false;
  // The composer service is a capability query (get(name)), not a plain object.
  const svc = extSvc<{ get?: (name: string) => unknown }>("pi-web.composer");
  const setInput = svc?.get?.("setInputValue") as ((value: string) => void) | undefined;
  if (typeof setInput !== "function") return false;
  const focus = svc?.get?.("focusComposer") as (() => void) | undefined;
  const ref = svc?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined;
  const current = ref?.current?.value ?? "";
  const separator = !current
    ? ""
    : kind === "file"
      ? (/\s$/.test(current) ? "" : " ")
      : (/\n$/.test(current) ? "" : "\n");
  setInput(current + separator + text);
  focus?.();
  return true;
}
/** Publishes a cross-extension client service; returns its disposer (null on old hosts). */
export function regSvc(key: string, impl: unknown): (() => void) | null {
  try {
    const register = _ctx?.registerExtService as ((k: string, i: unknown) => (() => void) | null) | undefined;
    return register ? register(key, impl) : null;
  } catch {
    return null;
  }
}
/** Opens a file tab through the host API. */
export function openFile(path: string, name: string): void {
  void (_ctx?.openFile as ((p: string, n: string) => unknown) | undefined)?.(path, name);
}
/** Opens a folder tab through the host API. */
export function openFolder(path: string, name: string): void {
  void (_ctx?.openFolder as ((p: string, n: string) => unknown) | undefined)?.(path, name);
}
/** Publishes a key action (`ctx.actions.define`). */
export function defineAction(action: Record<string, unknown>): unknown {
  const actions = _ctx?.actions as { define?: (a: Record<string, unknown>) => unknown } | undefined;
  return actions?.define?.(action);
}
