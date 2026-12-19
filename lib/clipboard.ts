/**
 * Copy text to the clipboard, with a fallback that still works when the page
 * is framed: `navigator.clipboard` is gated by the `clipboard-write`
 * Permissions Policy, so an iframe whose `allow` attribute omits it gets a
 * NotAllowedError on every call, while `document.execCommand("copy")` is not
 * covered by that policy. The rejection is answered here so a framed page
 * does not surface an unhandled rejection.
 */
function execCopy(text: string): Promise<void> {
  const activeElement = document.activeElement;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    // `execCommand` answers whether the copy happened: a page that is not a
    // secure context has no `navigator.clipboard`, and the browser can still
    // refuse here (Chrome once the click's user activation is over 5 s old).
    // Ignoring the answer let a caller's "Copied" claim a copy that never happened.
    return document.execCommand("copy") ? Promise.resolve() : Promise.reject(new Error("Copy was refused"));
  } catch (error) {
    return Promise.reject(error);
  } finally {
    ta?.remove();
    if (activeElement?.isConnected && activeElement instanceof HTMLElement) {
      activeElement.focus({ preventScroll: true });
    }
  }
}

function framed(): boolean {
  // No `window` = server/test context: treat it as a top-level document.
  if (typeof window === "undefined") return false;
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

export function copyText(text: string): Promise<void> {
  // Inside a frame the Clipboard API is refused by policy — skip it so the
  // click does not log a NotAllowedError, and copy through the command path.
  if (!framed() && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => execCopy(text));
  }
  return execCopy(text);
}
