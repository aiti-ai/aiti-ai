/**
 * Card keyboard shortcuts for aiti-msg-smart popovers.
 *
 * One letter per action: the letter rides in the button's tooltip and is
 * handled while its popover is open. A key never fires from inside a field,
 * with a modifier, or on a held key.
 */

export const ACTION_KEYS = { share: "S", open: "O", copy: "C", quote: "Q", fill: "F", "new-session": "N" };

/** The key for an action id; provider ids may carry a namespace ("aiti-msg-share-popover"). */
export function actionKey(id, fallback) {
  const name = String(id || "").toLowerCase();
  if (!name) return fallback || "";
  if (ACTION_KEYS[name]) return ACTION_KEYS[name];
  for (const [action, key] of Object.entries(ACTION_KEYS)) if (name.includes(action)) return key;
  return fallback || "";
}

/** The tooltip text with its shortcut appended: "Share (S)". */
export function keyedTitle(title, key) { return key ? `${title} (${key})` : title; }

/** The data attribute the key handler looks for. */
export function keyedAttrs(key) { return key ? { "data-msg-smart-key": key } : {}; }

/** Install the card key handler once per document. */
export function installCardKeys(doc) {
  if (!doc || doc.__msgSmartCardKeys) return;
  doc.__msgSmartCardKeys = true;
  doc.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.repeat) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!event.key || event.key.length !== 1) return;
    const target = event.target;
    if (target && target.closest && target.closest("input,textarea,select,option,[contenteditable]:not([contenteditable='false'])")) return;
    const key = event.key.toUpperCase();
    const button = Array.from(doc.querySelectorAll("[data-msg-smart-key]"))
      .find((b) => b.getAttribute("data-msg-smart-key") === key && !b.disabled && b.getClientRects().length);
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    button.click();
  }, true);
}
