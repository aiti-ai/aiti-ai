/**
 * Arrow / Home / End keyboard navigation for vertical popup menus.
 * Handles both menu-item focus and jumping from a filter input into the list;
 * text inputs keep Home/End/Left/Right for editing.
 */
export interface MenuKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target: EventTarget | null;
  currentTarget: EventTarget & HTMLElement;
  preventDefault(): void;
  stopPropagation(): void;
}

const ITEM_SELECTOR = '[role="menuitem"]:not([disabled]), [role="option"]:not([disabled]), button:not([disabled]), a[href]';

function asElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") return null;
  const nodeType = (target as { nodeType?: number }).nodeType;
  return nodeType === 1 ? (target as Element) : null;
}

function isTextEntry(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT") {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    return !["button", "submit", "reset", "checkbox", "radio", "range", "file", "color", "image"].includes(type);
  }
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return (el as HTMLElement).isContentEditable === true;
}

export function visibleMenuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).filter((el) => {
    if (el.hidden) return false;
    if (el.closest('[hidden], [aria-hidden="true"]')) return false;
    if ((el as HTMLButtonElement).disabled) return false;
    return true;
  });
}

export function handleVerticalMenuKey(event: MenuKeyEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  const key = event.key;
  const allowed = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!allowed.includes(key)) return false;
  const menu = event.currentTarget;
  const items = visibleMenuItems(menu);
  if (items.length === 0) return false;

  const targetEl = asElement(event.target);
  const textEntry = isTextEntry(targetEl);
  if (textEntry && key !== "ArrowDown" && key !== "ArrowUp") return false;

  let next = 0;
  if (textEntry) {
    next = key === "ArrowDown" ? 0 : items.length - 1;
  } else {
    const activeEl = targetEl?.closest(ITEM_SELECTOR) as HTMLElement | null;
    const current = activeEl ? items.indexOf(activeEl) : -1;
    if (key === "Home") next = 0;
    else if (key === "End") next = items.length - 1;
    else if (key === "ArrowDown") next = current >= 0 ? (current + 1) % items.length : 0;
    else next = current >= 0 ? (current - 1 + items.length) % items.length : items.length - 1;
  }
  event.preventDefault();
  event.stopPropagation();
  const nextEl = items[next];
  nextEl.focus();
  try { nextEl.scrollIntoView({ block: "nearest" }); } catch { /* stub env */ }
  return true;
}
