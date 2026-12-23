/**
 * The first message a session switch must deliver (AppShell's handoff pipe:
 * `pendingQuotePrompt` → `initialPrompt` → the new session's own send path).
 *
 * Both handoffs build it the same way: "edit from here" on a rebind-fork backend
 * sends the edited message, the composer's Fork sends the draft. A draft can be
 * images alone — the composer treats that as content (its send path accepts an
 * empty text with images), so the handoff must too, or a fork of an image-only
 * draft would switch sessions and silently drop what it was asked to send.
 */
export function shouldDeliverInitialPrompt(
  text: string | undefined,
  images: readonly unknown[] | undefined,
): boolean {
  if (typeof text === "string" && text.trim().length > 0) return true;
  return Array.isArray(images) && images.length > 0;
}
