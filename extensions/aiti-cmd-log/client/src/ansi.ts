/**
 * aiti-cmd-log · ANSI text rendering for command logs.
 *
 * Command output is a terminal stream: SGR colors/styles plus cursor control.
 * The full-log viewer keeps its virtualized <pre> layout (GB-scale logs never
 * enter memory whole), so this module turns one window's text into styled runs
 * instead of driving a terminal emulator:
 *   - SGR (16/256/24-bit colors, bold/dim/italic/underline/strike/inverse/hidden)
 *     becomes a semantic style; the component maps it to CSS.
 *   - carriage return / backspace / erase-in-line are replayed on a per-line
 *     cell buffer, so progress bars show their final state instead of every
 *     update concatenated.
 *   - other CSI/OSC sequences are dropped, as a terminal never prints them.
 * Newlines are always preserved one-for-one: the viewer maps rendered rows back
 * to file lines, so the row count must not change.
 */

export type AnsiColor = { index: number } | { r: number; g: number; b: number };

export interface AnsiStyle {
  fg: AnsiColor | null;
  bg: AnsiColor | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  blink: boolean;
  inverse: boolean;
  hidden: boolean;
  strike: boolean;
}

export interface AnsiRun {
  text: string;
  /** null = default terminal colors, no attributes. */
  style: AnsiStyle | null;
}

/** Base-16 palette variable names, in ANSI order (0-7 then the bright 8-15). */
export const ANSI_COLOR_NAMES = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "bright-black", "bright-red", "bright-green", "bright-yellow",
  "bright-blue", "bright-magenta", "bright-cyan", "bright-white",
] as const;

const DEFAULT_STYLE: AnsiStyle = Object.freeze({
  fg: null, bg: null, bold: false, dim: false, italic: false, underline: false,
  blink: false, inverse: false, hidden: false, strike: false,
});

function sameColor(a: AnsiColor | null, b: AnsiColor | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if ("index" in a || "index" in b) return "index" in a && "index" in b && a.index === b.index;
  return a.r === b.r && a.g === b.g && a.b === b.b;
}

function sameStyle(a: AnsiStyle | null, b: AnsiStyle | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return sameColor(a.fg, b.fg) && sameColor(a.bg, b.bg)
    && a.bold === b.bold && a.dim === b.dim && a.italic === b.italic
    && a.underline === b.underline && a.blink === b.blink && a.inverse === b.inverse
    && a.hidden === b.hidden && a.strike === b.strike;
}

interface Cell { ch: string; style: AnsiStyle }

interface Escape { kind: "csi" | "osc" | "other"; end: number; params: string; final: string }

/**
 * One escape sequence starting at `i`; null when the text ends inside it (the
 * caller drops that tail and may hand it to the next window).
 */
function parseEscape(s: string, i: number): Escape | null {
  if (i + 1 >= s.length) return null;
  if (s[i + 1] === "[") {
    let j = i + 2;
    while (j < s.length) {
      const code = s.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) return { kind: "csi", end: j + 1, params: s.slice(i + 2, j), final: s[j] };
      if (code < 0x20 || code > 0x3f) return { kind: "csi", end: j, params: s.slice(i + 2, j), final: "" };
      j++;
    }
    return null;
  }
  if (s[i + 1] === "]") {
    let j = i + 2;
    while (j < s.length) {
      if (s[j] === "\x07") return { kind: "osc", end: j + 1, params: "", final: "" };
      if (s[j] === "\x1b" && s[j + 1] === "\\") return { kind: "osc", end: j + 2, params: "", final: "" };
      j++;
    }
    return null;
  }
  let j = i + 1;
  while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
  if (j >= s.length) return null;
  return { kind: "other", end: j + 1, params: "", final: s[j] };
}

/** An escape sequence cut by the end of this window: the next window continues it. */
export function incompleteEscapeTail(text: string): string {
  const s = String(text ?? "");
  let i = 0;
  while (i < s.length) {
    if (s[i] !== "\x1b") { i++; continue; }
    const esc = parseEscape(s, i);
    if (!esc) return s.slice(i);
    i = esc.end;
  }
  return "";
}

const ANSI_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

/** Plain text fallback for very large blocks (no span explosion). */
export function stripAnsi(text: string): string {
  return String(text ?? "").replace(ANSI_RE, "").replace(/\r(?!\n)/g, "");
}

/**
 * SGR parameters, one entry per attribute, extended colors kept together:
 * `38;5;n`, `38;2;r;g;b` (also from the `38:2::r:g:b` colon form).
 */
function sgrAttributes(params: string): string[] {
  const groups = params.split(";");
  const attributes: string[] = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group.includes(":")) {
      const [code, mode, ...args] = group.split(":");
      if ((code === "38" || code === "48" || code === "58") && mode === "5") attributes.push(`${code};5;${args[0] ?? ""}`);
      else if ((code === "38" || code === "48" || code === "58") && mode === "2") attributes.push(`${code};2;${args.slice(-3).join(";")}`);
      else attributes.push(group);
      continue;
    }
    if ((group === "38" || group === "48" || group === "58") && (groups[i + 1] === "5" || groups[i + 1] === "2")) {
      const length = groups[i + 1] === "5" ? 3 : 5;
      attributes.push(groups.slice(i, i + length).join(";"));
      i += length - 1;
    } else {
      attributes.push(group === "" ? "0" : String(Number(group)));
    }
  }
  return attributes;
}

function extendedColor(args: string[]): AnsiColor | null {
  const mode = Number(args[0]);
  if (mode === 5) {
    const index = Number(args[1]);
    return Number.isFinite(index) && index >= 0 ? { index } : null;
  }
  if (mode === 2) {
    const [r, g, b] = args.slice(-3).map(Number);
    if (![r, g, b].every((v) => Number.isFinite(v))) return null;
    const cl = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
    return { r: cl(r), g: cl(g), b: cl(b) };
  }
  return null;
}

function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  let next = style;
  for (const attr of sgrAttributes(params)) {
    const parts = attr.split(";");
    const code = Number(parts[0]);
    if (code === 38 || code === 48 || code === 58) {
      const color = extendedColor(parts.slice(1));
      if (color && code === 38) next = { ...next, fg: color };
      else if (color && code === 48) next = { ...next, bg: color };
      continue;
    }
    switch (code) {
      case 0: next = DEFAULT_STYLE; break;
      case 1: next = { ...next, bold: true }; break;
      case 2: next = { ...next, dim: true }; break;
      case 3: next = { ...next, italic: true }; break;
      case 4: next = { ...next, underline: true }; break;
      case 5: case 6: next = { ...next, blink: true }; break;
      case 7: next = { ...next, inverse: true }; break;
      case 8: next = { ...next, hidden: true }; break;
      case 9: next = { ...next, strike: true }; break;
      case 21: case 22: next = { ...next, bold: false, dim: false }; break;
      case 23: next = { ...next, italic: false }; break;
      case 24: next = { ...next, underline: false }; break;
      case 25: next = { ...next, blink: false }; break;
      case 27: next = { ...next, inverse: false }; break;
      case 28: next = { ...next, hidden: false }; break;
      case 29: next = { ...next, strike: false }; break;
      case 39: next = { ...next, fg: null }; break;
      case 49: next = { ...next, bg: null }; break;
      default:
        if (code >= 30 && code <= 37) next = { ...next, fg: { index: code - 30 } };
        else if (code >= 90 && code <= 97) next = { ...next, fg: { index: code - 90 + 8 } };
        else if (code >= 40 && code <= 47) next = { ...next, bg: { index: code - 40 } };
        else if (code >= 100 && code <= 107) next = { ...next, bg: { index: code - 100 + 8 } };
    }
  }
  return next;
}

/**
 * One window's ANSI text as styled runs. Control sequences that a terminal
 * would interpret by moving the cursor are replayed on the current line where
 * cheap (CR, BS, CSI K/G/C/D/J), dropped otherwise.
 */
export function ansiRuns(text: string): AnsiRun[] {
  const s = String(text ?? "");
  const runs: AnsiRun[] = [];
  let style: AnsiStyle = DEFAULT_STYLE;
  let line: (Cell | undefined)[] = [];
  let col = 0;

  const flush = (newline: boolean) => {
    let buf = "";
    let cur: AnsiStyle | null = null;
    let started = false;
    const ship = () => { if (buf) { runs.push({ text: buf, style: cur }); buf = ""; } };
    for (let i = 0; i < line.length; i++) {
      const cell = line[i];
      const st = cell ? cell.style : DEFAULT_STYLE;
      const stOrNull = st === DEFAULT_STYLE ? null : st;
      if (!started) { cur = stOrNull; started = true; }
      else if (!sameStyle(cur, stOrNull)) { ship(); cur = stOrNull; }
      buf += cell ? cell.ch : " ";
    }
    if (newline) buf += "\n";
    ship();
    line = [];
    col = 0;
  };

  const put = (ch: string) => {
    line[col] = { ch, style };
    col++;
  };
  const count = (params: string, dflt: number): number => {
    const n = parseInt(params.split(";")[0] || "", 10);
    return Number.isFinite(n) ? n : dflt;
  };
  const eraseLine = (mode: number) => {
    if (mode === 2) { line = []; return; }
    if (mode === 1) {
      for (let j = 0; j <= col; j++) line[j] = { ch: " ", style };
      return;
    }
    line.length = Math.min(line.length, col);
  };
  const handleCsi = (params: string, final: string) => {
    if (final === "m") { style = applySgr(style, params); return; }
    if (final === "K") { eraseLine(count(params, 0)); return; }
    if (final === "J") {
      const mode = count(params, 0);
      if (mode === 2 || mode === 3) line = [];
      else if (mode === 0) line.length = Math.min(line.length, col);
      return;
    }
    if (final === "G") { col = Math.max(0, count(params, 1) - 1); return; }
    if (final === "C") { col += Math.max(0, count(params, 1)); return; }
    if (final === "D") { col = Math.max(0, col - Math.max(0, count(params, 1))); return; }
  };

  let i = 0;
  while (i < s.length) {
    if (s[i] !== "\x1b") {
      const cp = s.codePointAt(i);
      const ch = cp === undefined ? s[i] : String.fromCodePoint(cp);
      if (ch === "\n") flush(true);
      else if (ch === "\r") col = 0;
      else if (ch === "\b") col = Math.max(0, col - 1);
      else put(ch);
      i += ch.length;
      continue;
    }
    const esc = parseEscape(s, i);
    if (!esc) break; // incomplete tail: dropped (the next window continues it)
    if (esc.kind === "csi") handleCsi(esc.params, esc.final);
    i = esc.end;
  }
  flush(false);
  return runs;
}

/** xterm's 256-color palette entries 16-255 (0-15 come from the app palette). */
function xterm256(n: number): string {
  if (n < 16) return `var(--cmdlog-ansi-${ANSI_COLOR_NAMES[n]})`;
  if (n < 232) {
    const v = n - 16;
    const levels = [Math.floor(v / 36), Math.floor((v % 36) / 6), v % 6];
    const q = (x: number) => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${q(levels[0])}, ${q(levels[1])}, ${q(levels[2])})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

/** A semantic color as CSS: base 16 are theme variables, the rest exact. */
export function ansiColorCss(color: AnsiColor, bold = false): string {
  if ("index" in color) {
    let n = color.index;
    if (bold && n < 8) n += 8; // terminals draw bold basic colors as the bright pair
    return n < 16 ? `var(--cmdlog-ansi-${ANSI_COLOR_NAMES[n]})` : xterm256(n);
  }
  return `rgb(${color.r}, ${color.g}, ${color.b})`;
}

/** Inline CSS for a run's style; empty for the default style. */
export function ansiRunStyle(style: AnsiStyle | null): Record<string, string | number> {
  if (!style) return {};
  let fg = style.fg ? ansiColorCss(style.fg, style.bold) : undefined;
  let bg = style.bg ? ansiColorCss(style.bg) : undefined;
  if (style.inverse) {
    const f = fg ?? "var(--cmdlog-ansi-fg)";
    const b = bg ?? "var(--cmdlog-ansi-bg)";
    fg = b;
    bg = f;
  }
  const css: Record<string, string | number> = {};
  if (fg) css.color = fg;
  if (bg) css.background = bg;
  if (style.bold) css.fontWeight = 700;
  if (style.dim) css.opacity = 0.65;
  if (style.italic) css.fontStyle = "italic";
  const decoration: string[] = [];
  if (style.underline) decoration.push("underline");
  if (style.strike) decoration.push("line-through");
  if (decoration.length) css.textDecoration = decoration.join(" ");
  if (style.hidden) css.visibility = "hidden";
  return css;
}
