"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { apiUrl } from "@/lib/base-path";
import { TERMINAL_XTERM_THEMES } from "@/lib/terminal-theme";

/**
 * An extension's `ctx.ui.custom` output, drawn by xterm.js instead of by hand.
 *
 * The extension hands over a frame — `Component.render(width)`'s lines — so this is a
 * terminal *renderer*, not a pty: every frame is written as one screen (reset, then the
 * lines). What it buys over a `<pre>` of ANSI-converted text is the part that kept biting
 * us: character cells (a selected cell is a background on spaces, and spaces are not
 * padding), box drawing and wide CJK at one fixed advance, the full SGR set including
 * reverse video and erase-in-line, and keystrokes as the bytes a terminal sends instead of
 * a hand-written key table.
 *
 * Everything outside this component keeps its current renderer.
 */

/** The app's mono stack, resolved: xterm needs a real font list for its canvas measure. */
function monoFamily(): string {
  if (typeof window === "undefined") return "monospace";
  return getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace";
}

const MAX_FONT_PX = 13;
const MIN_FONT_PX = 9;

/** Clamp a font size to the allowed range (the default range is the frame's own). */
export function clampTerminalFontSize(fontSize: number, minFontSize = MIN_FONT_PX, maxFontSize = MAX_FONT_PX): number {
  return Math.max(minFontSize, Math.min(maxFontSize, fontSize));
}
/** The panel's own width rule (`min(920px, 100%)`) minus the overlay's 20px a side. */
const PANEL_MAX_WIDTH = 920;
const OVERLAY_PADDING = 40;
/** Frame padding (12px a side) plus the terminal's own gutter. */
const FRAME_PADDING_X = 28;
const FRAME_PADDING_Y = 20;
const LINE_HEIGHT = 1.3;

/** Terminal cells a line takes: East Asian wide and fullwidth characters take two. */
function columnsOf(line: string): number {
  let columns = 0;
  for (const char of line) {
    const code = char.codePointAt(0) ?? 0;
    columns += code >= 0x1100 && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-￯]/u.test(char) ? 2 : 1;
  }
  return columns;
}

function plainText(text: string): string {
  return text.replace(/\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g, "");
}

/**
 * The width this frame may use. Two cases, because a panel has two widths:
 * - aiti-float manages the panel (it writes `left/top/width/height !important`), so the
 *   panel box is the truth and a resize must re-fit the font;
 * - no float: the panel is `max-content`, i.e. exactly this frame's width, and measuring it
 *   would be circular — fall back to the window, which is what the panel is capped by.
 */
function availableWidth(host: HTMLElement | null): number {
  if (typeof window === "undefined") return PANEL_MAX_WIDTH;
  const fallback = Math.min(PANEL_MAX_WIDTH, window.innerWidth - OVERLAY_PADDING) - FRAME_PADDING_X;
  if (!host) return fallback;
  // Once laid out the element's own content box is the truth, whatever sizes it: the panel's
  // `min(920px, 100%)`, aiti-float's full-bleed on a phone, or a dragged width.
  const own = host.clientWidth - FRAME_PADDING_X;
  return own > 40 ? own : fallback;
}

/**
 * The cell metrics for `columns`: the extension drew its frame for a terminal of that
 * width, so the font shrinks until the frame fits the panel whole — xterm wraps and cannot
 * scroll sideways, and a wrapped board is worse than a small one.
 *
 * The first estimate comes from the font's `0` advance, which is close but not what xterm
 * lays out (it rounds cell metrics per font). So the real correction is a measurement of
 * what was rendered: `report()` takes the rendered row box and shrinks the font by the
 * ratio it overshoots, which converges in one pass and is exact.
 */
function useCellMetrics(
  columns: number,
  rows: number,
  hostRef: React.RefObject<HTMLElement | null>,
  remeasure: () => void,
  minFontSize = MIN_FONT_PX,
  maxFontSize = MAX_FONT_PX,
) {
  const [fontSize, setFontSize] = useState(maxFontSize);
  const [box, setBox] = useState({ height: 0 });
  const corrections = useRef(0);
  const measure = useRef<{ cell: number } | null>(null);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const canvas = document.createElement("canvas").getContext("2d");
    const fit = () => {
      if (!canvas) return;
      canvas.font = `${MAX_FONT_PX}px ${monoFamily()}`;
      const cell = canvas.measureText("0").width / MAX_FONT_PX;
      if (!(cell > 0)) return;
      measure.current = { cell };
      corrections.current = 0;
      const fitted = availableWidth(hostRef.current) / (columns * cell);
      setFontSize(clampTerminalFontSize(Math.floor(fitted * 10) / 10, minFontSize, maxFontSize));
      // The rows' box changes with the width even when the font did not; measure again.
      remeasure();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(document.documentElement);
    const panel = hostRef.current?.closest(".extension-custom-panel");
    if (panel) observer.observe(panel);
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [columns, hostRef, remeasure, minFontSize, maxFontSize]);

  /** Called after a frame was written: the rendered row box is the truth about this font. */
  const report = useCallback((renderedWidth: number, renderedHeight: number) => {
    const available = availableWidth(hostRef.current);
    if (renderedWidth > available + 1 && corrections.current < 3) {
      corrections.current += 1;
      setFontSize((current) => {
        const next = clampTerminalFontSize(Math.floor(current * (available / renderedWidth) * 10) / 10, minFontSize, maxFontSize);
        return next < current ? next : current;
      });
      return;
    }
    // The frame is as wide as the panel gives it, so only the font needs correcting here.
    setBox((previous) => {
      // +2: xterm's row height rounds per row, and one stray pixel of overflow puts a
      // scrollbar on a panel that fits.
      const height = Math.ceil(Math.max(renderedHeight, 1)) + FRAME_PADDING_Y + 2;
      return previous.height === height ? previous : { ...previous, height };
    });
  }, [hostRef, minFontSize, maxFontSize]);

  return { fontSize, box, report };
}

/**
 * The colours extension frames are written in: the pi theme the user runs, not the page's.
 * Extensions paint theme colours (`theme.bg("selectedBg", …)`) and leave the text to the
 * terminal default, so the panel has to answer with that theme's text colour. Read once per
 * page from the host (lib/extension-ui-theme.ts).
 */
type TerminalColors = { scheme: "dark" | "light"; foreground: string };
let terminalColorsPromise: Promise<TerminalColors | null> | null = null;
function loadTerminalColors(): Promise<TerminalColors | null> {
  terminalColorsPromise ??= fetch(apiUrl("/api/extension-ui/theme"), { cache: "no-store" })
    .then((response) => (response.ok ? (response.json() as Promise<TerminalColors>) : null))
    .catch(() => null);
  return terminalColorsPromise;
}

function useTerminalColors(): TerminalColors | null {
  const [colors, setColors] = useState<TerminalColors | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadTerminalColors().then((value) => {
      if (!cancelled) setColors(value);
    });
    return () => { cancelled = true; };
  }, []);
  return colors;
}

/** The app's colour scheme, used only until the host answers with the extension's theme. */
function useAppColorScheme(): "dark" | "light" {
  const read = () => (getComputedStyle(document.documentElement).colorScheme.includes("dark") ? "dark" : "light");
  const [scheme, setScheme] = useState<"dark" | "light">("light");
  useEffect(() => {
    setScheme(read());
    const observer = new MutationObserver(() => setScheme(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setScheme(read());
    media.addEventListener("change", onChange);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", onChange);
    };
  }, []);
  return scheme;
}

export function TerminalFrame({
  lines,
  onData,
  onFocusChange,
  focusRef,
  minFontSize = MIN_FONT_PX,
  maxFontSize = MAX_FONT_PX,
  fill = false,
}: {
  /** The extension's frame, with pi's own cursor markers already dropped. */
  lines: readonly string[];
  /** Send a keystroke: xterm hands over the same bytes a terminal would. */
  onData?: (data: string) => void;
  onFocusChange?: (focused: boolean) => void;
  /** Filled with this frame's `focus()`, for the panel's mount effect and click handler. */
  focusRef?: React.MutableRefObject<(() => void) | null>;
  /** Smallest font the frame may shrink to (defaults to the frame's own 9px). */
  minFontSize?: number;
  /** Largest font the frame may grow to (defaults to the frame's own 13px). */
  maxFontSize?: number;
  /** Fill the panel's remaining height (a fullscreen custom UI) instead of sizing to its lines. */
  fill?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  /** Measure what xterm laid out on the next frame (after it applied font/frame changes). */
  const measureSoon = useRef<() => void>(() => {});
  const termRef = useRef<Terminal | null>(null);
  const onDataRef = useRef(onData);
  onDataRef.current = onData;
  const appScheme = useAppColorScheme();
  const terminalColors = useTerminalColors();
  const scheme = terminalColors?.scheme ?? appScheme;
  const foreground = terminalColors?.foreground;
  const columns = Math.max(1, ...lines.map((line) => columnsOf(plainText(line))));
  const rows = Math.max(1, lines.length);
  const { fontSize, box, report } = useCellMetrics(columns, rows, hostRef, () => measureSoon.current(), minFontSize, maxFontSize);

  // One terminal for the life of this request: frames are rewritten in place, which keeps
  // the cursor block and the selection from jumping on every redraw.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const terminal = new Terminal({
      cols: columns,
      rows,
      convertEol: false,
      // A frame is a screen, not a stream: no scrollback, and no cursor of its own.
      scrollback: 0,
      cursorBlink: false,
      disableStdin: typeof onData !== "function",
      fontSize,
      // Resolved, not the `var(...)`: xterm measures its cell with canvas, where a custom
      // property is not a font and the measurement silently falls back to another face.
      fontFamily: monoFamily(),
      lineHeight: LINE_HEIGHT,
      // The panel's own background shows through; only the palette comes from the theme.
      // A panel is a terminal picture: its default foreground has to be the one the
      // extension's theme assumes, or bare text on a themed background vanishes.
      theme: { ...TERMINAL_XTERM_THEMES[scheme], ...(foreground ? { foreground } : {}) },
    });
    terminal.open(host);
    termRef.current = terminal;
    // Measure on the frame after any layout change: the row box is the truth about the font.
    let measureFrame: number | null = null;
    measureSoon.current = () => {
      if (measureFrame !== null) cancelAnimationFrame(measureFrame);
      measureFrame = requestAnimationFrame(() => {
        measureFrame = null;
        const box = host.querySelector(".xterm-rows") as HTMLElement | null;
        if (!box) return;
        const rect = box.getBoundingClientRect();
        report(rect.width, rect.height);
      });
    };
    if (focusRef) {
      // Focus scrolls the caret's helper textarea into view, which would pan the panel to
      // the cursor (bottom-right on a phone). The panel's scroll is the person's, not ours.
      focusRef.current = () => {
        const scrolled = { left: host.scrollLeft, top: host.scrollTop };
        terminal.focus();
        keepCaretInView();
        requestAnimationFrame(() => {
          host.scrollLeft = scrolled.left;
          host.scrollTop = scrolled.top;
        });
      };
    }
    const dataListener = terminal.onData((data) => onDataRef.current?.(data));
    // Copying a selection has to reach the browser: xterm would otherwise send Ctrl+C to the
    // component. Everything else stays the extension's.
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      return !((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && terminal.hasSelection());
    });
    const textarea = host.querySelector("textarea");
    // A browser keeps the caret of the focused field in view. xterm parks its helper
    // textarea at the cursor, and in a frame wider than the panel that cursor sits past the
    // right edge — so typing panned the panel to its right end on every keystroke, which is
    // exactly the panel moving itself. Parking the caret box inside the visible corner
    // leaves the browser nothing to scroll (the box is one cell and invisible).
    const keepCaretInView = () => {
      if (!textarea) return;
      // xterm parks the box with a `-9999em` placeholder until it knows the cursor's cell.
      if (!textarea.style.left.endsWith("px") || !textarea.style.top.endsWith("px")) return;
      const box = host.getBoundingClientRect();
      const caret = textarea.getBoundingClientRect();
      const right = box.left + host.clientWidth;
      const bottom = box.top + host.clientHeight;
      let dx = 0;
      let dy = 0;
      if (caret.right > right) dx = right - caret.right;
      else if (caret.left < box.left) dx = box.left - caret.left;
      if (caret.bottom > bottom) dy = bottom - caret.bottom;
      else if (caret.top < box.top) dy = box.top - caret.top;
      if (!dx && !dy) return;
      textarea.style.left = `${(Number.parseFloat(textarea.style.left) || 0) + dx}px`;
      textarea.style.top = `${(Number.parseFloat(textarea.style.top) || 0) + dy}px`;
    };
    // xterm moves the box whenever the cursor moves, a keystroke at a time.
    const caretObserver = new MutationObserver(keepCaretInView);
    if (textarea) caretObserver.observe(textarea, { attributes: true, attributeFilter: ["style"] });
    // Panning the frame reveals other cells: re-park the caret in whatever is visible now.
    host.addEventListener("scroll", keepCaretInView, { passive: true });
    const focus = () => onFocusChange?.(true);
    const blur = () => onFocusChange?.(false);
    textarea?.addEventListener("focus", focus);
    textarea?.addEventListener("blur", blur);
    return () => {
      host.removeEventListener("scroll", keepCaretInView);
      caretObserver.disconnect();
      textarea?.removeEventListener("focus", focus);
      textarea?.removeEventListener("blur", blur);
      if (measureFrame !== null) cancelAnimationFrame(measureFrame);
      measureSoon.current = () => {};
      dataListener.dispose();
      terminal.dispose();
      termRef.current = null;
      if (focusRef) focusRef.current = null;
    };
    // Created once per request; frames, theme and metrics are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Each frame replaces the screen: reset clears the previous one (and any mode it set).
  const lastFrame = useRef("");
  const lastFont = useRef(0);
  const frameText = lines.join("\r\n");
  useLayoutEffect(() => {
    const terminal = termRef.current;
    const host = hostRef.current;
    if (!terminal || !host) return;
    const resized = terminal.cols !== columns || terminal.rows !== rows;
    const refit = lastFont.current !== fontSize;
    // A panel re-renders whenever the session says anything; an identical frame must not
    // repaint, or the whole panel flashes for events that have nothing to do with it. A new
    // font size still needs a measurement — that is how the frame converges on the panel's
    // width — so measure and leave the screen alone.
    if (!resized && !refit && lastFrame.current === frameText) return;
    if (resized) terminal.resize(columns, rows);
    // Overwrite in place instead of reset(): clearing the screen first is exactly the flash
    // this avoids. Autowrap off so a full-width line cannot push the next one down, each
    // line erased to its end, and everything below the last line cleared.
    if (!resized && lastFrame.current === frameText) {
      // Only the font changed: measure, do not redraw.
      measureSoon.current();
      lastFont.current = fontSize;
      return;
    }
    const scrolled = { left: host.scrollLeft, top: host.scrollTop };
    terminal.write(
      "\x1b[?7l\x1b[H" + lines.map((line) => line + "\x1b[K").join("\r\n") + "\x1b[J\x1b[?7h\x1b[?25l",
      // xterm parses in chunks: measuring in a rAF can still land before the last rows.
      () => measureSoon.current(),
    );
    // Writing moves xterm's helper textarea to the cursor, and the browser may bring that
    // into view — which reads as the panel scrolling itself to the bottom-right corner.
    host.scrollLeft = scrolled.left;
    host.scrollTop = scrolled.top;
    lastFrame.current = frameText;
    lastFont.current = fontSize;
    // What xterm actually laid out, not what the font's advance promised.
    measureSoon.current();
  }, [frameText, lines, columns, rows, fontSize, report]);

  useEffect(() => {
    const terminal = termRef.current;
    if (!terminal) return;
    terminal.options.fontSize = fontSize;
    // The layout for the new size lands after this commit; measure then, not before.
    measureSoon.current();
  }, [fontSize, report]);

  useEffect(() => {
    const terminal = termRef.current;
    if (terminal) terminal.options.theme = { ...TERMINAL_XTERM_THEMES[scheme], ...(foreground ? { foreground } : {}) };
  }, [scheme, foreground]);

  return (
    <div
      ref={hostRef}
      className="extension-terminal-frame"
      style={{
        width: "100%",
        ...(fill ? { flex: "1 1 0", height: "auto", maxHeight: "none" } : { height: box.height || undefined, maxHeight: "min(760px, 100%)" }),
        maxWidth: "100%",
        minWidth: 0,
        minHeight: 0,
        padding: "10px 12px",
        overflow: "auto",
        // A rewritten frame is not a reason for the panel to move; the scroll stays where
        // the person left it (no scroll anchoring against the frame being replaced).
        overflowAnchor: "none",
      }}
    />
  );
}
