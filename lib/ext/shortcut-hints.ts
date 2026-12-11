/**
 * shortcut-hints — one attribute turns any element's tooltip into a live hint.
 *
 *   <button data-aiti-shortkey="composer.openModelSelector" title="Change model">
 *   → title: "Change model (⇧⌘M)"    (and it follows a rebind, no re-render)
 *
 * Why an attribute and not an i18n placeholder: translation strings are read
 * once per render, so `t("…", { shortcut })`-style tokens cannot follow a
 * rebind — every call site would have to subscribe. A DOM binder subscribes
 * once, for the whole page, including extension-rendered elements.
 *
 * The binder owns three things: the first scan, a MutationObserver for elements
 * that appear later (or whose title React rewrote), and the registry
 * subscription that rewrites every bound title when the effective table
 * changes. It writes `title` only; `aria-keyshortcuts` stays what the component
 * sets (the W3C spelling is a different value).
 */

const ATTR = "data-aiti-shortkey";

/** What the binder remembers per element: the page's own title and our suffix. */
interface HintState {
  command: string;
  /** The suffix we appended (" (⇧⌘M)"); "" when there is no hint. */
  suffix: string;
  /** The page's own title, without our suffix. */
  base: string;
}

// Keyed by the element stand-ins the tests pass as well as real elements.
const states = new WeakMap<object, HintState>();

/** The part of an element this module needs (tests pass a stand-in). */
export interface HintElement {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelectorAll?(selector: string): ArrayLike<HintElement>;
}

/** `title` for a hint: "Change model (⇧⌘M)", or the base alone when there is none. */
export function hintedTitle(base: string, label: string | undefined): string {
  if (!label) return base;
  return base ? `${base} (${label})` : label;
}

/**
 * Applies the current hint to one element. Idempotent, and it never loses the
 * page's own title: when the page wrote a new one (a "Stopping…" state), that
 * becomes the new base and the suffix is re-applied on top of it.
 */
export function applyShortcutHint(element: HintElement, command: string, label: string | undefined): void {
  const current = element.getAttribute("title") ?? "";
  const previous = states.get(element as object);
  let base = previous ? previous.base : current;
  if (previous) {
    if (previous.suffix && current.endsWith(previous.suffix)) {
      base = current.slice(0, current.length - previous.suffix.length);
    } else if (current !== previous.base + previous.suffix) {
      base = current;
    }
  }
  const suffix = label ? (base ? ` (${label})` : label) : "";
  const next = `${base}${suffix}`;
  states.set(element as object, { command, suffix: label ? suffix : "", base });
  if (current !== next) element.setAttribute("title", next);
}

/** Puts the page's own title back and forgets the element. */
export function restoreShortcutHint(element: HintElement): void {
  const previous = states.get(element as object);
  if (!previous) return;
  const current = element.getAttribute("title") ?? "";
  if (previous.suffix && current.endsWith(previous.suffix)) {
    element.setAttribute("title", current.slice(0, current.length - previous.suffix.length));
  }
  states.delete(element as object);
}

/** For tests and for "forget everything" on uninstall. */
export function forgetShortcutHint(element: HintElement): void {
  states.delete(element as object);
}

interface InstallOptions {
  /** The label for a command (the registry's display form). */
  labelFor: (command: string) => string | undefined;
  /** Called with the listener to run whenever the bindings change; returns an unsubscribe. */
  subscribe: (listener: () => void) => () => void;
  /** Where the binder works (defaults to the document). */
  root?: Document;
}

let installs = 0;
let teardown: (() => void) | null = null;

function applyWithin(scope: HTMLElement | Document, labelFor: (command: string) => string | undefined): void {
  const elements = scope.querySelectorAll(`[${ATTR}]`) as unknown as ArrayLike<HintElement>;
  for (let i = 0; i < elements.length; i += 1) {
    const element = elements[i];
    const command = element.getAttribute(ATTR);
    if (!command) continue;
    applyShortcutHint(element, command, labelFor(command));
  }
}

function applyOne(element: HTMLElement, labelFor: (command: string) => string | undefined): void {
  const command = element.getAttribute(ATTR);
  if (!command) {
    restoreShortcutHint(element as unknown as HintElement);
    return;
  }
  applyShortcutHint(element as unknown as HintElement, command, labelFor(command));
}

/**
 * Installs the page-wide binder (refcounted). Returns the disposer; the last
 * one unhooks the observer and the subscription.
 */
export function installShortcutHints(options: InstallOptions): () => void {
  if (typeof document === "undefined") return () => undefined;
  installs += 1;
  if (!teardown) {
    const root = options.root ?? document;
    const labelFor = options.labelFor;
    const { subscribe } = options;

    applyWithin(root, labelFor);

    const observer = typeof MutationObserver === "function"
      ? new MutationObserver((records) => {
        for (const record of records) {
          if (record.type === "attributes") {
            const target = record.target as HTMLElement;
            if (!target || target.nodeType !== 1) continue;
            applyOne(target, labelFor);
            continue;
          }
          // childList: only what was added needs looking at.
          for (let i = 0; i < record.addedNodes.length; i += 1) {
            const node = record.addedNodes[i];
            if (node.nodeType !== 1) continue;
            const element = node as HTMLElement;
            if (element.hasAttribute(ATTR)) applyOne(element, labelFor);
            applyWithin(element, labelFor);
          }
        }
      })
      : null;
    observer?.observe(root.documentElement ?? root, {
      subtree: true,
      childList: true,
      attributes: true,
      // Our own writes to `title` come back here; the idempotent apply makes
      // that a single no-op read, so the loop stops immediately.
      attributeFilter: ["title", ATTR],
    });

    const unsubscribe = subscribe(() => applyWithin(root, labelFor));

    teardown = () => {
      observer?.disconnect();
      unsubscribe();
    };
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    installs = Math.max(0, installs - 1);
    if (installs > 0) return;
    teardown?.();
    teardown = null;
  };
}

/** Test seam: the attribute name, so tests do not spell it twice. */
export const SHORTCUT_HINT_ATTR = ATTR;