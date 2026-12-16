/**
 * clipboard — copy text from a page that may itself be framed.
 *
 * `navigator.clipboard.writeText` is gated by the `clipboard-write`
 * Permissions Policy: a document embedded in an iframe whose `allow`
 * attribute omits it gets a NotAllowedError on every call (the launcher's
 * AI window, third-party embeds, sandboxed previews). `execCommand("copy")`
 * is not covered by that policy, so it stays the reliable path inside a
 * frame; the Clipboard API is still preferred in a top-level document
 * because it does not depend on a still-live user activation.
 *
 * Callers get a boolean instead of a rejected promise: "Copied" UI must
 * only claim a copy that actually happened.
 */

/** True when `win` is embedded (cross-origin access to `top` throws → treat as framed). */
export function isFramed(win?: Window | null): boolean {
  try {
    return !!win && win.top !== win.self;
  } catch {
    return true;
  }
}

/** Select-and-copy through the deprecated-but-policy-free command path. */
export function execCopyText(text: string, doc: Document): boolean {
  let ta: HTMLTextAreaElement | null = null;
  const active = doc.activeElement;
  try {
    ta = doc.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-1000px;left:0;opacity:0;pointer-events:none;";
    doc.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    try { ta?.remove(); } catch { /* DOM already gone */ }
    // Restore focus so a keyboard user does not lose their place.
    try {
      if (active && active !== doc.body && typeof (active as HTMLElement).focus === "function") {
        (active as HTMLElement).focus({ preventScroll: true });
      }
    } catch { /* focus refused */ }
  }
}

/**
 * Copy `text`, resolving to whether the clipboard actually holds it.
 * Pass `doc` when the text is copied on behalf of another document (e.g. a
 * popover rendered into an editor preview iframe).
 */
export function copyText(text: string, doc?: Document | null): Promise<boolean> {
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  const value = String(text ?? "");
  if (!d || !value) return Promise.resolve(false);
  const win = d.defaultView;
  // Inside a frame the Clipboard API is refused by policy — go straight to execCommand.
  const clip = win?.navigator?.clipboard;
  if (!isFramed(win) && clip?.writeText) {
    return clip.writeText(value).then(() => true, () => execCopyText(value, d));
  }
  return Promise.resolve(execCopyText(value, d));
}
