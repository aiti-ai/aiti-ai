/**
 * keybindings — the pure half of the shortcut registry: keybinding grammar,
 * `when` clauses and layered resolution. No DOM, no React, no fetch; the
 * dispatcher (keybindings-runtime.ts) owns those and only calls in here.
 *
 * Model (documented in the plan, mirrors VS Code's keybinding rules):
 *   - a binding declares one or more platform variants of its chord (`key` for
 *     all platforms, `mac` / `win` / `linux` overriding it);
 *   - `mod` means Cmd on macOS and Ctrl everywhere else, so a single spec
 *     covers the three platforms without duplication;
 *   - `[KeyM]` / `[Slash]` name a physical key, for layouts where the logical
 *     key moves (the letter is the default: shortcuts follow the layout);
 *   - a chord is one or two strokes separated by a space (`ctrl+k ctrl+s`);
 *   - layers stack (core → extension manifests → runtime → user), and the
 *     later layer wins: evaluation walks the resolved list backwards and stops
 *     at the first match, exactly as VS Code evaluates rules bottom to top.
 */

export type KeyboardPlatform = "mac" | "win" | "linux";

/** One key press: modifiers plus either a logical key or a physical one. */
export interface KeyStroke {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** `mod`: Cmd on macOS, Ctrl elsewhere. Folded away by `resolveStroke()`. */
  mod: boolean;
  /** Lower-case logical key ("m", "enter", "escape", "space", "f5", "up"), or "" for a scan code. */
  key: string;
  /** Physical key ("KeyM", "Slash") when the spec asked for a layout-independent stroke. */
  code?: string;
}

/** One or two strokes, in order. */
export interface Chord {
  strokes: KeyStroke[];
}

/** Where a resolved binding came from; the last layer wins at dispatch time. */
export type BindingSource = "core" | "ext" | "runtime" | "user";

/** A binding as declared: by the host core, an extension manifest, a runtime call, or the user file. */
export interface BindingDeclaration {
  command: string;
  /** Chord for every platform unless a platform-specific field overrides it. */
  key?: string;
  mac?: string;
  win?: string;
  linux?: string;
  /** Context expression; absent means "always". */
  when?: string;
  /** Fire while the key is held down (default: first press only). */
  repeat?: boolean;
  /** Display title override (`i18n:<key>` resolved by the host). */
  title?: string;
}

/** A user-layer entry: the three VS Code semantics live in `command` / `enabled`. */
export interface UserBindingDeclaration extends BindingDeclaration {
  /** `-command` removes that command's defaults; "" swallows the chord. */
  command: string;
  /** false disables the command's bindings without deleting the extension's declaration. */
  enabled?: boolean;
}

/** A declaration that parsed successfully, tied to the owner that declared it. */
export interface ResolvedBinding {
  /** "" for a user entry that swallows the chord (nothing runs, the browser does not see it). */
  command: string;
  chord: Chord;
  when?: string;
  repeat: boolean;
  title?: string;
  /** "core" or the declaring extension id (the extension disabled → its bindings are gone). */
  owner: string;
  source: BindingSource;
  /** User entry that swallows the chord (`command: ""`). */
  block?: boolean;
  /** Serialized chord, used for grouping and conflict detection. */
  signature: string;
}

export interface BindingSources {
  /** Host built-in defaults. */
  core?: BindingDeclaration[];
  /** Extension manifest declarations: one entry per extension, in manifest order. */
  ext?: { owner: string; bindings: BindingDeclaration[] }[];
  /** Bindings registered at runtime by extensions. */
  runtime?: { owner: string; bindings: BindingDeclaration[] }[];
  /** User overrides, applied last so they win. */
  user?: UserBindingDeclaration[];
}

export interface KeybindingConflict {
  signature: string;
  /** The bindings sharing that chord; the last one wins, the earlier ones never fire while both `when` clauses hold. */
  bindings: ResolvedBinding[];
}

export interface KeybindingResolution {
  /** In priority order: later entries win. Evaluation walks this array backwards. */
  bindings: ResolvedBinding[];
  /** Declarations that could not be parsed, and why. */
  errors: string[];
  /** Chords bound more than once with an equal (or absent) `when` clause. */
  conflicts: KeybindingConflict[];
}

// ---------------------------------------------------------------------------
// Grammar
// ---------------------------------------------------------------------------

const MODIFIER_ALIASES: Readonly<Record<string, keyof Pick<KeyStroke, "ctrl" | "alt" | "shift" | "meta" | "mod">>> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  option: "alt",
  opt: "alt",
  meta: "meta",
  cmd: "meta",
  command: "meta",
  mod: "mod",
};

/** Named keys: the press's `key` value is already this lower-case name. */
const NAMED_KEYS = new Set([
  "enter", "escape", "space", "tab", "backspace", "delete", "insert",
  "home", "end", "pageup", "pagedown",
  "up", "down", "left", "right",
  "pausebreak", "capslock", "numlock", "scrolllock", "printscreen", "contextmenu",
  ...Array.from({ length: 19 }, (_, i) => `f${i + 1}`),
]);

const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: "escape",
  return: "enter",
  spacebar: "space",
  del: "delete",
  ins: "insert",
  pgup: "pageup",
  pgdn: "pagedown",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
};

const SCAN_CODE_RE = /^\[([A-Za-z0-9]+)\]$/;
const LETTER_OR_DIGIT_RE = /^[a-z0-9]$/;
const MODIFIER_PART_RE = /^[a-z]+$/i;

/** Normalizes a logical key token, or returns "" when it is not one we accept. */
export function normalizeKeyToken(raw: string): string {
  const token = raw.trim();
  if (SCAN_CODE_RE.test(token)) return ""; // handled by the caller (scan codes carry a `code`)
  const lower = token.toLowerCase();
  const alias = KEY_ALIASES[lower];
  if (alias) return alias;
  if (NAMED_KEYS.has(lower)) return lower;
  if (LETTER_OR_DIGIT_RE.test(lower)) return lower;
  // Punctuation accepted by `event.key` (",", "-", "/", …) — names stay as typed.
  if (token.length === 1) return token;
  return "";
}

/**
 * Parses one keybinding spec ("mod+shift+m", "ctrl+k ctrl+s", "[Slash]").
 * Returns an error string instead of throwing: a bad declaration is one
 * skipped binding plus a diagnostic, never a failed extension load.
 */
export function parseKeySpec(spec: string): { chord: Chord } | { error: string } {
  const trimmed = typeof spec === "string" ? spec.trim() : "";
  if (!trimmed) return { error: "empty key spec" };
  const parts = trimmed.split(/\s+/);
  if (parts.length > 2) return { error: `chord has more than two strokes: "${spec}"` };
  const strokes: KeyStroke[] = [];
  for (const part of parts) {
    const stroke = parseStroke(part);
    if ("error" in stroke) return { error: `${stroke.error} in "${spec}"` };
    strokes.push(stroke.stroke);
  }
  return { chord: { strokes } };
}

function parseStroke(part: string): { stroke: KeyStroke } | { error: string } {
  // The last "+"-separated token is the key; a spec ending in "++" names the "+"
  // key itself ("ctrl++" = Ctrl and the plus key).
  let modifierPart = "";
  let keyToken: string;
  if (part.length > 2 && part.endsWith("++")) {
    keyToken = "+";
    modifierPart = part.slice(0, -2);
  } else {
    const cut = part.lastIndexOf("+");
    keyToken = cut === -1 ? part : part.slice(cut + 1);
    modifierPart = cut === -1 ? "" : part.slice(0, cut);
  }
  if (!part) return { error: "empty stroke" };
  const stroke: KeyStroke = { ctrl: false, alt: false, shift: false, meta: false, mod: false, key: "" };
  for (const raw of modifierPart.split("+").filter(Boolean)) {
    const flag = MODIFIER_ALIASES[raw.trim().toLowerCase()];
    if (!flag) return { error: `unknown modifier "${raw}"` };
    stroke[flag] = true;
  }
  const scan = SCAN_CODE_RE.exec(keyToken.trim());
  if (scan) {
    stroke.code = scan[1];
    return { stroke };
  }
  const key = normalizeKeyToken(keyToken);
  if (!key) return { error: `unknown key "${keyToken}"` };
  // A bare modifier name as the key ("ctrl+shift") is a mistake worth naming.
  if (MODIFIER_PART_RE.test(keyToken) && MODIFIER_ALIASES[keyToken.toLowerCase()]) {
    return { error: `"${keyToken}" is a modifier, not a key` };
  }
  stroke.key = key;
  return { stroke };
}

/** Folds `mod` into the platform's modifier. */
export function resolveStroke(stroke: KeyStroke, platform: KeyboardPlatform): KeyStroke {
  if (!stroke.mod) return stroke;
  return platform === "mac"
    ? { ...stroke, mod: false, meta: true }
    : { ...stroke, mod: false, ctrl: true };
}

export function resolveChord(chord: Chord, platform: KeyboardPlatform): Chord {
  return { strokes: chord.strokes.map((stroke) => resolveStroke(stroke, platform)) };
}

/** The spec string a resolved stroke came from (inverse of parse for one platform). */
export function serializeStroke(stroke: KeyStroke): string {
  const parts = [
    stroke.ctrl ? "ctrl" : "",
    stroke.alt ? "alt" : "",
    stroke.shift ? "shift" : "",
    stroke.meta ? "meta" : "",
  ].filter(Boolean);
  parts.push(stroke.code ? `[${stroke.code}]` : stroke.key);
  return parts.join("+");
}

/** The spec of a chord on one platform, written with explicit modifiers (no `mod`). */
export function serializeChord(chord: Chord, platform: KeyboardPlatform): string {
  return resolveChord(chord, platform).strokes.map(serializeStroke).join(" ");
}

/** Stable identity of a stroke after platform resolution. */
export function strokeSignature(stroke: KeyStroke): string {
  const mods = [
    stroke.ctrl ? "ctrl" : "",
    stroke.alt ? "alt" : "",
    stroke.shift ? "shift" : "",
    stroke.meta ? "meta" : "",
  ].filter(Boolean).join("+");
  const key = stroke.code ? `[${stroke.code}]` : stroke.key;
  return mods ? `${mods}+${key}` : key;
}

export function chordSignature(chord: Chord, platform: KeyboardPlatform): string {
  return resolveChord(chord, platform).strokes.map(strokeSignature).join(" ");
}

const MAC_MODIFIER_SYMBOLS: Readonly<Record<string, string>> = {
  ctrl: "⌃",
  alt: "⌥",
  shift: "⇧",
  meta: "⌘",
};

const DISPLAY_KEY_NAMES: Readonly<Record<string, string>> = {
  escape: "Esc",
  enter: "Enter",
  space: "Space",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  pageup: "PgUp",
  pagedown: "PgDn",
  home: "Home",
  end: "End",
};

/** The chord as the current platform writes it: ⌘⇧M on macOS, Ctrl+Shift+M elsewhere. */
export function formatChord(chord: Chord, platform: KeyboardPlatform): string {
  return resolveChord(chord, platform).strokes.map((stroke) => formatStroke(stroke, platform)).join(" ");
}

export function formatStroke(stroke: KeyStroke, platform: KeyboardPlatform): string {
  const order: Array<"ctrl" | "alt" | "shift" | "meta"> = ["ctrl", "alt", "shift", "meta"];
  const keys = stroke.code ? [stroke.code.replace(/^Key/, "").replace(/^Digit/, "")] : [DISPLAY_KEY_NAMES[stroke.key] ?? stroke.key.toUpperCase()];
  if (platform === "mac") {
    const mods = order.filter((name) => stroke[name]).map((name) => MAC_MODIFIER_SYMBOLS[name]).join("");
    return `${mods}${keys[0]}`;
  }
  const mods = order.filter((name) => stroke[name]).map((name) => name[0].toUpperCase() + name.slice(1));
  return [...mods, keys[0]].join("+");
}

/**
 * The signature in the `aria-keyshortcuts` syntax (Control+Shift+M). A signature
 * is display formatted for the current platform — "⇧⌘M" on mac, "Ctrl+Shift+M"
 * elsewhere — so both forms are translated back to the W3C modifier names, and
 * display key names (Esc / arrows) to their `KeyboardEvent.key` spelling. A
 * chord has no ARIA form (the attribute lists simultaneous shortcuts), so only
 * its first stroke is announced.
 */
export function ariaKeyShortcut(signature: string): string {
  const stroke = (signature.split(" ")[0] ?? "").trim();
  if (!stroke) return "";
  const MODIFIERS: Readonly<Record<string, string>> = {
    "⌃": "Control", ctrl: "Control", control: "Control",
    "⌥": "Alt", alt: "Alt", option: "Alt",
    "⇧": "Shift", shift: "Shift",
    "⌘": "Meta", cmd: "Meta", command: "Meta", meta: "Meta",
  };
  const KEY_NAMES: Readonly<Record<string, string>> = {
    esc: "Escape", escape: "Escape",
    "↑": "ArrowUp", "↓": "ArrowDown", "←": "ArrowLeft", "→": "ArrowRight",
    ins: "Insert", del: "Delete",
  };
  const keyName = (raw: string): string => {
    const name = raw.startsWith("[") ? raw.slice(1, -1) : raw;
    const bare = name.replace(/^Key/, "").replace(/^Digit/, "");
    const named = KEY_NAMES[bare.toLowerCase()];
    if (named) return named;
    return bare.length === 1 ? bare.toUpperCase() : bare;
  };
  const modifiers: string[] = [];
  let rest = stroke;
  // macOS display form: the modifier symbols are concatenated in front of the
  // key (⇧⌘M), with no separators.
  while (rest.length > 1 && MODIFIERS[rest[0]]) {
    modifiers.push(MODIFIERS[rest[0]]);
    rest = rest.slice(1);
  }
  if (modifiers.length > 0) return [...modifiers, keyName(rest)].join("+");
  const parts = stroke.split("+");
  const key = parts.pop() ?? "";
  for (const part of parts) modifiers.push(MODIFIERS[part.toLowerCase()] ?? part);
  return [...modifiers, keyName(key)].join("+");
}

// ---------------------------------------------------------------------------
// `when` clauses: a boolean expression with value comparisons
//   when := expr
//   expr := term (("&&" | "||") term)*
//   term := "!"? ("(" expr ")" | comparison)
//   comparison := operand [("==" | "!=" | "<" | ">" | "<=" | ">=") operand]
//   operand := identifier-with-dots | number
// An unknown identifier is `undefined` in a boolean position (false, fail
// closed) and its own name in a comparison, so `platform == mac` reads the way
// it is written while a typo still never enables a binding.
// ---------------------------------------------------------------------------

export type ComparisonOperator = "==" | "!=" | "<" | ">" | "<=" | ">=";

export type WhenOperand =
  | { kind: "identifier"; name: string }
  | { kind: "number"; value: number };

export type WhenExpression =
  | { kind: "and"; left: WhenExpression; right: WhenExpression }
  | { kind: "or"; left: WhenExpression; right: WhenExpression }
  | { kind: "not"; operand: WhenExpression }
  | { kind: "compare"; op: ComparisonOperator; left: WhenOperand; right: WhenOperand }
  | { kind: "test"; operand: WhenOperand };

export type ContextValue = boolean | string | number;

const OPERATORS = ["&&", "||", "==", "!=", "<=", ">=", "<", ">", "!", "(", ")"] as const;
const TOKEN_RE = /\s*(\|\||&&|==|!=|<=|>=|[!()<>])|\s*(\d+(?:\.\d+)?)|\s*([A-Za-z_$][\w$.-]*)/y;

function tokenizeWhen(source: string): Array<{ kind: "op" | "number" | "identifier"; text: string }> | { error: string } {
  const tokens: Array<{ kind: "op" | "number" | "identifier"; text: string }> = [];
  let index = 0;
  while (index < source.length) {
    // Skip whitespace only (the regex consumes it, but a trailing run needs this).
    if (/\s/.test(source[index])) { index += 1; continue; }
    TOKEN_RE.lastIndex = index;
    const match = TOKEN_RE.exec(source);
    if (!match) return { error: `unexpected character "${source[index]}" at ${index}` };
    const [whole, op, number, identifier] = match;
    tokens.push(op ? { kind: "op", text: op } : number ? { kind: "number", text: number } : { kind: "identifier", text: identifier });
    index += whole.length;
  }
  return tokens;
}

class WhenParser {
  private index = 0;
  private readonly tokens: Array<{ kind: "op" | "number" | "identifier"; text: string }>;

  constructor(tokens: Array<{ kind: "op" | "number" | "identifier"; text: string }>) {
    this.tokens = tokens;
  }

  parse(): WhenExpression | { error: string } {
    const expr = this.parseOr();
    if ("error" in expr) return expr;
    if (this.index < this.tokens.length) return { error: `unexpected "${this.tokens[this.index].text}"` };
    return expr;
  }

  private peek(text?: string): boolean {
    const token = this.tokens[this.index];
    if (!token) return false;
    return text ? token.kind === "op" && token.text === text : true;
  }

  private parseOr(): WhenExpression | { error: string } {
    let left = this.parseAnd();
    if ("error" in left) return left;
    while (this.peek("||")) {
      this.index += 1;
      const right = this.parseAnd();
      if ("error" in right) return right;
      left = { kind: "or", left, right };
    }
    return left;
  }

  private parseAnd(): WhenExpression | { error: string } {
    let left = this.parseUnary();
    if ("error" in left) return left;
    while (this.peek("&&")) {
      this.index += 1;
      const right = this.parseUnary();
      if ("error" in right) return right;
      left = { kind: "and", left, right };
    }
    return left;
  }

  private parseUnary(): WhenExpression | { error: string } {
    if (this.peek("!")) {
      this.index += 1;
      const operand = this.parseUnary();
      if ("error" in operand) return operand;
      return { kind: "not", operand };
    }
    if (this.peek("(")) {
      this.index += 1;
      const inner = this.parseOr();
      if ("error" in inner) return inner;
      if (!this.peek(")")) return { error: "missing \")\"" };
      this.index += 1;
      return inner;
    }
    const left = this.parseOperand();
    if ("error" in left) return left;
    const operator = this.takeOperator();
    if (!operator) return { kind: "test", operand: left };
    const right = this.parseOperand();
    if ("error" in right) return right;
    return { kind: "compare", op: operator, left, right };
  }

  private takeOperator(): ComparisonOperator | null {
    const token = this.tokens[this.index];
    if (!token || token.kind !== "op") return null;
    if (token.text === "==" || token.text === "!=" || token.text === "<" || token.text === ">"
      || token.text === "<=" || token.text === ">=") {
      this.index += 1;
      return token.text;
    }
    return null;
  }

  private parseOperand(): WhenOperand | { error: string } {
    const token = this.tokens[this.index];
    if (!token) return { error: "expected a value" };
    this.index += 1;
    if (token.kind === "number") return { kind: "number", value: Number(token.text) };
    if (token.kind === "identifier") return { kind: "identifier", name: token.text };
    return { error: `expected a value, found "${token.text}"` };
  }
}

export function parseWhen(source: string): { expression: WhenExpression } | { error: string } {
  const trimmed = source.trim();
  if (!trimmed) return { error: "empty when clause" };
  const tokens = tokenizeWhen(trimmed);
  if ("error" in tokens) return tokens;
  if (!tokens.length) return { error: "empty when clause" };
  const parsed = new WhenParser(tokens).parse();
  if ("error" in parsed) return parsed;
  return { expression: parsed };
}

/** Every context key a `when` clause reads (the editor warns about unknown ones). */
export function collectWhenIdentifiers(expression: WhenExpression, into: Set<string> = new Set()): Set<string> {
  switch (expression.kind) {
    case "and":
    case "or":
      collectWhenIdentifiers(expression.left, into);
      collectWhenIdentifiers(expression.right, into);
      return into;
    case "not":
      return collectWhenIdentifiers(expression.operand, into);
    case "compare":
      if (expression.left.kind === "identifier") into.add(expression.left.name);
      if (expression.right.kind === "identifier") into.add(expression.right.name);
      return into;
    case "test":
      if (expression.operand.kind === "identifier") into.add(expression.operand.name);
      return into;
  }
}

function operandValue(operand: WhenOperand, get: (key: string) => ContextValue | undefined): ContextValue {
  if (operand.kind === "number") return operand.value;
  const value = get(operand.name);
  // An unknown identifier compares as its own name: `platform == mac` works
  // even before `mac` exists as a context, and a typo still cannot match a
  // context that happens to be `true`.
  return value === undefined ? operand.name : value;
}

function truthy(value: ContextValue | undefined): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value !== "" && value !== "false" && value !== "0";
  return false;
}

function compare(op: ComparisonOperator, left: ContextValue, right: ContextValue): boolean {
  if (op === "==" || op === "!=") {
    const equal = typeof left === "number" || typeof right === "number"
      ? Number(left) === Number(right)
      : String(left) === String(right);
    return op === "==" ? equal : !equal;
  }
  const a = Number(left);
  const b = Number(right);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  switch (op) {
    case "<": return a < b;
    case ">": return a > b;
    case "<=": return a <= b;
    case ">=": return a >= b;
  }
}

export function evaluateWhen(
  expression: WhenExpression,
  get: (key: string) => ContextValue | undefined,
): boolean {
  switch (expression.kind) {
    case "and": return evaluateWhen(expression.left, get) && evaluateWhen(expression.right, get);
    case "or": return evaluateWhen(expression.left, get) || evaluateWhen(expression.right, get);
    case "not": return !evaluateWhen(expression.operand, get);
    case "test": {
      // A boolean position reads the context only: an unknown key is false
      // (fail closed), unlike a comparison where it stands for its own name.
      const operand = expression.operand;
      if (operand.kind === "number") return truthy(operand.value);
      return truthy(get(operand.name));
    }
    case "compare": return compare(expression.op, operandValue(expression.left, get), operandValue(expression.right, get));
  }
}

// ---------------------------------------------------------------------------
// Layered resolution
// ---------------------------------------------------------------------------

/** The chord a declaration resolves to on this platform, or an error. */
export function chordForPlatform(
  declaration: BindingDeclaration,
  platform: KeyboardPlatform,
): { spec: string } | { error: string } {
  const spec = platform === "mac" ? declaration.mac : platform === "win" ? declaration.win : declaration.linux;
  const chosen = spec ?? declaration.key;
  if (!chosen) return { error: `no chord for platform "${platform}"` };
  return { spec: chosen };
}

function toResolved(
  declaration: BindingDeclaration,
  platform: KeyboardPlatform,
  owner: string,
  source: BindingSource,
): { binding: ResolvedBinding } | { error: string } {
  const chosen = chordForPlatform(declaration, platform);
  if ("error" in chosen) return { error: `${declaration.command || "(no command)"}: ${chosen.error}` };
  const parsed = parseKeySpec(chosen.spec);
  if ("error" in parsed) return { error: `${declaration.command || "(no command)"}: ${parsed.error}` };
  const chord = parsed.chord;
  return {
    binding: {
      command: declaration.command,
      chord,
      when: declaration.when,
      repeat: declaration.repeat === true,
      title: declaration.title,
      owner,
      source,
      signature: chordSignature(chord, platform),
    },
  };
}

/**
 * Builds the effective binding list for a platform.
 *
 * Order is priority order: evaluation walks it backwards (last wins), so the
 * user layer goes last and a newer runtime registration beats an older one.
 * User semantics follow VS Code: `-command` removes that command's defaults,
 * `command: ""` swallows the chord, `enabled: false` disables without deleting.
 */
export function resolveKeybindings(platform: KeyboardPlatform, sources: BindingSources): KeybindingResolution {
  const errors: string[] = [];
  const defaults: ResolvedBinding[] = [];

  for (const declaration of sources.core ?? []) {
    const resolved = toResolved(declaration, platform, "core", "core");
    if ("error" in resolved) { errors.push(resolved.error); continue; }
    defaults.push(resolved.binding);
  }
  for (const group of sources.ext ?? []) {
    for (const declaration of group.bindings) {
      const resolved = toResolved(declaration, platform, group.owner, "ext");
      if ("error" in resolved) { errors.push(`${group.owner}: ${resolved.error}`); continue; }
      defaults.push(resolved.binding);
    }
  }
  for (const group of sources.runtime ?? []) {
    for (const declaration of group.bindings) {
      const resolved = toResolved(declaration, platform, group.owner, "runtime");
      if ("error" in resolved) { errors.push(`${group.owner}: ${resolved.error}`); continue; }
      defaults.push(resolved.binding);
    }
  }

  let effective = defaults;
  for (const declaration of sources.user ?? []) {
    const command = typeof declaration.command === "string" ? declaration.command.trim() : "";
    const spec = platform === "mac" ? declaration.mac : platform === "win" ? declaration.win : declaration.linux;
    const keySpec = spec ?? declaration.key;

    if (command.startsWith("-")) {
      const target = command.slice(1);
      if (!target) { errors.push("user entry: \"-\" names no command"); continue; }
      const parsed = keySpec ? parseKeySpec(keySpec) : null;
      if (parsed && "error" in parsed) { errors.push(`user -${target}: ${parsed.error}`); continue; }
      const signature = parsed ? chordSignature(parsed.chord, platform) : null;
      effective = effective.filter((binding) => binding.command !== target
        || (signature !== null && binding.signature !== signature));
      continue;
    }

    if (declaration.enabled === false) {
      if (!command) { errors.push("user entry: enabled:false needs a command"); continue; }
      const parsed = keySpec ? parseKeySpec(keySpec) : null;
      if (parsed && "error" in parsed) { errors.push(`user ${command}: ${parsed.error}`); continue; }
      const signature = parsed ? chordSignature(parsed.chord, platform) : null;
      effective = effective.filter((binding) => binding.command !== command
        || (signature !== null && binding.signature !== signature));
      continue;
    }

    if (!keySpec) { errors.push(`user ${command || "\"\""}: no chord given`); continue; }
    const resolved = toResolved(declaration, platform, "user", "user");
    if ("error" in resolved) { errors.push(`user: ${resolved.error}`); continue; }
    // A user entry replaces only the bindings of the same command on the same
    // chord (the default it overrides); another chord of that command keeps
    // working, as in VS Code.
    if (command) {
      const signature = resolved.binding.signature;
      effective = effective.filter((binding) => binding.command !== command || binding.signature !== signature);
    }
    effective = [...effective, { ...resolved.binding, block: command === "" }];
  }

  return { bindings: effective, errors, conflicts: findConflicts(effective) };
}

/**
 * Chords bound more than once where the `when` clauses are equal (or either is
 * absent). Logical overlap that differs in text (`composerFocus` vs
 * `!terminalFocus`) is deliberately not judged: the editor groups equal chords
 * and the dispatcher logs the loser.
 */
export function findConflicts(bindings: ResolvedBinding[]): KeybindingConflict[] {
  const groups = new Map<string, ResolvedBinding[]>();
  for (const binding of bindings) {
    if (binding.block) continue;
    const list = groups.get(binding.signature);
    if (list) list.push(binding);
    else groups.set(binding.signature, [binding]);
  }
  const conflicts: KeybindingConflict[] = [];
  for (const [signature, list] of groups) {
    if (list.length < 2) continue;
    const overlaps = list.some((a, i) => list.some((b, j) => i !== j
      && (a.when ?? "") === (b.when ?? "")));
    if (overlaps) conflicts.push({ signature, bindings: list });
  }
  return conflicts;
}

/** Bindings of one command, in priority order. */
export function bindingsOfCommand(bindings: ResolvedBinding[], command: string): ResolvedBinding[] {
  return bindings.filter((binding) => binding.command === command);
}