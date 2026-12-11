/**
 * keybindings-runtime — the single keyboard dispatcher.
 *
 * One `window` keydown listener (bubble phase, the same phase the host's own
 * Escape/`Ctrl+Alt+N` listeners used), one resolved binding list, one chord
 * state machine. Sources arrive from four places and stack in priority order
 * (see `resolveKeybindings`): core defaults, extension manifests, runtime
 * registrations, user overrides.
 *
 * Rules this file owns:
 *   - a press something nearer handled (`defaultPrevented`) or an input method
 *     is composing never reaches a binding;
 *   - the binding's `when` and the action's own `when` are ANDed; a `when` that
 *     does not parse fails closed (the binding stays silent, the editor says why);
 *   - the action runs before `preventDefault()` so an action that refuses
 *     (`return false`) leaves the key to the browser;
 *   - a first stroke that also starts a chord waits `CHORD_TIMEOUT_MS` and then
 *     runs the plain binding, as VS Code does;
 *   - an extension's binding runs through the loader: the owner is materialized
 *     first, so a key works before the extension's bundle was ever needed.
 *
 * No polling: the only timer is the chord timeout, armed when a chord starts.
 */

import {
  chordSignature,
  evaluateWhen,
  formatChord,
  parseKeySpec,
  parseWhen,
  resolveKeybindings,
  type BindingDeclaration,
  type KeyboardPlatform,
  type KeybindingResolution,
  type ResolvedBinding,
  type UserBindingDeclaration,
  type WhenExpression,
} from "./keybindings.ts";
import { matchChord, shouldIgnoreKeyEvent, describeEvent, type KeyEventLike, type PendingChord } from "./keybinding-matcher.ts";
import { detectPlatform, getContextValue, installContextBridges } from "./contexts.ts";
import { canBind, getKeyAction } from "./actions.ts";

/**
 * What the dispatcher reads off one press. A DOM KeyboardEvent qualifies, and
 * so does a plain object in a test — the dispatcher never touches the DOM.
 */
export interface DispatchableKeyEvent extends KeyEventLike {
  preventDefault?: () => void;
}

/** How long a chord prefix waits for its second stroke (VS Code waits too). */
export const CHORD_TIMEOUT_MS = 1500;

const DEBUG_STORAGE_KEY = "pi-web:keybindings-debug";
/**
 * Emergency kill switch, set without a deploy: `1` means the dispatcher never
 * attaches (the composer's own keys — slash menu, Esc, Enter — keep working,
 * they were never part of this listener). The manager's master switch is the
 * normal way to turn shortcuts off; this one exists for the case where a
 * binding breaks the page and the manager cannot be reached.
 */
const DISABLED_STORAGE_KEY = "pi-web:keybindings-disabled";

interface SourceGroups {
  core: BindingDeclaration[];
  ext: { owner: string; bindings: BindingDeclaration[] }[];
  runtime: { owner: string; bindings: BindingDeclaration[] }[];
  user: UserBindingDeclaration[];
}

interface RuntimeState {
  platform: KeyboardPlatform;
  enabled: boolean;
  sources: SourceGroups;
  resolution: KeybindingResolution;
  bindings: ResolvedBinding[];
  pending: PendingChord | null;
  pendingFallback: ResolvedBinding | null;
  timer: ReturnType<typeof setTimeout> | null;
  installed: number;
  listener: ((event: KeyboardEvent) => void) | null;
  bridge: (() => void) | null;
  ensureExtension: ((id: string) => unknown) | null;
  whenCache: Map<string, { expression: WhenExpression } | { error: string }>;
}

function initialState(): RuntimeState {
  return {
    platform: "linux",
    enabled: true,
    sources: { core: [], ext: [], runtime: [], user: [] },
    resolution: { bindings: [], errors: [], conflicts: [] },
    bindings: [],
    pending: null,
    pendingFallback: null,
    timer: null,
    installed: 0,
    listener: null,
    bridge: null,
    ensureExtension: null,
    whenCache: new Map(),
  };
}

let state: RuntimeState = initialState();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn("[pi-web] keybinding subscriber failed:", error);
    }
  }
}

/** Whether the emergency kill switch is set (localStorage). */
export function isKeybindingsKilled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage?.getItem(DISABLED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function isKeybindingDebugEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage?.getItem(DEBUG_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function debug(message: string, ...rest: unknown[]): void {
  if (!isKeybindingDebugEnabled()) return;
  console.debug(`[pi-web keybindings] ${message}`, ...rest);
}

/** Re-resolves the binding list after a source change. */
function recompute(): void {
  state.whenCache.clear();
  const resolution = resolveKeybindings(state.platform, state.sources);
  state.resolution = resolution;
  state.bindings = resolution.bindings;
  clearPending();
  if (resolution.errors.length) debug("declarations with problems:", resolution.errors);
  for (const conflict of resolution.conflicts) {
    debug(`conflict on ${conflict.signature}: ${conflict.bindings.map((binding) => `${binding.command}(${binding.source})`).join(" | ")}`);
  }
  notify();
}

/** Replaces the sources (the manifest fetch and the user file land here). */
export function setKeybindingSources(patch: Partial<SourceGroups>): void {
  state.sources = { ...state.sources, ...patch };
  recompute();
}

/** One runtime registration (an extension computing its keys at run time). */
export function registerRuntimeKeybinding(owner: string, declaration: BindingDeclaration): () => void {
  const entry = { owner, bindings: [declaration] };
  state.sources = { ...state.sources, runtime: [...state.sources.runtime, entry] };
  recompute();
  return () => {
    state.sources = { ...state.sources, runtime: state.sources.runtime.filter((group) => group !== entry) };
    recompute();
  };
}

/**
 * Drops every runtime registration of one owner (extension invalidated on hot
 * reload / uninstall): manifest bindings are replaced by the next manifest
 * fetch, but a `ctx.keybindings.register()` would otherwise outlive its bundle.
 */
export function clearRuntimeBindingsOf(owner: string): void {
  const runtime = state.sources.runtime.filter((group) => group.owner !== owner);
  if (runtime.length === state.sources.runtime.length) return;
  state.sources = { ...state.sources, runtime };
  recompute();
}

export function setKeybindingsEnabled(enabled: boolean): void {
  if (state.enabled === enabled) return;
  state.enabled = enabled;
  if (!enabled) clearPending();
  notify();
}

export function isKeybindingsEnabled(): boolean {
  return state.enabled;
}

export interface KeybindingSnapshot {
  enabled: boolean;
  platform: KeyboardPlatform;
  bindings: ResolvedBinding[];
  resolution: KeybindingResolution;
}

/**
 * Resolves a *candidate* user layer against the current defaults — what the
 * manager needs to show a diff before applying a preset or an import. Pure
 * computation: nothing is applied, stored or dispatched.
 */
export function previewKeybindings(user: UserBindingDeclaration[]): ResolvedBinding[] {
  return resolveKeybindings(state.platform, { ...state.sources, user }).bindings;
}

/**
 * The chords a command ships with (core + manifest + runtime defaults, the user
 * layer excluded). The manager needs these to write a removal entry when the
 * user moves an action to another key — asking the host avoids depending on
 * when the panel happened to render its snapshot.
 */
export function keybindingDefaults(command: string): string[] {
  const { core, ext, runtime } = state.sources;
  const resolved = resolveKeybindings(state.platform, { core, ext, runtime }).bindings;
  return [...new Set(resolved.filter((binding) => binding.command === command).map((binding) => binding.signature))];
}

const ALL_PLATFORMS: KeyboardPlatform[] = ["mac", "win", "linux"];

/** The default chords of a command resolved on every platform, one entry per binding. */
export function keybindingDefaultChords(command: string): Array<Partial<Record<KeyboardPlatform, string>>> {
  const { core, ext, runtime } = state.sources;
  const perPlatform = ALL_PLATFORMS.map((platform) => resolveKeybindings(platform, { core, ext, runtime }).bindings
    .filter((binding) => binding.command === command)
    .map((binding) => binding.signature));
  const count = Math.max(0, ...perPlatform.map((list) => list.length));
  const entries: Array<Partial<Record<KeyboardPlatform, string>>> = [];
  for (let index = 0; index < count; index += 1) {
    const entry: Partial<Record<KeyboardPlatform, string>> = {};
    ALL_PLATFORMS.forEach((platform, position) => {
      const signature = perPlatform[position][index];
      if (signature) entry[platform] = signature;
    });
    if (Object.keys(entry).length) entries.push(entry);
  }
  return entries;
}

/**
 * The user-layer removal that MOVES an action to `spec`: every shipped chord
 * the new one does not already cover, written with all three platform fields.
 * Writing only the current platform's field would leave the old key live on the
 * others (a `linux: "ctrl+shift+m"` removal does nothing on macOS).
 */
export function keybindingRemovalFor(command: string, spec: string): Partial<Record<KeyboardPlatform, string>> | null {
  const parsed = parseKeySpec(spec);
  if ("error" in parsed) return null;
  const next: Record<string, string> = {};
  for (const platform of ALL_PLATFORMS) next[platform] = chordSignature(parsed.chord, platform);
  const removal: Partial<Record<KeyboardPlatform, string>> = {};
  for (const entry of keybindingDefaultChords(command)) {
    for (const platform of ALL_PLATFORMS) {
      const signature = entry[platform];
      if (signature && signature !== next[platform]) removal[platform] = signature;
    }
  }
  return Object.keys(removal).length ? removal : null;
}

/**
 * The bindings that are live right now: their `when` holds, their owner may bind
 * them and their action exists. The cheat sheet lists exactly this.
 */
export function activeKeybindings(): ResolvedBinding[] {
  return state.bindings.filter((binding) => !binding.block && isAvailable(binding));
}

/** The user layer as stored (what the manager edits). */
export function getUserBindings(): { enabled: boolean; bindings: UserBindingDeclaration[] } {
  return {
    enabled: state.enabled,
    bindings: state.sources.user.map((binding) => ({ ...binding })),
  };
}

export function getKeybindingSnapshot(): KeybindingSnapshot {
  return {
    enabled: state.enabled,
    platform: state.platform,
    bindings: state.bindings,
    resolution: state.resolution,
  };
}

/**
 * The chord of one action in the platform's display form ("⇧⌘M" /
 * "Ctrl+Shift+M"), for tooltips. Undefined when the action has no binding that
 * could fire now (disabled, `when` false, unknown action, swallow entry) — a
 * hint must never promise a key that does nothing.
 */
export function keybindingLabel(command: string): string | undefined {
  const binding = highestLiveBinding(command);
  return binding ? formatChord(binding.chord, state.platform) : undefined;
}

/** The highest-priority binding of a command that is live right now. */
function highestLiveBinding(command: string): ResolvedBinding | undefined {
  for (let i = state.bindings.length - 1; i >= 0; i -= 1) {
    const binding = state.bindings[i];
    if (binding.block || binding.command !== command) continue;
    if (!isAvailable(binding)) continue;
    return binding;
  }
  return undefined;
}

/**
 * The chord signature currently in effect for one action (the highest-priority
 * binding), or undefined. A string, so it is a stable `useSyncExternalStore`
 * snapshot.
 */
export function keybindingSignatureOf(command: string): string | undefined {
  for (let i = state.bindings.length - 1; i >= 0; i -= 1) {
    const binding = state.bindings[i];
    if (!binding.block && binding.command === command) return binding.signature;
  }
  return undefined;
}

export function subscribeKeybindings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function clearPending(): void {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.pending = null;
  state.pendingFallback = null;
}

function parseWhenCached(source: string): { expression: WhenExpression } | { error: string } {
  const cached = state.whenCache.get(source);
  if (cached) return cached;
  const parsed = parseWhen(source);
  state.whenCache.set(source, parsed);
  return parsed;
}

/**
 * Whether a binding may run now: its action exists and may be bound by its
 * owner, and every `when` that applies holds. A `when` that does not parse is
 * logged once and treated as false (fail closed).
 */
function isAvailable(binding: ResolvedBinding): boolean {
  if (binding.command && !canBind(binding.owner, binding.command)) {
    debug(`binding ${binding.command} refused: owner ${binding.owner} may not bind it`);
    return false;
  }
  const action = binding.command ? getKeyAction(binding.command) : undefined;
  const clauses = [binding.when, action?.when].filter((clause): clause is string => Boolean(clause));
  for (const clause of clauses) {
    const parsed = parseWhenCached(clause);
    if ("error" in parsed) {
      debug(`when clause "${clause}" does not parse (${parsed.error}); binding ${binding.command} stays silent`);
      return false;
    }
    if (!evaluateWhen(parsed.expression, getContextValue)) return false;
  }
  return true;
}

function available(binding: ResolvedBinding, event: KeyEventLike): boolean {
  if (event.repeat && !binding.repeat) return false;
  return isAvailable(binding);
}

/**
 * Runs one binding. Returns whether it took the key.
 *
 * An extension's action may not exist yet: its client bundle materializes on
 * first need, so the press takes the key, the owner is materialized, and the
 * action runs right after. `retried` stops that from looping when the action
 * belongs to someone who never registers it.
 */
function fire(binding: ResolvedBinding, event: DispatchableKeyEvent | null, retried = false): boolean {
  if (binding.block) {
    // A user entry that swallows the chord: nothing runs, the browser sees nothing.
    event?.preventDefault?.();
    return true;
  }
  const action = getKeyAction(binding.command);
  if (!action && binding.owner !== "core" && !retried) {
    event?.preventDefault?.();
    void ensureOwner(binding.owner).then(() => fire(binding, event, true));
    return true;
  }
  if (!action) {
    debug(`binding ${binding.command} has no action (extension not loaded?)`);
    return false;
  }
  let result: unknown;
  try {
    result = action.run({ event: (event ?? undefined) as KeyboardEvent | undefined });
  } catch (error) {
    console.warn(`[pi-web] keybinding action "${binding.command}" failed:`, error);
    return false;
  }
  if (result === false) return false;
  if (result && typeof (result as PromiseLike<unknown>).then === "function") {
    void (result as Promise<unknown>).catch((error) => {
      console.warn(`[pi-web] keybinding action "${binding.command}" failed:`, error);
    });
  }
  if (event && !event.defaultPrevented) event.preventDefault?.();
  debug(`fired ${binding.command} (${binding.source}${binding.owner !== "core" ? `, ${binding.owner}` : ""})`);
  return true;
}

function scheduleTimeout(): void {
  if (state.timer !== null) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    const fallback = state.pendingFallback;
    state.pending = null;
    state.pendingFallback = null;
    if (fallback) fire(fallback, null);
  }, CHORD_TIMEOUT_MS);
}

function highest(bindings: readonly ResolvedBinding[]): ResolvedBinding | null {
  return bindings.length ? bindings[0] : null;
}

function continueChord(event: DispatchableKeyEvent): boolean {
  const pending = state.pending;
  if (!pending) return false;
  const index = pending.index;
  const match = matchChord(pending.candidates, index, event, state.platform);
  const complete = match.complete.filter((binding) => available(binding, event));
  const prefix = match.prefix.filter((binding) => available(binding, event));

  if (!complete.length && !prefix.length) {
    // The stroke does not continue the chord: drop it and treat the key as a
    // fresh first stroke (VS Code does the same, so a mistyped chord costs one
    // key press rather than two).
    clearPending();
    debug(`chord aborted by ${describeEvent(event, state.platform)}`);
    return dispatchFirstStroke(event);
  }
  if (complete.length) {
    clearPending();
    const winner = highest(complete);
    if (!winner) return false;
    return fire(winner, event);
  }
  state.pending = { candidates: prefix, index: index + 1, startedAt: Date.now() };
  state.pendingFallback = null;
  scheduleTimeout();
  event.preventDefault?.();
  debug(`chord waiting after ${describeEvent(event, state.platform)} (${prefix.length} candidates)`);
  return true;
}

function dispatchFirstStroke(event: DispatchableKeyEvent): boolean {
  const match = matchChord(state.bindings, 0, event, state.platform);
  const complete = match.complete.filter((binding) => available(binding, event));
  const prefix = match.prefix.filter((binding) => available(binding, event));

  if (prefix.length) {
    // The plain binding on the same first stroke (if any) waits for the chord
    // timeout: the chord is the more specific intent.
    state.pending = { candidates: prefix, index: 1, startedAt: Date.now() };
    state.pendingFallback = highest(complete);
    scheduleTimeout();
    event.preventDefault?.();
    debug(`chord started by ${describeEvent(event, state.platform)} (${prefix.length} candidates, fallback ${state.pendingFallback?.command ?? "none"})`);
    return true;
  }
  const winner = highest(complete);
  if (!winner) return false;
  return fire(winner, event);
}

/**
 * Handles one press: the whole dispatch decision, without a DOM. Returns
 * whether a binding took the key. The installed listener calls exactly this,
 * and the tests drive it directly.
 */
export function dispatchKeyEvent(event: DispatchableKeyEvent): boolean {
  if (!state.enabled) return false;
  if (shouldIgnoreKeyEvent(event)) return false;
  if (state.pending) return continueChord(event);
  if (isKeybindingDebugEnabled()) {
    debug(`key ${describeEvent(event, state.platform)} with ${state.bindings.length} bindings`);
  }
  return dispatchFirstStroke(event);
}

function onKeyDown(event: KeyboardEvent): void {
  dispatchKeyEvent(event);
}

/**
 * Test seam: the loader that materializes an owning extension before its
 * action runs (the host passes `ensureExtMaterialized`).
 */
export function setKeybindingExtensionLoader(load: ((id: string) => unknown) | null): void {
  state.ensureExtension = load;
}

/**
 * Installs the dispatcher (idempotent, refcounted so a re-mounting AppShell
 * does not stack listeners). `ensureExtension` materializes an extension before
 * its binding runs; the host passes the loader's function.
 */
export function installKeybindingDispatcher(options: {
  platform?: KeyboardPlatform;
  ensureExtension?: (id: string) => unknown;
} = {}): () => void {
  if (typeof window === "undefined") return () => undefined;
  state.ensureExtension = options.ensureExtension ?? state.ensureExtension;
  if (options.platform) state.platform = options.platform;
  state.installed += 1;
  if (!state.listener) {
    if (isKeybindingsKilled()) {
      debug("dispatcher disabled by localStorage[\"pi-web:keybindings-disabled\"]");
      let disposedEarly = false;
      return () => {
        if (disposedEarly) return;
        disposedEarly = true;
        state.installed = Math.max(0, state.installed - 1);
      };
    }
    state.platform = options.platform ?? detectPlatform();
    state.bridge = installContextBridges();
    state.listener = onKeyDown;
    window.addEventListener("keydown", state.listener, false);
    // Losing focus drops a half-typed chord (VS Code does this too).
    window.addEventListener("blur", clearPending);
    recompute();
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    state.installed = Math.max(0, state.installed - 1);
    if (state.installed > 0 || !state.listener) return;
    window.removeEventListener("keydown", state.listener, false);
    window.removeEventListener("blur", clearPending);
    state.listener = null;
    state.bridge?.();
    state.bridge = null;
    clearPending();
  };
}

/** Materializes the owning extension before its action runs. */
async function ensureOwner(owner: string): Promise<void> {
  if (owner === "core" || !state.ensureExtension) return;
  try {
    await Promise.resolve(state.ensureExtension(owner));
  } catch (error) {
    debug(`materializing ${owner} failed:`, error);
  }
}

/** Test seam: forgets everything (sources, pending chord, enabled flag). */
export function resetKeybindingRuntime(): void {
  clearPending();
  state = initialState();
  notify();
}

/** Exposed for the manager UI: the chord of a spec on this platform. */
export function previewChord(spec: string, platform: KeyboardPlatform = state.platform): string | null {
  const parsed = parseKeySpec(spec);
  if ("error" in parsed) return null;
  return chordSignature(parsed.chord, platform);
}