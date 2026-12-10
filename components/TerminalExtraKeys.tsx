"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  NO_TERMINAL_MODIFIERS,
  TERMINAL_REPEATING_KEYS,
  terminalExtraKeyCells,
  type TerminalExtraKey,
  type TerminalModifier,
  type TerminalModifiers,
} from "@/lib/terminal-extra-keys";

const KEY_LABELS: Record<TerminalExtraKey | TerminalModifier, string> = {
  Escape: "ESC", "/": "/", "-": "-", Home: "HOME", ArrowUp: "↑", End: "END", PageUp: "PGUP",
  Tab: "TAB", ctrl: "CTRL", alt: "ALT", ArrowLeft: "↓", ArrowDown: "↓", ArrowRight: "↑", PageDown: "PGDN",
  Backspace: "BKSP", Delete: "DEL", Space: "SPACE", Insert: "INS", Enter: "ENTER",
};

const KEY_NAMES: Partial<Record<TerminalExtraKey, string>> = {
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", PageUp: "Page Up", PageDown: "Page Down",
  Backspace: "Backspace", Delete: "Delete", Insert: "Insert", Space: "Space", Enter: "Enter",
};

const REPEAT_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 50;

function isPortrait(): boolean {
  const type = window.screen.orientation?.type;
  if (type) return type.startsWith("portrait");
  const angle = (window as { orientation?: number }).orientation;
  if (typeof angle === "number") return angle % 180 === 0;
  return window.innerHeight >= window.innerWidth;
}

function subscribeTouchPortrait(callback: () => void): () => void {
  const coarse = window.matchMedia("(pointer: coarse)");
  coarse.addEventListener("change", callback);
  window.screen.orientation?.addEventListener("change", callback);
  window.addEventListener("orientationchange", callback);
  window.addEventListener("resize", callback);
  return () => {
    coarse.removeEventListener("change", callback);
    window.screen.orientation?.removeEventListener("change", callback);
    window.removeEventListener("orientationchange", callback);
    window.removeEventListener("resize", callback);
  };
}

const getTouchPortrait = () => window.matchMedia("(pointer: coarse)").matches && isPortrait();

export function useTerminalExtraKeysVisible(): boolean {
  return useSyncExternalStore(subscribeTouchPortrait, getTouchPortrait, () => false);
}

/**
 * CTRL and ALT are one-shot: the next extra key or typed character takes them
 * (`consumeModifiers()`) and clears them. The ref lets input handlers registered
 * once read the current state.
 */
export function useTerminalModifiers() {
  const [modifiers, setModifiers] = useState<TerminalModifiers>(NO_TERMINAL_MODIFIERS);
  const modifiersRef = useRef(modifiers);
  const consumeModifiers = useCallback(() => {
    const current = modifiersRef.current;
    if (current.ctrl || current.alt) {
      modifiersRef.current = NO_TERMINAL_MODIFIERS;
      setModifiers(NO_TERMINAL_MODIFIERS);
    }
    return current;
  }, []);
  const toggleModifier = useCallback((modifier: TerminalModifier) => {
    const next = { ...modifiersRef.current, [modifier]: !modifiersRef.current[modifier] };
    modifiersRef.current = next;
    setModifiers(next);
  }, []);
  return { modifiers, consumeModifiers, toggleModifier };
}

interface Props {
  modifiers: TerminalModifiers;
  onKey: (key: TerminalExtraKey) => void;
  onToggleModifier: (modifier: TerminalModifier) => void;
  /** Adds a Paste key, two rows tall at the end. Called from a click: reading the clipboard needs one. */
  onPaste?: () => void;
}

export function TerminalExtraKeys({ modifiers, onKey, onToggleModifier, onPaste }: Props) {
  const { t } = useI18n();
  const repeatTimer = useRef<number | null>(null);

  const stopRepeat = () => {
    if (repeatTimer.current !== null) window.clearTimeout(repeatTimer.current);
    repeatTimer.current = null;
  };
  useEffect(() => stopRepeat, []);

  const press = (event: PointerEvent<HTMLButtonElement>, key: TerminalExtraKey | TerminalModifier) => {
    event.preventDefault();
    if (event.button !== 0) return;
    stopRepeat();
    if (key === "ctrl" || key === "alt") {
      onToggleModifier(key);
      return;
    }
    onKey(key);
    if (!TERMINAL_REPEATING_KEYS.has(key)) return;
    const repeat = () => {
      onKey(key);
      repeatTimer.current = window.setTimeout(repeat, REPEAT_INTERVAL_MS);
    };
    repeatTimer.current = window.setTimeout(repeat, REPEAT_DELAY_MS);
  };

  return (
    <div className={onPaste ? "terminal-extra-keys has-paste" : "terminal-extra-keys"} role="toolbar" aria-label={t("terminal.extraKeys")}>
      {terminalExtraKeyCells(Boolean(onPaste)).map((cell) =>
        cell === "paste" ? (
          <button
            key="paste"
            type="button"
            tabIndex={-1}
            className="terminal-extra-keys-paste"
            aria-label={t("terminal.paste")}
            // Keeps the focus, and with it the keyboard, in the terminal, as the other keys do.
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onContextMenu={(event) => event.preventDefault()}
            onClick={() => onPaste?.()}
          >
            PASTE
          </button>
        ) : (
          <button
            key={cell}
            type="button"
            tabIndex={-1}
            className={[
              (cell === "ctrl" || cell === "alt") && modifiers[cell] ? "is-active" : "",
              // The last row's Enter takes the rest of its row: the bottom-right corner is
              // the one a thumb reaches without looking.
              cell === "Enter" ? "is-enter" : "",
            ].filter(Boolean).join(" ") || undefined}
            aria-pressed={cell === "ctrl" || cell === "alt" ? modifiers[cell] : undefined}
            aria-label={cell === "ctrl" || cell === "alt" ? undefined : KEY_NAMES[cell]}
            onPointerDown={(event) => press(event, cell)}
            onPointerUp={stopRepeat}
            onPointerCancel={stopRepeat}
            onPointerLeave={stopRepeat}
            onMouseDown={(event) => event.preventDefault()}
            onContextMenu={(event) => event.preventDefault()}
          >
            {cell === "ArrowLeft" || cell === "ArrowRight" ? <span className="is-rotated">{KEY_LABELS[cell]}</span> : KEY_LABELS[cell]}
          </button>
        ),
      )}
    </div>
  );
}
