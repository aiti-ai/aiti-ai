/**
 * Chat pre-send hooks, shared by the live composer and the background
 * new-session send. Extensions register them with ctx.registerChatHook; the
 * host applies them in registration order right before a message leaves.
 *
 * Kept dependency-free so both call sites (ChatInput, AppShell's background
 * send) use one implementation instead of drifting copies.
 */

export interface ChatPreSendHook {
  preSend?: (text: string) => { text?: string; elements?: unknown[] } | null;
}

/** Apply the hooks in order; a failing hook never blocks the send. */
export function applyChatHooksToText(hooks: readonly ChatPreSendHook[] | null | undefined, text: string): string {
  let finalText = text;
  for (const hook of hooks ?? []) {
    if (typeof hook.preSend !== "function") continue;
    try {
      const result = hook.preSend(finalText);
      if (result && typeof result.text === "string") finalText = result.text;
    } catch {
      /* a failing hook must not block sending */
    }
  }
  return finalText;
}
