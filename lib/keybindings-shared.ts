/**
 * keybindings-shared — the user binding file's shape and validation, used by
 * the server (read/write + PUT validation) and by the manager panel (build the
 * document it saves). No node, no DOM: pure data plus the chord grammar.
 *
 * The file holds the **user layer** only; the effective table is resolved in
 * the browser from the core table, the extension manifests and this layer. So
 * losing the file costs the user's overrides, never the shipped defaults.
 */

import { parseKeySpec, type UserBindingDeclaration } from "./ext/keybindings.ts";

export const KEYBINDINGS_VERSION = 1;
/** A hand-edited runaway must not break the page: the whole file is capped. */
export const KEYBINDINGS_MAX_BYTES = 64 * 1024;
export const KEYBINDINGS_MAX_ENTRIES = 400;

export interface KeybindingsDocument {
  version: typeof KEYBINDINGS_VERSION;
  /** Master switch (the manager's global toggle). */
  enabled: boolean;
  bindings: UserBindingDeclaration[];
}

export const EMPTY_KEYBINDINGS: KeybindingsDocument = { version: KEYBINDINGS_VERSION, enabled: true, bindings: [] };

export interface KeybindingsParseResult {
  doc: KeybindingsDocument;
  /** The text existed but was not usable; the caller may quarantine it. */
  corrupt: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses the file. Never throws: a missing or malformed document reads as the
 * empty one (with `corrupt` telling the writer to set the file aside).
 */
export function parseKeybindingsDocument(text: string | undefined | null): KeybindingsParseResult {
  if (!text || !text.trim()) return { doc: { ...EMPTY_KEYBINDINGS }, corrupt: false };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { doc: { ...EMPTY_KEYBINDINGS }, corrupt: true };
  }
  if (!isObject(raw)) return { doc: { ...EMPTY_KEYBINDINGS }, corrupt: true };
  const validated = validateKeybindingsDocument(raw);
  if (validated.errors.length) return { doc: { ...EMPTY_KEYBINDINGS }, corrupt: true };
  return { doc: validated.doc, corrupt: false };
}

/** Same validation the PUT route applies; returns the normalized document. */
export function validateKeybindingsDocument(input: unknown): { doc: KeybindingsDocument; errors: string[] } {
  const errors: string[] = [];
  if (!isObject(input)) {
    return { doc: { ...EMPTY_KEYBINDINGS }, errors: ["document must be an object"] };
  }
  if (input.version !== undefined && input.version !== KEYBINDINGS_VERSION) {
    errors.push(`unsupported version ${String(input.version)} (expected ${KEYBINDINGS_VERSION})`);
  }
  const enabled = input.enabled === undefined ? true : input.enabled;
  if (typeof enabled !== "boolean") errors.push("enabled must be a boolean");
  const list = input.bindings === undefined ? [] : input.bindings;
  if (!Array.isArray(list)) {
    return { doc: { ...EMPTY_KEYBINDINGS }, errors: [...errors, "bindings must be an array"] };
  }
  if (list.length > KEYBINDINGS_MAX_ENTRIES) {
    errors.push(`too many bindings (${list.length} > ${KEYBINDINGS_MAX_ENTRIES})`);
  }
  const bindings: UserBindingDeclaration[] = [];
  for (const [index, entry] of list.entries()) {
    const parsed = validateEntry(entry, index);
    if ("error" in parsed) errors.push(parsed.error);
    else bindings.push(parsed.binding);
  }
  if (errors.length) return { doc: { ...EMPTY_KEYBINDINGS }, errors };
  return { doc: { version: KEYBINDINGS_VERSION, enabled: enabled as boolean, bindings }, errors: [] };
}

function validateEntry(entry: unknown, index: number): { binding: UserBindingDeclaration } | { error: string } {
  if (!isObject(entry)) return { error: `bindings[${index}]: expected an object` };
  const command = typeof entry.command === "string" ? entry.command.trim() : null;
  if (command === null) return { error: `bindings[${index}]: command must be a string` };
  const chords: Record<"key" | "mac" | "win" | "linux", string | undefined> = {
    key: undefined, mac: undefined, win: undefined, linux: undefined,
  };
  for (const field of ["key", "mac", "win", "linux"] as const) {
    const value = entry[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim()) {
      return { error: `bindings[${index}].${field}: must be a non-empty string` };
    }
    const parsed = parseKeySpec(value);
    if ("error" in parsed) return { error: `bindings[${index}].${field}: ${parsed.error}` };
    chords[field] = value.trim();
  }
  const removal = command.startsWith("-") && command.length > 1;
  // A removal names a command (optionally one chord); a disabled entry names a
  // command only, and must not be forced to carry a chord as well.
  const hasChord = Boolean(chords.key || chords.mac || chords.win || chords.linux);
  if (!removal && entry.enabled !== false && !hasChord) {
    return { error: `bindings[${index}] (${command || "\"\""}): needs a chord` };
  }
  if (entry.when !== undefined && typeof entry.when !== "string") {
    return { error: `bindings[${index}].when: must be a string` };
  }
  if (entry.repeat !== undefined && typeof entry.repeat !== "boolean") {
    return { error: `bindings[${index}].repeat: must be a boolean` };
  }
  if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
    return { error: `bindings[${index}].enabled: must be a boolean` };
  }
  return {
    binding: {
      command,
      ...(chords.key ? { key: chords.key } : {}),
      ...(chords.mac ? { mac: chords.mac } : {}),
      ...(chords.win ? { win: chords.win } : {}),
      ...(chords.linux ? { linux: chords.linux } : {}),
      ...(typeof entry.when === "string" && entry.when.trim() ? { when: entry.when.trim() } : {}),
      ...(entry.repeat === true ? { repeat: true } : {}),
      ...(entry.enabled === false ? { enabled: false } : {}),
    },
  };
}

export function serializeKeybindings(doc: KeybindingsDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}