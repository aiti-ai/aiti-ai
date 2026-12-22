"use client";

import { createElement, useCallback, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/hooks/useI18n";
import {
  contextMenuAnchor,
  createLongPress,
  dispatchContextMenuEnrich,
  hasTextSelection,
  isTextEntryTarget,
  swallowNextClick,
  type ContextMenuDetail,
  type ContextMenuOpenOptions,
  type ContextMenuPoint,
} from "@/lib/context-menu";
import { SidebarMenu, type SidebarMenuAnchor, type SidebarMenuItem } from "./SidebarMenu.tsx";

/** Opens a menu at a pointer position (or, for a keyboard event, on an element). */
export type ContextMenuOpenFn = (point: ContextMenuPoint, items: SidebarMenuItem[], opts: ContextMenuOpenOptions) => void;

interface OpenMenuState {
  anchor: SidebarMenuAnchor;
  items: SidebarMenuItem[];
  ariaLabel: string;
  returnFocusTo: HTMLElement | null;
}

/**
 * The menu renderer: the sidebar menu at a point anchor, or its bottom sheet on
 * a phone. Nothing of its own beyond the platform reads (sheet, cancel label):
 * placement, keys, focus return and outside-close all come from SidebarMenu.
 */
export function ContextMenu({ open, anchor, items, ariaLabel, returnFocusTo, onClose }: {
  open: boolean;
  anchor: SidebarMenuAnchor | null;
  items: SidebarMenuItem[];
  ariaLabel: string;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
}) {
  const sheet = useIsMobile();
  const { t } = useI18n();
  return (
    <SidebarMenu
      open={open}
      anchor={anchor}
      sheet={sheet}
      ariaLabel={ariaLabel}
      items={items}
      cancelLabel={t("i18n.cancel")}
      returnFocusTo={returnFocusTo}
      onClose={onClose}
    />
  );
}

/**
 * One menu per hook instance. `open` first gives extensions their say (the
 * enrichment event): a listener that takes the surface over suppresses the
 * host menu, one that only appends items gets them rendered after the host's.
 */
export function useContextMenu(): {
  open: ContextMenuOpenFn;
  openAt(anchor: SidebarMenuAnchor, items: SidebarMenuItem[], opts: ContextMenuOpenOptions): void;
  close(): void;
  isOpen: boolean;
  element: ReactNode;
} {
  const [state, setState] = useState<OpenMenuState | null>(null);

  const enrich = useCallback((items: SidebarMenuItem[], opts: ContextMenuOpenOptions): SidebarMenuItem[] | null => {
    const merged = [...items];
    const detail: ContextMenuDetail = {
      surface: opts.surface ?? "",
      items: merged,
      subject: opts.subject ?? (opts.element instanceof HTMLElement ? opts.element : null),
      add: (added) => { merged.push(...added); },
    };
    if (dispatchContextMenuEnrich(detail)) return null;
    return merged.length > 0 ? merged : null;
  }, []);

  const open = useCallback<ContextMenuOpenFn>((point, items, opts) => {
    const merged = enrich(items, opts);
    if (!merged) return;
    setState({
      anchor: contextMenuAnchor(point, opts.element),
      items: merged,
      ariaLabel: opts.ariaLabel,
      returnFocusTo: opts.returnFocusTo ?? (opts.element instanceof HTMLElement ? opts.element : null),
    });
  }, [enrich]);

  const openAt = useCallback((anchor: SidebarMenuAnchor, items: SidebarMenuItem[], opts: ContextMenuOpenOptions) => {
    const merged = enrich(items, opts);
    if (!merged) return;
    setState({
      anchor,
      items: merged,
      ariaLabel: opts.ariaLabel,
      returnFocusTo: opts.returnFocusTo ?? (opts.element instanceof HTMLElement ? opts.element : null),
    });
  }, [enrich]);

  const close = useCallback(() => setState(null), []);

  const element = state
    ? createElement(ContextMenu, {
      open: true,
      anchor: state.anchor,
      items: state.items,
      ariaLabel: state.ariaLabel,
      returnFocusTo: state.returnFocusTo,
      onClose: close,
    })
    : null;

  return { open, openAt, close, isOpen: state !== null, element };
}

export interface ContextMenuTriggerTarget {
  items: SidebarMenuItem[];
  opts: ContextMenuOpenOptions;
}

export interface ContextMenuTriggerOptions {
  /**
   * Whether a touch/pen long press opens the menu (default true). Off leaves
   * that gesture to the browser (a phone's native text selection); mouse
   * right-click and the keyboard still open the menu.
   */
  touchLongPress?: boolean;
}

/**
 * Whether a contextmenu event came from a touch long press rather than a mouse
 * right-click or the keyboard — used where touch contextmenus are being left to
 * the browser, so the safe bias is "treat unknown shapes as touch". Event forensics
 * are unreliable on vendor shells: HuaweiBrowser synthesizes the long-press
 * contextmenu without coordinates (it reads 0,0 like the keyboard) and without a
 * usable sourceCapabilities, so the decision leans on the presses on record:
 * only a fresh mouse right-click, or a 0,0 signature with no touch press in the
 * last seconds (the keyboard's Shift+F10), may open the menu. A real touch press
 * always precedes a long-press contextmenu within seconds — that shadow is what
 * keeps the vendor's synthetic event classified as touch.
 */
export function isTouchContextMenu(event: MouseEvent, lastTouchPressAt: number | null, lastRightClickAt: number | null): boolean {
  const source = (event as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities;
  // Only a positive firesTouchEvents is trusted; vendor shells have been seen
  // dispatching the long-press contextmenu with the flag false or absent.
  if (source && source.firesTouchEvents === true) return true;
  if (lastRightClickAt !== null && Date.now() - lastRightClickAt < 5000) return false;
  if (event.clientX === 0 && event.clientY === 0 && (lastTouchPressAt === null || Date.now() - lastTouchPressAt >= 5000)) return false;
  return true;
}

/**
 * The trigger props for an element: mouse right-click, the keyboard's
 * Shift+F10 / context-menu key (a contextmenu event at 0,0) and a 500 ms touch
 * long press all open the same menu. `build` runs at trigger time, so it reads
 * the render's current state; null leaves the browser's own menu alone.
 */
export function useContextMenuTrigger(open: ContextMenuOpenFn, build: () => ContextMenuTriggerTarget | null, options: ContextMenuTriggerOptions = {}): {
  onContextMenu(event: ReactMouseEvent<HTMLElement>): void;
  onPointerDown(event: ReactPointerEvent<HTMLElement>): void;
  onPointerMove(event: ReactPointerEvent<HTMLElement>): void;
  onPointerUp(event: ReactPointerEvent<HTMLElement>): void;
  onPointerCancel(event: ReactPointerEvent<HTMLElement>): void;
} {
  const buildRef = useRef(build);
  buildRef.current = build;
  const openRef = useRef(open);
  openRef.current = open;
  const touchLongPressRef = useRef(options.touchLongPress ?? true);
  touchLongPressRef.current = options.touchLongPress ?? true;
  // Presses on record for the contextmenu gate below: when a touch long press is
  // left to the browser, only a fresh mouse right-click or a keyboard-shaped 0,0
  // contextmenu with no touch in play may still open the menu (details on
  // isTouchContextMenu). Timestamps, never booleans, so records go stale on their own.
  const lastTouchPressAt = useRef<number | null>(null);
  const lastRightClickAt = useRef<number | null>(null);
  const pressRef = useRef<{ x: number; y: number; element: HTMLElement; removeScroll: () => void } | null>(null);

  const press = useRef(createLongPress({
    onTrigger: () => {
      const current = pressRef.current;
      if (!current) return;
      pressRef.current = null;
      current.removeScroll();
      // The finger's release would otherwise click the row too.
      swallowNextClick(current.element.ownerDocument, current.element);
      const target = buildRef.current();
      if (!target) return;
      openRef.current({ clientX: current.x, clientY: current.y }, target.items, { ...target.opts, element: current.element });
    },
  }));

  const cancelPress = useCallback(() => {
    press.current.cancel();
    pressRef.current?.removeScroll();
    pressRef.current = null;
  }, []);

  // pointerup ends the press for good; the gate below works on press timestamps,
  // which go stale on their own, so nothing is cleared here.
  const onPointerUp = useCallback(() => {
    cancelPress();
  }, [cancelPress]);

  const onContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (!touchLongPressRef.current && isTouchContextMenu(event.nativeEvent, lastTouchPressAt.current, lastRightClickAt.current)) return;
    const target = buildRef.current();
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    openRef.current({ clientX: event.clientX, clientY: event.clientY }, target.items, { ...target.opts, element: event.currentTarget });
  }, []);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "mouse" || event.pointerType === "pen") {
      // macOS ctrl+click fires contextmenu with button 0 — count it as a right-click.
      if (event.button === 2 || (event.button === 0 && event.ctrlKey)) lastRightClickAt.current = Date.now();
    } else {
      // A touch/pen-tip press: any long-press contextmenu synthesized after it —
      // coordinates or not, capabilities or not — must read as touch.
      lastTouchPressAt.current = Date.now();
      lastRightClickAt.current = null;
    }
    if (event.pointerType === "mouse" || event.button !== 0) return;
    if (!touchLongPressRef.current) return;
    if (isTextEntryTarget(event.target as HTMLElement) || hasTextSelection()) return;
    const element = event.currentTarget;
    const doc = element.ownerDocument;
    const onScroll = () => {
      press.current.cancel();
      pressRef.current?.removeScroll();
      pressRef.current = null;
    };
    doc.addEventListener("scroll", onScroll, true);
    pressRef.current = { x: event.clientX, y: event.clientY, element, removeScroll: () => doc.removeEventListener("scroll", onScroll, true) };
    press.current.start(event.clientX, event.clientY);
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    press.current.move(event.clientX, event.clientY);
  }, []);

  return useMemo(() => ({
    onContextMenu,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: cancelPress,
  }), [onContextMenu, onPointerDown, onPointerMove, onPointerUp, cancelPress]);
}
