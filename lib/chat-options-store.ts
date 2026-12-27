/**
 * Live options of the chat on screen (model, reasoning, permission, agent, tool preset).
 *
 * Why: the draft pad is a view over the *next* new session's draft, and its options
 * are inherited from the session the user is reading. Those values live inside the
 * mounted ChatWindow, not in AppShell, so the chat reports them here and the pad
 * reads/subscribes through the `pi-web.newSessionDraft` service.
 *
 * Module store (no React): one writer (the main ChatWindow report), many readers.
 */

export interface ChatOptionsSnapshot {
  model: { provider: string; modelId: string; label: string } | null;
  thinkingLevel: string | null;
  permissionMode: string | null;
  /** Raw session backend/provider type (null = local pi). */
  backend: string | null;
  /** Human-readable agent/backend label for display. */
  agentLabel: string | null;
  toolPreset: string | null;
}

export const EMPTY_CHAT_OPTIONS: ChatOptionsSnapshot = {
  model: null,
  thinkingLevel: null,
  permissionMode: null,
  backend: null,
  agentLabel: null,
  toolPreset: null,
};

let snapshot: ChatOptionsSnapshot = EMPTY_CHAT_OPTIONS;
const listeners = new Set<() => void>();

function sameModel(a: ChatOptionsSnapshot["model"], b: ChatOptionsSnapshot["model"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.provider === b.provider && a.modelId === b.modelId && a.label === b.label;
}

function same(a: ChatOptionsSnapshot, b: ChatOptionsSnapshot): boolean {
  return sameModel(a.model, b.model)
    && a.thinkingLevel === b.thinkingLevel
    && a.permissionMode === b.permissionMode
    && a.backend === b.backend
    && a.agentLabel === b.agentLabel
    && a.toolPreset === b.toolPreset;
}

export function setChatOptions(next: ChatOptionsSnapshot): void {
  if (same(snapshot, next)) return;
  snapshot = next;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* a subscriber must not break the store */ }
  }
}

export function getChatOptions(): ChatOptionsSnapshot {
  return snapshot;
}

export function subscribeChatOptions(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Test-only: restore the empty state. */
export function resetChatOptionsForTests(): void {
  snapshot = EMPTY_CHAT_OPTIONS;
  listeners.clear();
}
