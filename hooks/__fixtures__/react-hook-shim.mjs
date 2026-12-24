if (typeof globalThis.requestAnimationFrame !== "function") {
  // The hook's follow-step batching runs inside effects; the shim's environment has no
  // frames, so settle on the next macrotask like the browser stub does.
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
}
// A stand-in for React's hooks, so a hook test can drive one hook without a
// renderer: a test aliases "react" to this file in jiti and renders through
// renderHook(). One component; effects (layout ones too) run after each
// render; a state change made inside a render or an effect renders again at
// once, one made later (a timer, a resolved fetch) waits for flush().
let current = null;
const changed = (prev, next) => !prev || !next || prev.length !== next.length || prev.some((value, index) => !Object.is(value, next[index]));
function slot(init) {
  const instance = current;
  const index = instance.index++;
  if (!(index in instance.slots)) instance.slots[index] = init();
  return instance.slots[index];
}
export function useRef(value) { return slot(() => ({ current: value })); }
export function useState(initial) {
  const instance = current;
  const state = slot(() => {
    const entry = { value: typeof initial === "function" ? initial() : initial };
    entry.set = (value) => {
      const next = typeof value === "function" ? value(entry.value) : value;
      if (!Object.is(next, entry.value)) { entry.value = next; instance.dirty = true; }
    };
    return entry;
  });
  return [state.value, state.set];
}
export function useReducer(reducer, initial, init) {
  const [state, setState] = useState(() => (init ? init(initial) : initial));
  return [state, (action) => setState((previous) => reducer(previous, action))];
}
function memo(fn, deps) {
  const entry = slot(() => ({ deps: undefined, value: undefined }));
  if (changed(entry.deps, deps)) { entry.value = fn(); entry.deps = deps; }
  return entry.value;
}
export const useMemo = memo;
export function useCallback(fn, deps) { return memo(() => fn, deps); }
function effect(fn, deps) {
  const instance = current;
  const entry = slot(() => ({ deps: undefined, cleanup: undefined, effect: true }));
  if (changed(entry.deps, deps)) { entry.deps = deps; entry.fn = fn; instance.pending.push(entry); }
}
export const useEffect = effect;
export const useLayoutEffect = effect;
export function useSyncExternalStore(subscribe, getSnapshot) {
  const [value, setValue] = useState(getSnapshot);
  useEffect(() => {
    const update = () => setValue(getSnapshot());
    update();
    return subscribe(update);
  }, [subscribe]);
  return value;
}
export function renderHook(hook, props) {
  const instance = { slots: [], index: 0, pending: [], dirty: false, props, result: undefined };
  const render = () => {
    do {
      instance.dirty = false;
      instance.index = 0;
      instance.pending = [];
      current = instance;
      instance.result = hook(instance.props);
      current = null;
      for (const entry of instance.pending) { entry.cleanup?.(); entry.cleanup = entry.fn() ?? undefined; }
    } while (instance.dirty);
  };
  render();
  return {
    get result() { return instance.result; },
    rerender(next) { if (next) instance.props = next; render(); },
    flush() { if (instance.dirty) render(); },
    unmount() { for (const entry of instance.slots) if (entry?.effect) entry.cleanup?.(); },
    // React StrictMode's dev-only double invoke: cleanup runs, then every effect runs
    // again on the SAME instance — refs keep their values across the two runs.
    remount() {
      const effects = instance.slots.filter((entry) => entry?.effect);
      for (const entry of effects) { entry.cleanup?.(); entry.cleanup = undefined; }
      for (const entry of effects) entry.cleanup = entry.fn() ?? undefined;
      // Upstream addition: an effect that changed state during the double invoke re-renders.
      if (instance.dirty) render();
    },
  };
}

// JSX-related exports (hook tests never render; these only need to exist so
// JSX-compiled modules can resolve their react imports).
export function createContext(defaultValue) {
  const ctx = { defaultValue, _current: defaultValue };
  ctx.Provider = function Provider(props) { ctx._current = props.value; return null; };
  return ctx;
}
export function createElement(type, props, ...children) {
  return { type, props: { ...props, children: children.length === 1 ? children[0] : children }, key: props?.key ?? null };
}
export function useContext(ctx) {
  return ctx?._current ?? ctx?.defaultValue ?? null;
}
export function forwardRef(render) { return render; }
export const Fragment = (props) => props?.children ?? null;
