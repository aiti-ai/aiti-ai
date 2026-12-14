/**
 * _shared/context-menu.ts — the extension side of the host context menu (zero React; inlined
 * into each extension's bundle at build time).
 *
 * Three entry points:
 *   - attachContextMenu(el, resolve, getService): a right-click listener on one element; resolve
 *     returns the items to show (or null to let the browser's own menu through). With the host
 *     service present the menu is the host's (components/ContextMenu.tsx); without it a small
 *     bare-DOM menu is drawn here, positioned with popup-anchor.
 *   - openHostContextMenu(event, items, opts, getService): open the host menu directly.
 *   - collectMenuItems(enrichment, surface, selector?): inside the host's enrichment event
 *     ("pi-web:contextmenu"), whether this event is for the given surface/subject.
 *
 * The host service is `pi-web.contextmenu` (ctx.getExtService on the extension side).
 */
import { clampToViewport, fixedOrigin, zoomFactorOf } from "./popup-anchor.ts";

/** The enrichment event the host dispatches on `document` before its own menu opens. */
export const CONTEXT_MENU_EVENT = "pi-web:contextmenu";

export type ExtMenuItem =
  | {
    type?: "item";
    id: string;
    label: string;
    danger?: boolean;
    disabled?: boolean;
    disabledReason?: string;
    shortcut?: string;
    onSelect: () => void;
  }
  | { type: "separator"; id: string }
  | { type: "header"; id: string; label: string };

export interface HostContextMenuOpenRequest {
  x: number;
  y: number;
  items: ExtMenuItem[];
  ariaLabel: string;
}

export interface HostContextMenuAtElementRequest {
  items: ExtMenuItem[];
  ariaLabel: string;
}

/** The `pi-web.contextmenu` client service as the host registers it. */
export interface HostContextMenuService {
  open(request: HostContextMenuOpenRequest): void;
  openAtElement(element: Element, request: HostContextMenuAtElementRequest): void;
  close(): void;
}

/** What an enrichment listener receives (the host's CustomEvent detail). */
export interface ContextMenuEnrichment {
  surface: string;
  subject: HTMLElement | null;
  items: ExtMenuItem[];
  add(items: ExtMenuItem[]): void;
}

type ServiceGetter = () => HostContextMenuService | null | undefined;

/**
 * Whether this enrichment event belongs to `surface` (and, when given, whether its subject
 * sits inside `selector`). Use it at the top of an enrichment listener:
 *
 *   document.addEventListener(CONTEXT_MENU_EVENT, (event) => {
 *     const detail = (event as CustomEvent<ContextMenuEnrichment>).detail;
 *     if (!collectMenuItems(detail, "file-chip", "[data-file-path]")) return;
 *     detail.add([{ id: "open-with", label: "Open with…", onSelect: () => ... }]);
 *   });
 */
export function collectMenuItems(enrichment: ContextMenuEnrichment, surface: string, selector?: string): boolean {
  if (enrichment.surface !== surface) return false;
  if (!selector) return true;
  return Boolean(enrichment.subject?.closest(selector));
}

/** Opens the host menu at a pointer position; false when the host has no such service. */
export function openHostContextMenu(
  event: { clientX: number; clientY: number },
  items: ExtMenuItem[],
  opts: { ariaLabel: string },
  getService?: ServiceGetter,
): boolean {
  const service = getService?.();
  if (!service || items.length === 0) return false;
  service.open({ x: event.clientX, y: event.clientY, items, ariaLabel: opts.ariaLabel });
  return true;
}

/** Opens the host menu beside an element (keyboard triggers, buttons). */
export function openHostContextMenuAtElement(
  element: Element,
  items: ExtMenuItem[],
  opts: { ariaLabel: string },
  getService?: ServiceGetter,
): boolean {
  const service = getService?.();
  if (!service || items.length === 0) return false;
  service.openAtElement(element, { items, ariaLabel: opts.ariaLabel });
  return true;
}

/**
 * Installs a right-click listener on `el`. `resolve` gets the event and returns the items to
 * show, or null to leave the event to the browser. Returns the uninstall function.
 */
export function attachContextMenu(
  el: Element,
  resolve: (event: MouseEvent) => { items: ExtMenuItem[]; ariaLabel: string } | null,
  getService?: ServiceGetter,
): () => void {
  let fallback: HTMLElement | null = null;
  const closeFallback = () => {
    fallback?.remove();
    fallback = null;
  };
  const onContextMenu = (event: MouseEvent) => {
    const resolved = resolve(event);
    if (!resolved || resolved.items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    closeFallback();
    if (!openHostContextMenu(event, resolved.items, resolved, getService)) {
      fallback = showFallbackMenu(event.clientX, event.clientY, resolved.items, resolved.ariaLabel, closeFallback);
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    if (fallback && !fallback.contains(event.target as Node)) closeFallback();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") closeFallback();
  };
  el.addEventListener("contextmenu", onContextMenu);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("scroll", closeFallback, true);
  return () => {
    closeFallback();
    el.removeEventListener("contextmenu", onContextMenu);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", closeFallback, true);
  };
}

/** The bare-DOM menu used when the host has no pi-web.contextmenu service (old host, or a
 *  standalone extension page). Returns the menu element (already mounted). */
function showFallbackMenu(
  x: number,
  y: number,
  items: ExtMenuItem[],
  ariaLabel: string,
  onClose: () => void,
): HTMLElement {
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", ariaLabel);
  menu.setAttribute("data-ext-context-menu", "1");
  menu.style.cssText = [
    "position:fixed", "z-index:9999", "min-width:180px", "max-width:320px",
    "padding:4px", "font-size:12px", "font-family:inherit",
    "background:var(--bg-panel,#fff)", "border:1px solid var(--border,#d0d0d0)", "border-radius:8px",
    "box-shadow:0 8px 24px rgba(0,0,0,.28)", "display:flex", "flex-direction:column", "gap:1px",
  ].join(";");

  for (const item of items) {
    if (item.type === "separator") {
      const separator = document.createElement("div");
      separator.setAttribute("role", "separator");
      separator.style.cssText = "height:1px;margin:4px 6px;background:var(--border,#e5e5e5);";
      menu.appendChild(separator);
      continue;
    }
    if (item.type === "header") {
      const header = document.createElement("div");
      header.textContent = item.label;
      header.style.cssText = "padding:4px 10px;font-size:11px;color:var(--text-dim,#888);";
      menu.appendChild(header);
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.textContent = item.label;
    if (item.shortcut) button.title = `${item.label} (${item.shortcut})`;
    button.disabled = Boolean(item.disabled);
    button.style.cssText = [
      "display:flex", "align-items:center", "gap:8px", "width:100%",
      "padding:6px 10px", "border:none", "border-radius:6px", "text-align:left",
      "background:transparent", "color:" + (item.danger ? "var(--danger,#d33)" : "var(--text,#222)"),
      "cursor:" + (item.disabled ? "default" : "pointer"), "opacity:" + (item.disabled ? "0.5" : "1"),
      "font:inherit",
    ].join(";");
    button.addEventListener("mouseenter", () => { if (!item.disabled) button.style.background = "var(--bg-hover,#f3f4f6)"; });
    button.addEventListener("mouseleave", () => { button.style.background = "transparent"; });
    button.addEventListener("click", () => {
      if (item.disabled) return;
      onClose();
      item.onSelect();
    });
    menu.appendChild(button);
  }

  document.body.appendChild(menu);
  // Position after mounting (the menu has a size now): the pointer is in viewport
  // coordinates; inside a transformed/zoomed ancestor fixed coordinates are local.
  const rect = menu.getBoundingClientRect();
  const origin = fixedOrigin(menu);
  const zoom = zoomFactorOf(menu);
  const place = clampToViewport((x - origin.x) / zoom, (y - origin.y) / zoom, rect.width, rect.height);
  menu.style.left = `${place.left}px`;
  menu.style.top = `${place.top}px`;
  return menu;
}
