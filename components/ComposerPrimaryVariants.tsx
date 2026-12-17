"use client";

/**
 * Composer primary-action variant menu (long-press / hover).
 *
 * The host owns the gesture and menu chrome; extensions only register entries in
 * the `composerPrimaryVariants` slot with a label and either preset text or a
 * callback. A plain click on the primary send/continue button keeps its existing
 * behavior: the menu is an additional, explicit gesture.
 *
 * Plan: aiti-dev docs/aiti-input-primary-variant-menu-plan.md
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/** Normalized menu entry (built from a registered slot item's meta). */
export interface ComposerPrimaryVariant {
  id: string;
  label: string;
  hint?: string;
  /** Preset text sent through the host's extension-send path. */
  text?: string;
  /** Callback override; wins over text. */
  onSelect?: () => void;
}

/** Handlers/attributes attached to a primary action button when variants exist. */
export interface PrimaryVariantTriggerProps {
  onPointerEnter: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerLeave: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onClickCapture: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  "aria-haspopup": "menu";
  "aria-expanded": boolean;
}

const HOVER_OPEN_MS = 600;
const LONG_PRESS_MS = 500;
const CLOSE_GRACE_MS = 220;

/** Hover dwell + long press on the primary action button, rendering the variant menu. */
export function useComposerPrimaryVariantMenu({ items, onPick }: {
  items: ComposerPrimaryVariant[];
  onPick: (item: ComposerPrimaryVariant) => void;
}): { triggerProps: Partial<PrimaryVariantTriggerProps>; menu: ReactNode } {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ right: number; bottom: number } | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedByRef = useRef<"hover" | "press" | "context" | null>(null);
  const suppressClickRef = useRef(false);
  const longPressFiredRef = useRef(false);
  // Latest list for timer callbacks (the timer may fire after a re-render).
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const clearTimer = useCallback((ref: { current: ReturnType<typeof setTimeout> | null }) => {
    if (ref.current !== null) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  }, []);

  const closeMenu = useCallback(() => {
    clearTimer(hoverTimerRef);
    clearTimer(pressTimerRef);
    clearTimer(closeTimerRef);
    openedByRef.current = null;
    setOpen(false);
    setAnchor(null);
  }, [clearTimer]);

  const openMenu = useCallback((el: HTMLElement, by: "hover" | "press" | "context") => {
    if (!itemsRef.current.length) return;
    clearTimer(hoverTimerRef);
    clearTimer(closeTimerRef);
    anchorRef.current = el;
    openedByRef.current = by;
    const rect = el.getBoundingClientRect();
    setAnchor({
      right: Math.max(8, window.innerWidth - rect.right),
      bottom: Math.max(8, window.innerHeight - rect.top + 6),
    });
    setOpen(true);
  }, [clearTimer]);

  const onPointerEnter = useCallback((e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType !== "mouse") return;
    anchorRef.current = e.currentTarget;
    clearTimer(closeTimerRef);
    if (open) return;
    clearTimer(hoverTimerRef);
    const el = e.currentTarget;
    hoverTimerRef.current = setTimeout(() => openMenu(el, "hover"), HOVER_OPEN_MS);
  }, [clearTimer, open, openMenu]);

  const scheduleHoverClose = useCallback(() => {
    if (openedByRef.current !== "hover") return;
    clearTimer(closeTimerRef);
    closeTimerRef.current = setTimeout(() => {
      if (openedByRef.current === "hover") closeMenu();
    }, CLOSE_GRACE_MS);
  }, [clearTimer, closeMenu]);

  const onPointerLeave = useCallback(() => {
    clearTimer(hoverTimerRef);
    clearTimer(pressTimerRef);
    longPressFiredRef.current = false;
    scheduleHoverClose();
  }, [clearTimer, scheduleHoverClose]);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLButtonElement>) => {
    anchorRef.current = e.currentTarget;
    suppressClickRef.current = false;
    longPressFiredRef.current = false;
    clearTimer(pressTimerRef);
    const el = e.currentTarget;
    pressTimerRef.current = setTimeout(() => {
      longPressFiredRef.current = true;
      suppressClickRef.current = true;
      // The React capture fallback must not outlive a click that never arrives.
      window.setTimeout(() => { suppressClickRef.current = false; }, 1000);
      openMenu(el, "press");
    }, LONG_PRESS_MS);
  }, [clearTimer, openMenu]);

  /** After a long press, the click that follows pointerup is the send the user did not ask for.
   *  Swallow exactly that one with a native capture listener (runs before React's delegated
   *  click), and drop it if no click arrives. */
  const onPointerUp = useCallback(() => {
    clearTimer(pressTimerRef);
    if (!longPressFiredRef.current) return;
    longPressFiredRef.current = false;
    const el = anchorRef.current;
    if (!el) return;
    const swallow = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      cleanup();
    };
    const timer = window.setTimeout(() => cleanup(), 500);
    const cleanup = () => {
      window.clearTimeout(timer);
      el.removeEventListener("click", swallow, true);
    };
    el.addEventListener("click", swallow, true);
  }, [clearTimer]);

  const onClickCapture = useCallback((e: ReactMouseEvent<HTMLButtonElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const onContextMenu = useCallback((e: ReactMouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    anchorRef.current = e.currentTarget;
    openMenu(e.currentTarget, "context");
  }, [openMenu]);

  // Configuration can shrink to nothing while the menu is open.
  useEffect(() => {
    if (!items.length) closeMenu();
  }, [items.length, closeMenu]);

  useEffect(() => {
    if (!open) return;
    const onDocPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeMenu();
    };
    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", closeMenu, true);
    window.addEventListener("resize", closeMenu);
    return () => {
      document.removeEventListener("pointerdown", onDocPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", closeMenu, true);
      window.removeEventListener("resize", closeMenu);
    };
  }, [open, closeMenu]);

  // A state flip can unmount the anchor button while the menu is open.
  useEffect(() => {
    if (open && anchorRef.current && !anchorRef.current.isConnected) closeMenu();
  });

  useEffect(() => () => {
    clearTimer(hoverTimerRef);
    clearTimer(pressTimerRef);
    clearTimer(closeTimerRef);
  }, [clearTimer]);

  const triggerProps: Partial<PrimaryVariantTriggerProps> = items.length ? {
    onPointerEnter,
    onPointerLeave,
    onPointerDown,
    onPointerUp,
    onPointerCancel: onPointerUp,
    onClickCapture,
    onContextMenu,
    "aria-haspopup": "menu",
    "aria-expanded": open,
  } : {};

  const menu: ReactNode = open && anchor && items.length && typeof document !== "undefined"
    ? createPortal(
        <div
          ref={menuRef}
          role="menu"
          data-input-overlay="1"
          onPointerEnter={() => clearTimer(closeTimerRef)}
          onPointerLeave={scheduleHoverClose}
          onContextMenu={(e) => e.preventDefault()}
          style={{
            position: "fixed",
            right: anchor.right,
            bottom: anchor.bottom,
            zIndex: 200,
            minWidth: 156,
            maxWidth: 280,
            maxHeight: "min(45vh, 320px)",
            overflowY: "auto",
            padding: 4,
            background: "var(--bg)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            boxShadow: "0 -4px 16px rgba(0,0,0,0.12)",
          }}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              // Keep the composer focused: the menu is a transient pointer surface.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { closeMenu(); onPick(item); }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                gap: 2,
                width: "100%",
                padding: "6px 9px",
                background: "none",
                border: "none",
                borderRadius: 6,
                color: "var(--text)",
                textAlign: "left",
                cursor: "pointer",
                fontSize: 12.5,
                lineHeight: 1.35,
              }}
            >
              <span style={{ fontWeight: 600 }}>{item.label}</span>
              {item.hint ? <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{item.hint}</span> : null}
            </button>
          ))}
        </div>,
        document.body,
      )
    : null;

  return { triggerProps, menu };
}
