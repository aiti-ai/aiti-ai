/**
 * contexts — the values `when` clauses read (VS Code's context keys).
 *
 * Two kinds:
 *   - static: written by the host or an extension (`set`), e.g. `agentRunning`,
 *     `mobile`, `ext.<id>.panelOpen`;
 *   - dynamic: a getter evaluated at dispatch time, for values that are a DOM
 *     fact (how many dialogs are open) rather than an event.
 *
 * Everything here is push-based: focus is one delegated `focusin`/`focusout`
 * listener, values change only when the state does. No polling, no timers.
 */

import type { ContextValue, KeyboardPlatform } from "./keybindings.ts";

export type { ContextValue };

const values = new Map<string, ContextValue>();
const dynamic = new Map<string, () => ContextValue | undefined>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn("[pi-web] keybinding context listener failed:", error);
    }
  }
}

/** Reads a context value: static first, then the dynamic getter. */
export function getContextValue(key: string): ContextValue | undefined {
  const staticValue = values.get(key);
  if (staticValue !== undefined) return staticValue;
  const getter = dynamic.get(key);
  if (!getter) return undefined;
  try {
    return getter();
  } catch {
    return undefined;
  }
}

/**
 * Writes a context value. `undefined` deletes it (an absent key reads as
 * false in a boolean position). Extensions go through the client ctx, which
 * prefixes their keys, so one extension cannot write another's.
 */
export function setContextValue(key: string, value: ContextValue | undefined): void {
  if (!key) return;
  const previous = values.get(key);
  if (value === undefined) {
    if (!values.delete(key)) return;
  } else {
    if (previous === value) return;
    values.set(key, value);
  }
  notify();
}

/** Registers a value computed at read time (the DOM facts). Returns a disposer. */
export function registerDynamicContext(key: string, getter: () => ContextValue | undefined): () => void {
  dynamic.set(key, getter);
  notify();
  return () => {
    if (dynamic.get(key) === getter) {
      dynamic.delete(key);
      notify();
    }
  };
}

/** A snapshot for the manager UI (dynamic keys included). */
export function getContextSnapshot(): Record<string, ContextValue> {
  const snapshot: Record<string, ContextValue> = {};
  for (const key of new Set([...values.keys(), ...dynamic.keys()])) {
    const value = getContextValue(key);
    if (value !== undefined) snapshot[key] = value;
  }
  return snapshot;
}

export function subscribeContexts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Drops the keys an extension set (`ext.<id>.…`) when its bundle goes away:
 * a stale `ext.foo.panelOpen = true` would otherwise keep a binding of that
 * extension alive (or dead) forever.
 */
export function clearContextsOf(extId: string): void {
  const prefix = `ext.${extId}.`;
  let changed = false;
  for (const key of [...values.keys()]) {
    if (!key.startsWith(prefix)) continue;
    values.delete(key);
    changed = true;
  }
  if (changed) notify();
}

/** Test seam: clears every static value (dynamic getters stay registered). */
export function resetContexts(): void {
  values.clear();
  notify();
}

const TEXT_FIELD_SELECTOR = [
  "textarea",
  "input",
  "[contenteditable='']",
  "[contenteditable='true']",
  "[contenteditable='plaintext-only']",
].join(", ");

/** The composer's own fields: Esc belongs to them (they own their menus). */
const COMPOSER_SELECTOR = "[data-chat-input], .chat-input-shell, .chat-input-textarea";

const TERMINAL_SELECTOR = ".xterm";

function closestMatch(target: EventTarget | null, selector: string): Element | null {
  if (!target || typeof (target as Element).closest !== "function") return null;
  return (target as Element).closest(selector);
}

/** Which focus contexts an element implies. */
export function focusContexts(target: EventTarget | null): { textInputFocus: boolean; composerFocus: boolean; terminalFocus: boolean } {
  const isText = Boolean(closestMatch(target, TEXT_FIELD_SELECTOR))
    || (typeof (target as Element | null)?.matches === "function"
      && (target as Element).matches(TEXT_FIELD_SELECTOR));
  return {
    textInputFocus: isText,
    composerFocus: Boolean(closestMatch(target, COMPOSER_SELECTOR)),
    terminalFocus: Boolean(closestMatch(target, TERMINAL_SELECTOR)),
  };
}

/** The platform the browser runs on, from the modern hint with a UA fallback. */
export function detectPlatform(): KeyboardPlatform {
  if (typeof navigator === "undefined") return "linux";
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const hint = `${data?.platform ?? ""} ${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  if (/mac|iphone|ipad|ipod/i.test(hint)) return "mac";
  if (/win/i.test(hint)) return "win";
  return "linux";
}

/** A phone or tablet: no physical keyboard for chords, so bindings may opt out. */
export function detectMobile(): boolean {
  if (typeof window === "undefined") return false;
  const touch = (navigator.maxTouchPoints ?? 0) > 0;
  const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  return touch && coarse;
}

/**
 * Installs the host's own context sources: platform, mobile, focus flags, and
 * the dialog counter (dynamic — read from the DOM when a `when` asks for it).
 * Returns a disposer; called once by the dispatcher's install.
 */
export function installContextBridges(): () => void {
  if (typeof window === "undefined") return () => undefined;

  setContextValue("platform", detectPlatform());
  setContextValue("mobile", detectMobile());

  const onFocusIn = (event: FocusEvent): void => {
    const flags = focusContexts(event.target);
    setContextValue("textInputFocus", flags.textInputFocus);
    setContextValue("composerFocus", flags.composerFocus);
    setContextValue("terminalFocus", flags.terminalFocus);
  };
  const onFocusOut = (event: FocusEvent): void => {
    // A focus move fires focusout before the next focusin; only clear when
    // focus really left the kind of field it was in.
    const next = event.relatedTarget;
    if (next && closestMatch(next, TEXT_FIELD_SELECTOR)) return;
    const flags = focusContexts(next);
    if (!flags.textInputFocus) setContextValue("textInputFocus", false);
    if (!flags.composerFocus) setContextValue("composerFocus", false);
    if (!flags.terminalFocus) setContextValue("terminalFocus", false);
  };

  window.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("focusout", onFocusOut, true);

  const offDialog = registerDynamicContext("dialogOpen", () => {
    if (typeof document === "undefined") return 0;
    return document.querySelectorAll("dialog[open], [aria-modal='true']").length;
  });

  return () => {
    window.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("focusout", onFocusOut, true);
    offDialog();
  };
}