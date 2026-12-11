/**
 * keybinding-matcher — one key event against one stroke, and the chord state
 * machine the dispatcher steps through. Pure: the caller passes the event and
 * the platform, nothing here touches the DOM.
 *
 * The two platform traps live here, and only here:
 *   - macOS treats Option as a character modifier, so `Ctrl+Option+M` reports
 *     `key: "µ"` (and `Option+N` a dead key). The physical key decides then
 *     (`code === "KeyM"`), but only on macOS.
 *   - Windows reports AltGr as Ctrl+Alt and AltGr+M types `µ` in German (and
 *     `ń` for AltGr+N in Polish). There the letter decides, never the code:
 *     matching the code would swallow the user's text.
 */

import {
  resolveStroke,
  type Chord,
  type KeyboardPlatform,
  type KeyStroke,
  type ResolvedBinding,
} from "./keybindings.ts";

/** The part of a KeyboardEvent this module reads (tests build plain objects). */
export interface KeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
  defaultPrevented?: boolean;
}

/**
 * Keys no binding may claim: an input method is composing, or something
 * nearer already handled the event (Settings closed, a menu closed, a viewer
 * closed). Repeat is decided per binding (see `repeatBinding`), not here.
 */
export function shouldIgnoreKeyEvent(event: KeyEventLike): boolean {
  if (event.defaultPrevented) return true;
  if (event.isComposing || event.keyCode === 229) return true;
  return false;
}

/** The physical key of a logical letter or digit, for the macOS fallback. */
export function codeForKey(key: string): string | null {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return null;
}

/** A single latin letter or digit: the shapes a keyboard layout can move. */
function isLayoutSensitive(key: string): boolean {
  return /^[a-z0-9]$/.test(key);
}

function modifiersMatch(stroke: KeyStroke, event: KeyEventLike): boolean {
  return stroke.ctrl === event.ctrlKey
    && stroke.alt === event.altKey
    && stroke.shift === event.shiftKey
    && stroke.meta === event.metaKey;
}

/**
 * Whether one stroke matches the event. `mod` is folded to the platform's
 * modifier first, so a spec like `mod+shift+m` matches ⌘⇧M on macOS and
 * Ctrl+Shift+M elsewhere.
 */
export function strokeMatches(
  stroke: KeyStroke,
  event: KeyEventLike,
  platform: KeyboardPlatform,
): boolean {
  const resolved = resolveStroke(stroke, platform);
  if (!modifiersMatch(resolved, event)) return false;

  if (resolved.code) {
    // A scan-code stroke is layout independent by design: the physical key
    // decides on every platform.
    return Boolean(event.code) && event.code === resolved.code;
  }

  const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
  if (key && key === resolved.key) return true;

  // macOS only: Option produced a character (µ, ˚) or a dead key, so the
  // logical key is gone. The letter itself still decides elsewhere.
  if (platform === "mac" && isLayoutSensitive(resolved.key)) {
    const code = codeForKey(resolved.key);
    if (code && event.code === code && key !== resolved.key) {
      // A plain letter was replaced by the Option layer; a dead key reports "dead".
      return !key || !/^[a-z0-9]$/.test(key);
    }
  }
  return false;
}

/** The part of a chord already pressed. */
export interface PendingChord {
  /** Bindings whose first `index` strokes were pressed. */
  candidates: ResolvedBinding[];
  /** How many strokes of the chord are behind us. */
  index: number;
  /** When the pending chord started (ms, `Date.now()`), for the timeout. */
  startedAt: number;
}

export interface ChordMatch {
  /** First `index` strokes matched, all of them (run these). */
  complete: ResolvedBinding[];
  /** First `index` strokes matched, more strokes follow (wait). */
  prefix: ResolvedBinding[];
}

/**
 * Walks the candidates backwards (the last one has the highest priority) and
 * classifies each by the stroke at `index`. `when` evaluation stays with the
 * caller: this only answers "which bindings does this key advance".
 */
export function matchChord(
  bindings: readonly ResolvedBinding[],
  index: number,
  event: KeyEventLike,
  platform: KeyboardPlatform,
): ChordMatch {
  const complete: ResolvedBinding[] = [];
  const prefix: ResolvedBinding[] = [];
  for (let i = bindings.length - 1; i >= 0; i -= 1) {
    const binding = bindings[i];
    const stroke = binding.chord.strokes[index];
    if (!stroke || !strokeMatches(stroke, event, platform)) continue;
    if (binding.chord.strokes.length === index + 1) complete.push(binding);
    else prefix.push(binding);
  }
  return { complete, prefix };
}

/**
 * Whether this press starts another stroke of a chord, given that a complete
 * binding also matches it. VS Code waits for the second stroke when the first
 * one is a prefix; a plain binding on `ctrl+k` therefore fires after the chord
 * timeout rather than immediately.
 */
export function isChordPrefix(prefix: readonly ResolvedBinding[]): boolean {
  return prefix.length > 0;
}

/** The chord of a binding, for logs and the editor. */
export function describeChord(chord: Chord): string {
  return chord.strokes.map((stroke) => [
    stroke.ctrl ? "ctrl" : "",
    stroke.alt ? "alt" : "",
    stroke.shift ? "shift" : "",
    stroke.meta ? "meta" : "",
    stroke.code ? `[${stroke.code}]` : stroke.key,
  ].filter(Boolean).join("+")).join(" ");
}

/** The event as one log line (debugging a binding that will not fire). */
export function describeEvent(event: KeyEventLike, platform: KeyboardPlatform): string {
  const mods = [
    event.ctrlKey ? "ctrl" : "",
    event.altKey ? "alt" : "",
    event.shiftKey ? "shift" : "",
    event.metaKey ? "meta" : "",
  ].filter(Boolean).join("+");
  const key = event.code ? `${event.key}/${event.code}` : event.key;
  return `${platform} ${mods ? `${mods}+` : ""}${key}${event.repeat ? " (repeat)" : ""}`;
}