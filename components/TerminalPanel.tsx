"use client";

import { apiUrl } from "@/lib/base-path";
import { copyText } from "@/lib/clipboard";
import { findTerminalMatches, nextTerminalMatch, type TerminalFindMatch } from "@/lib/terminal-find";
import { useContextMenu, useContextMenuTrigger, type ContextMenuTriggerTarget } from "./ContextMenu.tsx";
import type { SidebarMenuItem } from "./SidebarMenu.tsx";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { terminalFontSize, useChatAppearance } from "@/hooks/useChatAppearance";
import { useI18n } from "@/hooks/useI18n";
import { setTerminalTheme, useTerminalTheme } from "@/hooks/useTerminalTheme";
import { subscribeFontPreferences } from "@/hooks/useFontPreferences";
import { shortenPath } from "@/lib/display-path";
import { readFontWeight } from "@/lib/font-preferences";
import { createTerminalWriter, terminalRequest } from "@/lib/terminal-client";
import { onConnStarvation } from "@/lib/conn-guard";
import { getEventBus, type BusEventSource } from "@/lib/event-bus-client";
import { pageId, trackEventSource } from "@/lib/page-debug";
import { applyTerminalModifiers, terminalExtraKeySequence, type TerminalExtraKey } from "@/lib/terminal-extra-keys";
import type { TerminalEvent } from "@/lib/terminal-manager";
import { TERMINAL_XTERM_THEMES } from "@/lib/terminal-theme";
import { attachTouchPaste, canReadClipboard, keepPasteOutOfTextarea } from "@/lib/terminal-touch-paste.ts";
import { TerminalExtraKeys, useTerminalExtraKeysVisible, useTerminalModifiers } from "./TerminalExtraKeys.tsx";
import type { TerminalTab } from "./terminal-tab-state.ts";

interface Props {
  tab: TerminalTab;
  active: boolean;
  onNew: () => void;
  onRestart: () => void;
  onClosed: () => void;
  onCloseError: () => void;
}

function shouldAutofocusTerminal() {
  // On touch devices, let a real tap focus xterm and open the software keyboard.
  // Programmatic focus can leave iOS focused without showing its keyboard.
  return window.matchMedia("(pointer: fine)").matches;
}

const findButtonStyle: CSSProperties = {
  display: "inline-flex", alignItems: "center", justifyContent: "center",
  minWidth: 22, height: 22, padding: "0 4px",
  background: "transparent", border: "1px solid transparent", borderRadius: 5,
  color: "var(--text-muted)", cursor: "pointer", fontSize: 11,
};

export function TerminalPanel({ tab, active, onNew, onRestart, onClosed, onCloseError }: Props) {
  const { t } = useI18n();
  const { id, cwd, restored } = tab;
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const startRef = useRef<Promise<void>>(Promise.resolve());
  const writerRef = useRef<ReturnType<typeof createTerminalWriter> | null>(null);
  const callbacksRef = useRef({ onClosed, onCloseError });
  callbacksRef.current = { onClosed, onCloseError };
  const [status, setStatus] = useState<"connecting" | "ready" | "exited" | "error">("connecting");
  const [error, setError] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [reconnectKey, setReconnectKey] = useState(0);
  // Find bar: query + flags, the last match list (a ref, so next/prev continue
  // from the current one without re-scanning) and the shown position.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findCount, setFindCount] = useState(0);
  const [findIndex, setFindIndex] = useState(-1);
  const findStateRef = useRef<{ matches: TerminalFindMatch[]; index: number }>({ matches: [], index: -1 });
  const terminalMenu = useContextMenu();
  const terminalMenuTarget = useRef<HTMLElement | null>(null);
  const { modifiers, consumeModifiers, toggleModifier } = useTerminalModifiers();
  const showExtraKeys = useTerminalExtraKeysVisible();
  const theme = useTerminalTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const fontSize = terminalFontSize(useChatAppearance().fontSize);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const refitRef = useRef<() => void>(() => {});

  const sendExtraKey = (key: TerminalExtraKey) => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    const sequence = terminalExtraKeySequence(key, consumeModifiers(), terminal.modes.applicationCursorKeysMode);
    terminal.input(sequence, true);
  };

  // The extra keys' Paste key. iOS shows its own Paste button first; dismissing it rejects.
  const pasteFromClipboard = () => {
    void navigator.clipboard.readText().then((text) => {
      if (text) terminalRef.current?.paste(text);
    }, () => {});
  };

  // Right-click menu: the terminal's own actions (the xterm right-click stays
  // untouched; the handler sits above it in the capture phase).
  const buildTerminalMenu = (): ContextMenuTriggerTarget | null => {
    const terminal = terminalRef.current;
    if (!terminal) return null;
    const selection = terminal.getSelection();
    const items: SidebarMenuItem[] = [];
    if (selection) {
      items.push({ type: "item", id: "copy", label: t("ctx.terminal.copy"), onSelect: () => { void copyText(selection); } });
    }
    items.push({
      type: "item",
      id: "paste",
      label: t("ctx.terminal.paste"),
      disabled: !canReadClipboard(),
      disabledReason: canReadClipboard() ? undefined : t("ctx.terminal.pasteUnavailable"),
      onSelect: pasteFromClipboard,
    });
    items.push({ type: "item", id: "select-all", label: t("ctx.terminal.selectAll"), onSelect: () => terminal.selectAll() });
    items.push({ type: "item", id: "find", label: t("ctx.terminal.find"), onSelect: () => setFindOpen(true) });
    items.push({ type: "item", id: "clear", label: t("ctx.terminal.clear"), onSelect: () => terminal.clear() });
    items.push({ type: "item", id: "scroll-bottom", label: t("ctx.terminal.scrollBottom"), onSelect: () => terminal.scrollToBottom() });
    return { items, opts: { ariaLabel: t("ctx.aria.terminal"), surface: "terminal", element: terminalMenuTarget.current } };
  };
  const terminalMenuTrigger = useContextMenuTrigger(terminalMenu.open, buildTerminalMenu);

  // Find: scan the buffer lines, show the match as a selection and scroll to it.
  const readBufferLines = (): string[] => {
    const terminal = terminalRef.current;
    if (!terminal) return [];
    const buffer = terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < buffer.length; row += 1) lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
    return lines;
  };
  const stepFind = (direction: "next" | "prev") => {
    const terminal = terminalRef.current;
    const state = findStateRef.current;
    if (!terminal || state.matches.length === 0) return;
    const index = state.index < 0
      ? nextTerminalMatch(state.matches, terminal.buffer.active.viewportY, direction)
      : direction === "next"
        ? (state.index + 1) % state.matches.length
        : (state.index - 1 + state.matches.length) % state.matches.length;
    state.index = index;
    setFindIndex(index);
    const match = state.matches[index];
    terminal.select(match.column, match.row, match.length);
    terminal.scrollToLine(Math.max(0, match.row - 2));
  };
  useEffect(() => {
    if (!findOpen) {
      findStateRef.current = { matches: [], index: -1 };
      terminalRef.current?.clearSelection();
      return;
    }
    const matches = findTerminalMatches(readBufferLines(), findQuery, { caseSensitive: findCaseSensitive, regex: findRegex });
    findStateRef.current = { matches, index: -1 };
    setFindCount(matches.length);
    stepFind("next");
    // findQuery/flags drive the scan; stepFind reads the ref it just filled.
  }, [findOpen, findQuery, findCaseSensitive, findRegex]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    let events: EventSource | BusEventSource | null = null;
    let offset: number | undefined;
    let connected = false;
    let exited = false;
    let inputFailed = false;
    // Each connection's first output is history: what the shell printed before this page
    // connected. xterm answers the questions in it again (cursor position, colours, device
    // attributes) and the programs that asked have gone, so the shell would take the answers
    // as typing. Nothing xterm emits is sent while history is being drawn. A shell this panel
    // just started has had no page yet: it may still be waiting for the answer (fish 4.1+ asks
    // for the device attributes at startup), so its first output is answered.
    let awaitingHistory = false;
    let drawingHistory = 0;
    setStatus("connecting");
    setError(null);
    setExitCode(null);

    const readTerminalFont = () => {
      const style = getComputedStyle(container);
      return {
        fontFamily: style.getPropertyValue("--font-mono").trim() || "monospace",
        // Base weights stop at 600, so xterm's default bold (700) stays heavier.
        fontWeight: readFontWeight(style.getPropertyValue("--font-mono-weight")),
      };
    };
    const terminal = new Terminal({
      cursorBlink: true,
      ...readTerminalFont(),
      fontSize: fontSizeRef.current,
      lineHeight: 1.25,
      scrollback: 8000,
      // Off on purpose: xterm's screen-reader mode drops text an IME commits as
      // `insertText` (xtermjs/xterm.js#3679), and that is how a Chinese IME types its
      // punctuation; characters that go through a composition arrive either way.
      // Revisit when xterm fixes it (#5835, #6354).
      screenReaderMode: false,
      disableStdin: true,
      theme: TERMINAL_XTERM_THEMES[themeRef.current],
    });
    terminalRef.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
    const detachTouchPaste = terminal.element && screen && terminal.textarea && window.matchMedia("(any-pointer: coarse)").matches
      ? attachTouchPaste(terminal.element, screen, terminal.textarea)
      : () => {};
    const detachPasteGuard = terminal.textarea ? keepPasteOutOfTextarea(terminal.textarea) : () => {};
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && key === "v") return false;
      if ((event.ctrlKey || event.metaKey) && key === "c" && terminal.hasSelection()) return false;
      return true;
    });

    const writer = createTerminalWriter(id, (reason) => {
      if (disposed) return;
      inputFailed = true;
      terminal.options.disableStdin = true;
      setError(reason.message);
      setStatus("error");
    });
    writerRef.current = writer;
    const onData = terminal.onData((data) => {
      if (connected && !exited && !inputFailed && !drawingHistory) writer.write(applyTerminalModifiers(data, consumeModifiers()));
    });
    const fitAndResize = () => {
      if (!container.offsetWidth || !container.offsetHeight) return;
      fit.fit();
    };
    const onResize = terminal.onResize(({ cols, rows }) => {
      if (!connected || exited || inputFailed) return;
      writer.resize(Math.max(2, cols), Math.max(2, rows));
    });
    refitRef.current = fitAndResize;
    const resizeObserver = new ResizeObserver(fitAndResize);
    resizeObserver.observe(container);
    const updateFont = () => {
      if (disposed) return;
      const font = readTerminalFont();
      terminal.options.fontFamily = font.fontFamily;
      terminal.options.fontWeight = font.fontWeight;
      fitAndResize();
    };
    const unsubscribeFonts = subscribeFontPreferences(updateFont);

    const connect = () => {
      if (disposed || exited || !navigator.onLine) return;
      events?.close();
      // Event handler (shared by the bus and the legacy SSE channel): output
      // frames are deduplicated by offset (this also covers the race where the
      // buffered snapshot fills the gap after the bus subscription becomes
      // ready: stale snapshots with an older offset are dropped outright, and
      // reset only applies when the snapshot is not behind)
      const handleEvent = (event: TerminalEvent) => {
        if (event.type === "output") {
          const history = awaitingHistory;
          awaitingHistory = false;
          if (event.reset) terminal.reset();
          else if (offset !== undefined && event.offset <= offset) return;
          if (history && event.data) {
            drawingHistory += 1;
            terminal.write(event.data, () => { drawingHistory -= 1; });
          } else {
            terminal.write(event.data);
          }
          offset = event.offset;
        } else {
          exited = true;
          connected = false;
          terminal.options.disableStdin = true;
          events?.close();
          setExitCode(event.type === "exit" ? event.exitCode : null);
          setStatus("exited");
        }
      };
      // Single SSE convergence point for page events: if the bus is available,
      // subscribe to terminal-<id> (the command extension's pattern: after
      // ready, fetch the /buffered snapshot to fill the gap and dedupe by
      // seq(offset)); if not, fall back to a plain EventSource.
      const bus = getEventBus(`/api/terminal/${encodeURIComponent(id)}/events`, {
        topic: `terminal-${id}`,
      });
      if (bus) {
        events = bus;
        bus.onmessage = (message) => handleEvent(JSON.parse(message.data) as TerminalEvent);
        bus.onopen = () => {
          connected = true;
          if (!inputFailed) {
            terminal.options.disableStdin = false;
            setStatus("ready");
            fitAndResize();
            writer.resize(terminal.cols, terminal.rows);
            if (container.offsetWidth && container.offsetHeight) terminal.focus();
          }
          // Subscribe first, then snapshot: fetch on both reconnect and first
          // connect (snapshot ⊇ the ready moment; live frames and the snapshot
          // are deduplicated by offset and join seamlessly; snapshots that are
          // behind are dropped to prevent regressions)
          const snapCursor = offset;
          fetch(apiUrl(`/api/terminal/${encodeURIComponent(id)}/buffered${snapCursor === undefined ? "" : `?after=${snapCursor}`}`))
            .then((r) => (r.ok ? r.json() : null))
            .then((snap: { output?: TerminalEvent & { type: "output" }; exited?: boolean; exitCode?: number | null } | null) => {
              if (disposed || exited || !snap?.output) return;
              if (snapCursor !== undefined && snap.output.offset <= (offset ?? snapCursor)) return;
              handleEvent(snap.output);
              if (snap.exited) handleEvent({ type: "exit", exitCode: snap.exitCode ?? 0 });
            })
            .catch(() => { /* Snapshot failure is not fatal: the next live frame or a reconnect fills the gap */ });
        };
        bus.onerror = () => {
          if (disposed || exited) return;
          connected = false;
          terminal.options.disableStdin = true;
          if (events && events.readyState === 2 /* CLOSED: bus absence is final (one-shot onerror) */) {
            connect(); // Re-run the decision: getEventBus returns null from now on → falls through to the plain EventSource below
            return;
          }
          setStatus("connecting");
        };
        return;
      }
      // `holder`: the page, for the Debug panel's connected pages.
      const query = new URLSearchParams({ holder: pageId() });
      if (offset !== undefined) query.set("after", String(offset));
      events = trackEventSource("terminal", new EventSource(apiUrl(`/api/terminal/${encodeURIComponent(id)}/events?${query}`)), cwd);
      events.onmessage = (message) => {
        handleEvent(JSON.parse(message.data) as TerminalEvent);
      };
      events.onopen = () => {
        // Also runs when the browser reconnects the stream by itself.
        awaitingHistory = restored || reconnectKey > 0 || offset !== undefined;
        connected = true;
        if (inputFailed) return;
        terminal.options.disableStdin = false;
        setStatus("ready");
        fitAndResize();
        writer.resize(Math.max(2, terminal.cols), Math.max(2, terminal.rows));
        if (shouldAutofocusTerminal() && container.offsetWidth && container.offsetHeight) terminal.focus();
      };
      events.onerror = () => {
        if (disposed || exited) return;
        connected = false;
        terminal.options.disableStdin = true;
        setStatus(events?.readyState === EventSource.CLOSED ? "error" : "connecting");
      };
    };

    startRef.current = (async () => {
      fitAndResize();
      if (restored || reconnectKey > 0) {
        // Restoring a tab must never silently launch a replacement shell.
        await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`);
      } else {
        await terminalRequest("/api/terminal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, cwd, cols: terminal.cols, rows: terminal.rows }),
        });
      }
      connect();
    })().catch((reason: Error) => {
      if (disposed) return;
      setError(reason.message);
      setStatus("error");
    });

    const pageHide = () => {
      connected = false;
      terminal.options.disableStdin = true;
      events?.close();
      if (!exited && !inputFailed) setStatus("connecting");
    };
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted) connect(); };
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    window.addEventListener("offline", pageHide);
    window.addEventListener("online", connect);
    // Connection-pool starvation yield (anti-deadlock, lib/conn-guard): when
    // starved, the terminal SSE and other long-lived connections together fill
    // up the same-host socket pool, so yield proactively; pageHide/connect
    // already implement the yield/recover semantics, so reuse them directly.
    const unstarve = onConnStarvation((starved) => { if (starved) pageHide(); else connect(); });
    return () => {
      disposed = true;
      unstarve();
      events?.close();
      void writer.stop();
      resizeObserver.disconnect();
      unsubscribeFonts();
      onData.dispose();
      onResize.dispose();
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
      window.removeEventListener("offline", pageHide);
      window.removeEventListener("online", connect);
      detachTouchPaste();
      detachPasteGuard();
      terminal.dispose();
      terminalRef.current = null;
      refitRef.current = () => {};
    };
  }, [id, cwd, restored, reconnectKey, consumeModifiers]);

  useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.theme = TERMINAL_XTERM_THEMES[theme];
  }, [theme]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || terminal.options.fontSize === fontSize) return;
    // A refit sends the new cols/rows to the shell through onResize, as a font change does.
    terminal.options.fontSize = fontSize;
    refitRef.current();
  }, [fontSize]);

  useEffect(() => {
    if (active && shouldAutofocusTerminal()) terminalRef.current?.focus();
  }, [active]);

  useEffect(() => {
    if (!tab.closing) return;
    let cancelled = false;
    if (terminalRef.current) terminalRef.current.options.disableStdin = true;
    void (async () => {
      await startRef.current;
      await writerRef.current?.stop();
      await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true });
      if (!cancelled) callbacksRef.current.onClosed();
    })().catch((reason: Error) => {
      if (cancelled) return;
      setError(reason.message);
      setStatus("error");
      callbacksRef.current.onCloseError();
    });
    return () => { cancelled = true; };
  }, [id, tab.closing]);

  const nextTheme = theme === "dark" ? "light" : "dark";
  const themeLabel = nextTheme === "light" ? "terminal.lightTheme" : "terminal.darkTheme";

  return (
    <section className="terminal-panel" data-terminal-theme={theme} aria-label={t("terminal.title")}>
      <header className="terminal-panel-header">
        <span className="terminal-panel-path" title={cwd}><span>{shortenPath(cwd)}</span></span>
        <span className={`terminal-status-dot is-${status}`} title={t(`terminal.${status}`)} />
        <div className="terminal-panel-actions">
          {status === "error" && (
            <button type="button" onClick={() => setReconnectKey((key) => key + 1)} disabled={Boolean(tab.closing)} title={t("terminal.reconnect")} aria-label={t("terminal.reconnect")}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2" />
              </svg>
            </button>
          )}
          <button type="button" onClick={() => setTerminalTheme(nextTheme)} title={t(themeLabel)} aria-label={t(themeLabel)}>
            {nextTheme === "light" ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            )}
          </button>
          <button type="button" onClick={onNew} title={t("terminal.new")} aria-label={t("terminal.new")}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <button type="button" onClick={onRestart} disabled={Boolean(tab.closing)} title={t("terminal.restart")} aria-label={t("terminal.restart")}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M20 11a8 8 0 1 0-2.34 5.66" /><polyline points="20 4 20 11 13 11" />
            </svg>
          </button>
        </div>
      </header>
      <div>
        {error && <div className="terminal-panel-error" role="alert">{error}</div>}
        {status === "exited" && <div className="terminal-panel-exit" role="status">{exitCode === null ? t("terminal.exited") : t("terminal.exitCode", { code: exitCode })}</div>}
      </div>
      {findOpen && (
        <div
          role="search"
          style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 8px", borderBottom: "1px solid var(--border)", fontSize: 12, flexShrink: 0 }}
        >
          <input
            autoFocus
            value={findQuery}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setFindOpen(false);
              } else if (event.key === "Enter") {
                event.preventDefault();
                stepFind(event.shiftKey ? "prev" : "next");
              }
            }}
            placeholder={t("ctx.terminal.findPlaceholder")}
            aria-label={t("ctx.terminal.findPlaceholder")}
            style={{ flex: 1, minWidth: 0, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, padding: "3px 8px", fontSize: 12, color: "var(--text)" }}
          />
          <span style={{ minWidth: 52, textAlign: "center", color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>
            {findCount === 0 ? t("ctx.terminal.findNoMatch") : `${findIndex + 1}/${findCount}`}
          </span>
          <button type="button" onClick={() => stepFind("prev")} aria-label={t("ctx.terminal.findPrev")} title={t("ctx.terminal.findPrev")} style={findButtonStyle}>↑</button>
          <button type="button" onClick={() => stepFind("next")} aria-label={t("ctx.terminal.findNext")} title={t("ctx.terminal.findNext")} style={findButtonStyle}>↓</button>
          <button type="button" aria-pressed={findCaseSensitive} onClick={() => setFindCaseSensitive((value) => !value)} aria-label={t("ctx.terminal.findCase")} title={t("ctx.terminal.findCase")} style={{ ...findButtonStyle, color: findCaseSensitive ? "var(--accent)" : undefined }}>Aa</button>
          <button type="button" aria-pressed={findRegex} onClick={() => setFindRegex((value) => !value)} aria-label={t("ctx.terminal.findRegex")} title={t("ctx.terminal.findRegex")} style={{ ...findButtonStyle, color: findRegex ? "var(--accent)" : undefined }}>.*</button>
          <button type="button" onClick={() => setFindOpen(false)} aria-label={t("ctx.terminal.findClose")} title={t("ctx.terminal.findClose")} style={findButtonStyle}>✕</button>
        </div>
      )}
      <div
        className="terminal-xterm"
        data-ctx-surface="terminal"
        // Deliberately intercepts touch long presses too (unlike the message/file-chip
        // surfaces): xterm.js has no usable mobile text selection, so this menu is the
        // only practical copy path on a phone.
        onContextMenuCapture={(event) => {
          event.preventDefault();
          event.stopPropagation();
          terminalMenuTarget.current = event.currentTarget;
          terminalMenuTrigger.onContextMenu(event);
        }}
      >
        <div ref={containerRef} className="terminal-xterm-host" />
        {terminalMenu.element}
      </div>
      {showExtraKeys && <TerminalExtraKeys modifiers={modifiers} onKey={sendExtraKey} onToggleModifier={toggleModifier} onPaste={canReadClipboard() ? pasteFromClipboard : undefined} />}
    </section>
  );
}
