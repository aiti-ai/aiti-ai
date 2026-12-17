/**
 * session-open-channel — the payload of the `pi-web:open-session` window event.
 *
 * Extensions open a session inside the SPA by dispatching this event; a search
 * hit also carries the message entry it matched, so the chat reveals that
 * message instead of the session top. Parsing is deliberately lenient: a valid
 * id opens the session, and an invalid optional field is dropped rather than
 * rejecting the whole request (an older extension sending a stray value still
 * opens the session).
 */

export interface SessionOpenDetail {
  id: string;
  entryId?: string;
  blockIndex?: number;
}

export function parseSessionOpenDetail(detail: unknown): SessionOpenDetail | null {
  if (!detail || typeof detail !== "object") return null;
  const raw = detail as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  const parsed: SessionOpenDetail = { id: raw.id };
  if (typeof raw.entryId === "string" && raw.entryId) parsed.entryId = raw.entryId;
  if (typeof raw.blockIndex === "number" && Number.isInteger(raw.blockIndex) && raw.blockIndex >= 0) {
    parsed.blockIndex = raw.blockIndex;
  }
  return parsed;
}
