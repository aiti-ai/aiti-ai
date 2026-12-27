/**
 * bindings-diff — the manager's pure data helpers: what a candidate user layer
 * would change, how two layers merge, which combinations belong to the browser,
 * and how one keydown becomes a spec.
 *
 * No JSX and no host calls, so `node --test` exercises exactly what the panel
 * runs (the panel itself is TSX and needs the host renderer).
 */

export type Platform = "mac" | "win" | "linux";

export interface EffectiveBinding {
  command: string;
  signature: string;
  source: string;
  block?: boolean;
  /** The binding's own `when` clause (absent = always). */
  when?: string;
  /** Owner label the host resolves for unregistered commands (absent otherwise). */
  owner?: string;
}

export interface UserBindingLike {
  command: string;
  key?: string;
  mac?: string;
  win?: string;
  linux?: string;
  when?: string;
  repeat?: boolean;
  enabled?: boolean;
}

export interface BindingDiffRow {
  command: string;
  from: string[];
  to: string[];
}

/**
 * Combinations the browser or the OS keeps: recording them would close a tab or
 * open a window instead of typing, so the recorder refuses them outright.
 */
export function isBrowserReserved(spec: string): boolean {
  // Only the first stroke of a chord can be taken by the browser: once it is
  // consumed as a chord prefix, the later strokes belong to the page.
  const first = spec.trim().split(/\s+/)[0] ?? "";
  const tokens = first.split("+");
  const key = tokens.pop() ?? "";
  const main = tokens.includes("mod") || tokens.includes("meta");
  if (!main || tokens.includes("alt")) return false;
  // A Shift variant is free except for the tab/window keys the browser keeps.
  if (tokens.includes("shift")) return key === "t" || key === "n" || key === "w";
  const bare = new Set(["w", "t", "n", "r", "p", "s", "f", "q", "h", "l", "tab"]);
  return bare.has(key);
}

/** Builds a one-stroke spec ("ctrl+shift+m") from a keydown, or null. */
export function specFromEvent(event: KeyboardEvent, platform: Platform): string | null {
  if (event.key === "Escape") return null;
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return null;
  const parts: string[] = [];
  const usesAlt = event.altKey;
  const primary = platform === "mac" ? event.metaKey : event.ctrlKey;
  const secondary = platform === "mac" ? event.ctrlKey : event.metaKey;
  // A non-character modifier is required: Shift alone types a character. On
  // macOS Ctrl is such a modifier too (Ctrl+M types nothing), so it counts even
  // though `mod` there is Command.
  if (!primary && !usesAlt && !secondary) return null;
  if (primary) parts.push("mod");
  if (secondary) parts.push("ctrl");
  if (usesAlt) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  const named: Record<string, string> = {
    Escape: "escape", Enter: "enter", " ": "space", Tab: "tab", Backspace: "backspace", Delete: "delete",
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
  };
  const key = named[event.key] ?? (event.key.length === 1 ? event.key.toLowerCase() : /^F\d{1,2}$/.test(event.key) ? event.key.toLowerCase() : null);
  if (!key) return null;
  parts.push(key);
  return parts.join("+");
}

/** Merge: the incoming layer wins on identical command+chord, the rest stacks. */
export function mergeBindings(current: UserBindingLike[], incoming: UserBindingLike[]): UserBindingLike[] {
  const keyOf = (binding: UserBindingLike): string =>
    `${binding.command}|${binding.key ?? binding.mac ?? binding.win ?? binding.linux ?? ""}`;
  const incomingKeys = new Set(incoming.map(keyOf));
  const kept = current.filter((binding) => !incomingKeys.has(keyOf(binding)));
  return [...kept, ...incoming];
}

/**
 * What a candidate table would change: per command, the chords that disappear
 * and the ones that appear. Unchanged commands are left out.
 */
export function diffBindings(current: EffectiveBinding[], next: EffectiveBinding[]): BindingDiffRow[] {
  const commands = new Set([...current.map((binding) => binding.command), ...next.map((binding) => binding.command)]);
  const rows: BindingDiffRow[] = [];
  for (const command of commands) {
    const before = [...new Set(current.filter((binding) => binding.command === command).map((binding) => binding.signature))].sort();
    const after = [...new Set(next.filter((binding) => binding.command === command).map((binding) => binding.signature))].sort();
    if (before.length === after.length && before.every((signature, index) => signature === after[index])) continue;
    rows.push({ command, from: before, to: after });
  }
  return rows.sort((a, b) => a.command.localeCompare(b.command));
}