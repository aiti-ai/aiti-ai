/**
 * Context-menu protocol: the anchor rules, the long-press state machine and the
 * host → extension enrichment event. Rendering lives in
 * components/ContextMenu.tsx (it wraps the sidebar menu); this module stays free
 * of React and of the DOM at import time so it can be unit tested in Node.
 *
 * Extension contract: an extension may append items (detail.add) or take the
 * surface over (event.preventDefault on the enrichment event, then its own UI).
 */
import type { SidebarMenuAnchor, SidebarMenuItem } from "@/components/SidebarMenu.tsx";

/** The enrichment event an extension listens to (dispatched on `document`). */
export const CONTEXT_MENU_EVENT = "pi-web:contextmenu";
/** How long a touch has to rest before it counts as a long press. */
export const LONG_PRESS_MS = 500;
/** A touch that moves further than this (px) is a scroll or a drag, not a press. */
export const LONG_PRESS_MOVE_TOLERANCE = 8;

/** What an enrichment listener receives. `items` is live: `add` appends to it. */
export interface ContextMenuDetail {
  /** The surface's name, from its `data-ctx-surface` ("message", "file-chip", …). */
  surface: string;
  /** The host's items, already assembled; an extension may push or splice. */
  items: SidebarMenuItem[];
  /** The element the menu was opened on (for a [data-file-node] test, say). */
  subject: HTMLElement | null;
  /** Appends items after the host's own. */
  add(items: SidebarMenuItem[]): void;
}

/** What `open` needs besides the items and the pointer position. */
export interface ContextMenuOpenOptions {
  /** The menu's accessible name (every surface names itself). */
  ariaLabel: string;
  /** The element under the pointer: the keyboard anchor and the focus return target. */
  element?: Element | null;
  /** The surface name passed to the enrichment event. */
  surface?: string;
  /** Overrides the element as the enrichment subject. */
  subject?: HTMLElement | null;
  /** Where focus goes back on close (defaults to `element`). */
  returnFocusTo?: HTMLElement | null;
}

export interface ContextMenuPoint {
  clientX: number;
  clientY: number;
}

/**
 * A pointer position, except when the event came from the keyboard
 * (Shift+F10 / the context-menu key): those report 0,0, and the menu then
 * hangs off the focused element's rect instead of the viewport corner.
 */
export function contextMenuAnchor(point: ContextMenuPoint, element?: Element | null): SidebarMenuAnchor {
  if (point.clientX === 0 && point.clientY === 0 && element) {
    const rect = element.getBoundingClientRect();
    return { kind: "rect", rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }, align: "start" };
  }
  return { kind: "point", x: point.clientX, y: point.clientY };
}

/**
 * Dispatches the enrichment event synchronously. Returns true when a listener
 * called preventDefault (it took the surface over: the host must not open its
 * own menu). Items appended through `detail.add` stay in `detail.items`.
 */
export function dispatchContextMenuEnrich(detail: ContextMenuDetail, target: EventTarget = document): boolean {
  const event = new CustomEvent<ContextMenuDetail>(CONTEXT_MENU_EVENT, { cancelable: true, detail });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Whether the target is a text field (typing UI, not a long-press surface). */
export function isTextEntryTarget(target: { tagName?: string; isContentEditable?: boolean; type?: string } | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = (target.type || "text").toLowerCase();
  return !["button", "checkbox", "radio", "range", "reset", "submit", "image", "color", "file"].includes(type);
}

/** Whether the page has a non-empty text selection (long press must not steal it). */
export function hasTextSelection(): boolean {
  if (typeof window === "undefined") return false;
  return (window.getSelection()?.toString().trim().length ?? 0) > 0;
}

/** The text of the current selection, trimmed ("" when there is none). */
export function selectedText(): string {
  if (typeof window === "undefined") return "";
  return window.getSelection()?.toString().trim() ?? "";
}

/**
 * The click that follows a long press belongs to the press, not to the row
 * underneath: swallow it once (capture phase, on the document).
 */
export function swallowNextClick(doc: Document, target: Element, timeoutMs = 1000): void {
  const view = doc.defaultView;
  if (!view) return;
  let timer = 0;
  const stop = () => {
    doc.removeEventListener("click", onClick, true);
    view.clearTimeout(timer);
  };
  function onClick(event: MouseEvent) {
    stop();
    if (!(event.target instanceof Node) || !target.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
  }
  doc.addEventListener("click", onClick, true);
  timer = view.setTimeout(stop, timeoutMs);
}

export interface LongPressOptions {
  onTrigger(): void;
  delay?: number;
  tolerance?: number;
  /** Injectable for tests (defaults: the page's timers). */
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
}

export interface LongPressController {
  /** A press began at (x, y). */
  start(x: number, y: number): void;
  /** The pointer moved: past the tolerance this is a scroll/drag and the press is cancelled. */
  move(x: number, y: number): void;
  /** The pointer lifted or was cancelled. */
  end(): void;
  /** Cancels without firing (a scroll, an unmount). */
  cancel(): void;
  readonly active: boolean;
}

/**
 * The long-press state machine: rest for `delay` ms within `tolerance` px and
 * `onTrigger` runs once. A move past the tolerance, an end or a cancel stops
 * it; every stop is idempotent.
 */
export function createLongPress(options: LongPressOptions): LongPressController {
  const delay = options.delay ?? LONG_PRESS_MS;
  const tolerance = options.tolerance ?? LONG_PRESS_MOVE_TOLERANCE;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms) as unknown as number);
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  let handle: number | null = null;
  let origin: { x: number; y: number } | null = null;

  const cancel = () => {
    if (handle !== null) clearTimer(handle);
    handle = null;
    origin = null;
  };

  return {
    start(x, y) {
      cancel();
      origin = { x, y };
      handle = setTimer(() => {
        handle = null;
        origin = null;
        options.onTrigger();
      }, delay);
    },
    move(x, y) {
      if (!origin) return;
      if (Math.abs(x - origin.x) > tolerance || Math.abs(y - origin.y) > tolerance) cancel();
    },
    end: cancel,
    cancel,
    get active() {
      return origin !== null;
    },
  };
}
