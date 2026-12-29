/**
 * Keyboard focus navigation shared by every modal dialog on the page.
 *
 * One document-wide keydown listener (bubble phase, so controls and widgets
 * get the first chance to handle a key) finds the topmost visible modal dialog
 * and moves focus inside it with the standard navigation keys:
 *   Tab / Shift+Tab, Arrow keys, Home / End.
 *
 * Modal detection relies on standard dialog markers (native dialog[open],
 * role=dialog/alertdialog, aria-modal, data-ui-dialog-overlay,
 * data-ext-float-keepmask, data-modal-dialog) plus a fallback for unmarked
 * fixed full-screen dim backdrops. Non-modal floating panels, menus and
 * editable/composite widgets keep their native arrow-key behaviour.
 */

const MODAL_SELECTOR = [
  "dialog[open]",
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  "[data-ui-dialog-overlay]",
  '[data-ext-float-keepmask="1"]',
  '[data-modal-dialog="1"]',
].join(",");

/** Inline fixed-position elements that can be custom unmarked modal backdrops. */
const INLINE_FIXED_SELECTOR = '[style*="position: fixed"], [style*="position:fixed"]';

/** Explicit dialog surfaces (preferred focus target over a surrounding mask wrapper). */
const FOCUS_PANEL_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"]',
  '[data-modal-dialog="1"]',
  '[aria-modal="true"]',
  '[data-ext-float-keepmask="1"]',
].join(",");

/** Explicit marker for a dialog's Escape/Cancel control (also used by shared ui-dialogs). */
const ESC_CLOSE_SELECTOR = "[data-modal-esc-close], [data-modal-close]";

/** Registered Escape handlers keyed by dialog container (host dialogs register their own close logic). */
interface EscapeRegistration {
  el: Element;
  handler: () => void;
}
const escapeRegistrations: EscapeRegistration[] = [];

/**
 * Lets the global modal Escape dispatcher close a stacked dialog using the dialog's
 * own Escape semantics (busy guards, prompt/choice results, etc.). Returns unregister.
 */
export function registerModalEscapeHandler(dialog: Element, handler: () => void): () => void {
  if (!dialog || typeof handler !== "function") return () => {};
  const entry: EscapeRegistration = { el: dialog, handler };
  escapeRegistrations.push(entry);
  return () => {
    const i = escapeRegistrations.indexOf(entry);
    if (i >= 0) escapeRegistrations.splice(i, 1);
  };
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "iframe",
  "object",
  "embed",
  "audio[controls]",
  "video[controls]",
  '[contenteditable]:not([contenteditable="false"])',
  "[tabindex]",
].join(",");

const NATIVE_ARROW_CONSUMER_SELECTOR = [
  "textarea",
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="tree"]',
  '[role="treegrid"]',
  '[role="tablist"]',
  '[role="grid"]',
  '[role="combobox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[data-modal-arrow-nav="off"]',
].join(",");

/** `<input>` types that keep arrow/Home/End keys (caret movement, value stepping, radio groups). */
const NATIVE_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "email",
  "url",
  "tel",
  "password",
  "number",
  "date",
  "time",
  "datetime-local",
  "month",
  "week",
  "range",
  "radio",
  "color",
]);

const NAV_KEYS = new Set([
  "Tab",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
]);

/** Alpha channel of a computed/inline CSS color (`rgb`, `rgba`, `#rgb`, `#rgba`, `#rrggbbaa`). */
function colorAlpha(color: string | undefined | null): number {
  if (!color) return 0;
  const c = String(color).trim().toLowerCase();
  if (!c || c === "transparent") return 0;
  const fn = /rgba?\(([^)]+)\)/.exec(c);
  if (fn) {
    const parts = fn[1].split(/[,/\s]+/).filter(Boolean);
    if (parts.length >= 4) {
      const raw = parts[3];
      const a = raw.endsWith("%") ? parseFloat(raw) / 100 : parseFloat(raw);
      return Number.isFinite(a) ? a : 0;
    }
    return 1;
  }
  const hex4 = /^#([0-9a-f]{4})$/.exec(c);
  if (hex4) return parseInt(hex4[1].slice(3, 5).repeat(2), 16) / 255;
  const hex8 = /^#([0-9a-f]{8})$/.exec(c);
  if (hex8) return parseInt(hex8[1].slice(6, 8), 16) / 255;
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(c) ? 1 : 0;
}

function viewWindow(el: Element): Window | null {
  return el.ownerDocument?.defaultView ?? null;
}

function isVisible(el: Element, win: Window): boolean {
  if (!el.isConnected) return false;
  if ((el as HTMLElement).hidden) return false;
  if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  const style = win.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
  return true;
}

function effectiveZIndex(el: Element, win: Window): number {
  let max = 0;
  for (let node: Element | null = el; node; node = node.parentElement) {
    const raw = win.getComputedStyle(node).zIndex;
    const z = Number.parseInt(raw || "", 10);
    if (Number.isFinite(z)) max = Math.max(max, z);
  }
  return max;
}

function isAfterInDocument(a: Element, b: Element): boolean {
  if (a === b) return false;
  const pos = b.compareDocumentPosition(a);
  return Boolean(pos & 4); // DOCUMENT_POSITION_FOLLOWING
}

/** Prefer the deeper element when one candidate wraps the other (panel inside its own mask). */
function isMoreSpecific(candidate: Element, current: Element): boolean {
  if (candidate === current) return false;
  if (candidate.contains(current)) return false;
  if (current.contains(candidate)) return true;
  return isAfterInDocument(candidate, current);
}

/** Full-screen fixed element with a dimmed background — the fallback shape of unmarked custom modals. */
function isUnmarkedBackdrop(el: Element, win: Window): boolean {
  if (el.hasAttribute("data-ext-float") && el.getAttribute("data-ext-float-keepmask") !== "1") return false;
  const style = win.getComputedStyle(el);
  if (style.position !== "fixed") return false;
  if (style.pointerEvents === "none") return false;
  const rect = el.getBoundingClientRect();
  const vw = win.innerWidth || el.ownerDocument.documentElement?.clientWidth || 0;
  const vh = win.innerHeight || el.ownerDocument.documentElement?.clientHeight || 0;
  if (!vw || !vh) return false;
  if (rect.width < vw * 0.8 || rect.height < vh * 0.8) return false;
  let alpha = colorAlpha(style.backgroundColor);
  if (!alpha) {
    const inline = (el as HTMLElement).style;
    alpha = colorAlpha(inline.backgroundColor) || colorAlpha(inline.background);
  }
  // A dimmed backdrop is translucent; opaque full-page layers (boot gates, host
  // page layers) are not modal masks and must not trap focus.
  if (!(alpha > 0 && alpha < 1)) return false;
  return true;
}

function isModalPseudo(el: Element): boolean {
  try {
    return typeof el.matches === "function" && el.matches(":modal");
  } catch {
    return false;
  }
}

/** Every focusable control inside `container`, in DOM order. */
export function collectFocusables(container: Element, win?: Window | null): HTMLElement[] {
  const view = win ?? viewWindow(container);
  if (!view) return [];
  const raw = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)) as HTMLElement[];
  const eligible: HTMLElement[] = [];
  for (const el of raw) {
    if (!isVisible(el, view)) continue;
    if ((el as HTMLButtonElement).disabled) continue;
    try {
      if (el.matches(":disabled")) continue;
    } catch {
      /* ignore selector support differences */
    }
    const tabindex = el.getAttribute("tabindex");
    if (tabindex !== null) {
      const parsed = Number.parseInt(tabindex, 10);
      if (Number.isFinite(parsed) && parsed < 0) continue;
    }
    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "hidden") continue;
    }
    eligible.push(el);
  }
  // Native radio groups expose a single tab stop: the checked radio, else the first.
  const radioChoice = new Map<string, HTMLElement>();
  for (const el of eligible) {
    if (el.tagName !== "INPUT" || (el.getAttribute("type") || "").toLowerCase() !== "radio") continue;
    const name = el.getAttribute("name");
    if (!name) continue;
    const current = radioChoice.get(name);
    if (!current || (el as HTMLInputElement).checked) radioChoice.set(name, el);
  }
  const out: HTMLElement[] = [];
  for (const el of eligible) {
    if (el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "radio") {
      const name = el.getAttribute("name");
      if (name && radioChoice.get(name) !== el) continue;
    }
    out.push(el);
  }
  return out;
}

/** True when the focused element owns arrow / Home / End keys natively (text caret, select, slider, composite widget). */
function ownsNavKeys(el: Element | null, dialog: Element, win: Window): boolean {
  if (!el || el === dialog) return false;
  const tag = el.tagName;
  if (tag === "INPUT") {
    const type = (el.getAttribute("type") || "").toLowerCase();
    return NATIVE_INPUT_TYPES.has(type);
  }
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  const editable = (el as HTMLElement).isContentEditable ?? false;
  if (editable) return true;
  const composite = el.closest(NATIVE_ARROW_CONSUMER_SELECTOR);
  return Boolean(composite && (dialog === composite || dialog.contains(composite)));
}

interface ModalCandidate {
  el: HTMLElement;
  explicit: boolean;
}

/** Visible modal candidates (explicit markers + dim fixed backdrops) in document order. */
function visibleModalCandidates(doc: Document, win: Window): ModalCandidate[] {
  const seen = new Set<Element>();
  const out: ModalCandidate[] = [];
  const add = (el: Element, explicit: boolean) => {
    if (seen.has(el) || !isVisible(el, win)) return;
    seen.add(el);
    out.push({ el: el as HTMLElement, explicit });
  };
  for (const el of Array.from(doc.querySelectorAll(MODAL_SELECTOR))) {
    if (el.matches(MODAL_SELECTOR)) add(el, true);
  }
  for (const el of Array.from(doc.querySelectorAll(INLINE_FIXED_SELECTOR))) {
    if (el.matches(MODAL_SELECTOR)) continue;
    if (!isVisible(el, win)) continue;
    if (!isUnmarkedBackdrop(el, win)) continue;
    if (collectFocusables(el, win).length === 0) continue;
    add(el, false);
  }
  return out;
}

function compareModalOrder(a: HTMLElement, b: HTMLElement, doc: Document, win: Window): number {
  const modalA = isModalPseudo(a);
  const modalB = isModalPseudo(b);
  if (modalA !== modalB) return modalA ? 1 : -1;
  if (modalA && modalB) {
    if (isAfterInDocument(a, b)) return 1;
    if (isAfterInDocument(b, a)) return -1;
    return 0;
  }
  const zA = effectiveZIndex(a, win);
  const zB = effectiveZIndex(b, win);
  if (zA !== zB) return zA - zB;
  const active = doc.activeElement;
  const aHas = Boolean(active && a.contains(active));
  const bHas = Boolean(active && b.contains(active));
  if (aHas !== bHas) return aHas ? 1 : -1;
  if (a.contains(b)) return 1;
  if (b.contains(a)) return -1;
  if (isAfterInDocument(a, b)) return 1;
  if (isAfterInDocument(b, a)) return -1;
  return 0;
}

/**
 * Visible modal dialog surfaces ordered bottom → top. A mask wrapper and its inner
 * explicit dialog panel count as one surface (only the innermost candidate is kept),
 * so two stacked dialogs produce a stack of length two.
 */
export function visibleModalStack(doc: Document): HTMLElement[] {
  const win = doc.defaultView;
  if (!win) return [];
  const candidates = visibleModalCandidates(doc, win);
  const innermost = candidates.filter((c) => !candidates.some((o) => o !== c && c.el.contains(o.el)));
  return innermost.map((c) => c.el).sort((a, b) => compareModalOrder(a, b, doc, win));
}

/** Topmost visible modal dialog on the page, or null. */
export function findTopModal(doc: Document): HTMLElement | null {
  const stack = visibleModalStack(doc);
  return stack.length ? stack[stack.length - 1] : null;
}

function escapeHandlerFor(top: HTMLElement): (() => void) | null {
  for (const entry of escapeRegistrations) {
    if (entry.el === top && entry.el.isConnected) return entry.handler;
  }
  let outer: (() => void) | null = null;
  for (const entry of escapeRegistrations) {
    if (!entry.el.isConnected) continue;
    if (top.contains(entry.el)) return entry.handler;
    if (entry.el.contains(top)) outer = entry.handler;
  }
  return outer;
}

function isUsableControl(el: Element, win: Window): boolean {
  if (!isVisible(el, win)) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  try {
    if (el.matches(":disabled")) return false;
  } catch {
    /* ignore selector support differences */
  }
  return el.getAttribute("aria-disabled") !== "true";
}

function controlLabel(el: Element): string {
  return String(el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim();
}

function findEscapeCloseControl(dialog: HTMLElement, win: Window): HTMLElement | null {
  for (const el of Array.from(dialog.querySelectorAll(ESC_CLOSE_SELECTOR))) {
    if (isUsableControl(el, win)) return el as HTMLElement;
  }
  const exact = /^(?:✕|×|✖|x|close|关闭|cancel|取消|dismiss|back|返回)$/i;
  const loose = /(?:close|关闭|cancel|取消)/i;
  let looseMatch: HTMLElement | null = null;
  const controls = Array.from(dialog.querySelectorAll('button, [role="button"], a[href], [tabindex]')) as HTMLElement[];
  for (const el of controls) {
    if (!isUsableControl(el, win)) continue;
    const label = controlLabel(el);
    if (!label) continue;
    if (exact.test(label)) return el;
    if (!looseMatch && loose.test(label)) looseMatch = el;
  }
  return looseMatch;
}

/** True when focus is in a transient popover/menu that should consume navigation keys first. */
function transientOverlayActive(active: Element | null): boolean {
  if (!active) return false;
  try {
    if (active.closest('[role="menu"], [role="listbox"], [role="tree"], [role="treegrid"], [role="combobox"][aria-expanded="true"]')) return true;
    if (active.closest('[aria-haspopup][aria-expanded="true"]')) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/**
 * Escape handling for stacked modal dialogs: when two or more modal dialogs are open,
 * only the topmost dialog may close. The original event is consumed at window capture
 * and the top dialog closes through its registered Escape handler or its Escape close
 * control. Single-dialog Escape behaviour is left untouched (menus, IME handling and
 * dialog-specific guards keep working as before).
 */
function hasVisibleFloatOverlayBelow(doc: Document, win: Window, top: HTMLElement): boolean {
  for (const el of Array.from(doc.querySelectorAll('[data-ext-float], [role="dialog"]'))) {
    if (el === top || top.contains(el)) continue;
    if (el.matches(MODAL_SELECTOR)) continue; // modal layers are counted by visibleModalStack
    if (isVisible(el, win)) return true;
  }
  return false;
}

export function handleModalEscape(event: KeyboardEvent, doc: Document): boolean {
  if (!event || event.key !== "Escape") return false;
  if (event.defaultPrevented) return false;
  const win = doc.defaultView;
  if (!win) return false;
  const stack = visibleModalStack(doc);
  if (stack.length === 0) return false;
  const top = stack[stack.length - 1];
  // Intercept only when another layer could also react to Escape: another modal
  // dialog or a non-modal floating panel/dialog underneath. A lone modal dialog
  // keeps its own Escape handling (zero regression risk for existing dialogs).
  if (stack.length < 2 && !hasVisibleFloatOverlayBelow(doc, win, top)) return false;
  const active = doc.activeElement;
  if (transientOverlayActive(active)) return false;
  const handler = escapeHandlerFor(top);
  const closeBtn = handler ? null : findEscapeCloseControl(top, win);
  if (!handler && !closeBtn) return false;
  event.preventDefault();
  event.stopPropagation();
  try {
    if (typeof (event as unknown as { stopImmediatePropagation?: () => void }).stopImmediatePropagation === "function") {
      (event as unknown as { stopImmediatePropagation: () => void }).stopImmediatePropagation();
    }
  } catch {
    /* stub events */
  }
  if (event.isComposing || event.keyCode === 229) return true;
  if (handler) {
    try { handler(); } catch { /* dialog close handler error must not break Escape */ }
  } else if (closeBtn) {
    try { closeBtn.click(); } catch { /* ignore */ }
  }
  return true;
}

function modalFocusTarget(top: HTMLElement): HTMLElement {
  if (top.matches(FOCUS_PANEL_SELECTOR)) return top;
  const inner = top.querySelector(FOCUS_PANEL_SELECTOR);
  return (inner as HTMLElement | null) ?? top;
}

/**
 * Initial focus for dialogs that do not focus anything themselves: focus the dialog
 * container (not a primary button), matching the modal initial-focus convention.
 * Dialogs that already moved focus inside keep it (autoFocus / own effects).
 */
function ensureModalContainerFocus(doc: Document): void {
  const top = findTopModal(doc);
  if (!top) return;
  const active = doc.activeElement;
  if (active && (active === top || top.contains(active))) return;
  const target = modalFocusTarget(top);
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  try {
    target.focus({ preventScroll: true });
  } catch {
    try { target.focus(); } catch { /* ignore */ }
  }
}

function elementContainsModalCandidate(node: Element, win: Window): boolean {
  try {
    if (node.matches(MODAL_SELECTOR)) return true;
  } catch { /* ignore */ }
  try {
    if (node.matches(INLINE_FIXED_SELECTOR) && isUnmarkedBackdrop(node, win)) return true;
  } catch { /* ignore */ }
  try {
    if (node.querySelector(MODAL_SELECTOR)) return true;
    for (const el of Array.from(node.querySelectorAll(INLINE_FIXED_SELECTOR))) {
      if (isUnmarkedBackdrop(el, win)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

function floatArrowNavPanelFor(active: Element | null): HTMLElement | null {
  if (!active) return null;
  let panel: Element | null = null;
  try {
    panel = active.closest("[data-float-arrow-nav]");
  } catch {
    return null;
  }
  if (!panel) return null;
  const attr = panel.getAttribute("data-float-arrow-nav");
  if (!(attr === "" || attr === "1" || attr === "true" || attr === "yes")) return null;
  const win = viewWindow(panel);
  if (!win || !isVisible(panel, win)) return null;
  return panel as HTMLElement;
}

/**
 * Opt-in arrow/Home/End focus cycling inside a non-modal floating panel marked
 * `data-float-arrow-nav="1"`: no Tab trap (Tab leaves normally), native arrow
 * consumers keep their keys, and menus/lists still own their arrows.
 */
function handleFloatArrowNavKey(event: KeyboardEvent, doc: Document): boolean {
  if (event.key === "Tab" || event.shiftKey) return false;
  const win = doc.defaultView;
  if (!win) return false;
  const active = doc.activeElement as HTMLElement | null;
  const panel = floatArrowNavPanelFor(active);
  if (!panel) return false;
  if (transientOverlayActive(active)) return false;
  if (ownsNavKeys(active, panel, win)) return false;
  const focusables = collectFocusables(panel, win);
  if (focusables.length === 0) return false;
  const current = active ? focusables.indexOf(active) : -1;
  let next = 0;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      next = current >= 0 ? (current + 1) % focusables.length : 0;
      break;
    case "ArrowLeft":
    case "ArrowUp":
      next = current >= 0 ? (current - 1 + focusables.length) % focusables.length : focusables.length - 1;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = focusables.length - 1;
      break;
    default:
      return false;
  }
  event.preventDefault();
  event.stopPropagation();
  focusables[next]?.focus();
  return true;
}

/**
 * Handles one keydown event for the topmost modal dialog (or an opt-in
 * non-modal `data-float-arrow-nav` panel when no modal is open).
 * Returns true when the event was consumed (preventDefault + stopPropagation).
 */
export function handleModalNavKey(event: KeyboardEvent, doc: Document): boolean {
  if (!event || event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  const key = event.key;
  if (!NAV_KEYS.has(key)) return false;
  const win = doc.defaultView;
  if (!win) return false;

  const dialog = findTopModal(doc);
  if (!dialog) return handleFloatArrowNavKey(event, doc);

  const focusables = collectFocusables(dialog, win);
  const active = doc.activeElement as HTMLElement | null;
  const current = active ? focusables.indexOf(active) : -1;

  if (key === "Tab") {
    event.preventDefault();
    event.stopPropagation();
    if (focusables.length === 0) return true;
    const next = current >= 0
      ? (current + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length
      : event.shiftKey ? focusables.length - 1 : 0;
    focusables[next]?.focus();
    return true;
  }

  if (event.shiftKey) return false;
  if (ownsNavKeys(active, dialog, win)) return false;

  event.preventDefault();
  event.stopPropagation();
  if (focusables.length === 0) return true;

  let next = 0;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      next = current >= 0 ? (current + 1) % focusables.length : 0;
      break;
    case "ArrowLeft":
    case "ArrowUp":
      next = current >= 0 ? (current - 1 + focusables.length) % focusables.length : focusables.length - 1;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = focusables.length - 1;
      break;
    default:
      return false;
  }
  focusables[next]?.focus();
  return true;
}

/** Installs the document-wide listeners + initial-focus observer; returns the cleanup. */
export function installModalKeyboardNav(doc: Document): () => void {
  if (!doc || typeof doc.addEventListener !== "function") return () => {};
  const win = doc.defaultView;
  const onKeyDown = (event: KeyboardEvent) => {
    handleModalNavKey(event, doc);
  };
  const onEscCapture = (event: KeyboardEvent) => {
    handleModalEscape(event, doc);
  };
  doc.addEventListener("keydown", onKeyDown, false);
  win?.addEventListener("keydown", onEscCapture, true);

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const scheduleFocus = () => {
    if (disposed || timer !== null) return;
    const schedule = win?.setTimeout ? win.setTimeout.bind(win) : setTimeout;
    timer = schedule(() => {
      timer = null;
      if (!disposed) ensureModalContainerFocus(doc);
    }, 0);
  };

  let observer: MutationObserver | null = null;
  try {
    const MO = win?.MutationObserver ?? (typeof MutationObserver !== "undefined" ? MutationObserver : null);
    const root = doc.body || doc.documentElement;
    if (MO && root) {
      observer = new MO((records) => {
        for (const rec of records) {
          if (rec.type === "attributes") {
            scheduleFocus();
            return;
          }
          if (rec.type !== "childList") continue;
          for (const node of Array.from(rec.addedNodes)) {
            if (node.nodeType === 1 && win && elementContainsModalCandidate(node as Element, win)) {
              scheduleFocus();
              return;
            }
          }
        }
      });
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "hidden"] });
    }
  } catch {
    /* MutationObserver unavailable (stubs) — initial focus assist is best-effort */
  }
  scheduleFocus();

  return () => {
    disposed = true;
    doc.removeEventListener("keydown", onKeyDown, false);
    win?.removeEventListener("keydown", onEscCapture, true);
    if (timer !== null) {
      const clear = win?.clearTimeout ? win.clearTimeout.bind(win) : clearTimeout;
      clear(timer);
      timer = null;
    }
    try { observer?.disconnect(); } catch { /* ignore */ }
  };
}
