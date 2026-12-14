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

/**
 * The trigger props for an element: mouse right-click, the keyboard's
 * Shift+F10 / context-menu key (a contextmenu event at 0,0) and a 500 ms touch
 * long press all open the same menu. `build` runs at trigger time, so it reads
 * the render's current state; null leaves the browser's own menu alone.
 */
export function useContextMenuTrigger(open: ContextMenuOpenFn, build: () => ContextMenuTriggerTarget | null): {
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

  const onContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const target = buildRef.current();
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    openRef.current({ clientX: event.clientX, clientY: event.clientY }, target.items, { ...target.opts, element: event.currentTarget });
  }, []);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "mouse" || event.button !== 0) return;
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
    onPointerUp: cancelPress,
    onPointerCancel: cancelPress,
  }), [onContextMenu, onPointerDown, onPointerMove, cancelPress]);
}
