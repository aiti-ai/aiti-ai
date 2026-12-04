/**
 * E11: remap a cold-read `ext-N` message id onto the live id after the backend
 * starts and history is re-read.
 *
 * Cold adapter output and live `get_messages` replay mostly differ in tool /
 * thinking row counts, not in the user turn structure. The id is therefore
 * matched on (turn ordinal, role, content hash) with toolCallID and unique
 * role+hash fallbacks — never on a bare index alone.
 */

export interface ColdMessageView {
  entryIds: string[];
  messages: Array<{ role?: string; content?: unknown; [key: string]: unknown }>;
}

function hashText(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function fingerprint(message: ColdMessageView["messages"][number] | undefined): { role: string; hash: string; toolIds: string[] } | null {
  if (!message) return null;
  const role = typeof message.role === "string" ? message.role : "user";
  const content = message.content;
  let text = "";
  const toolIds: string[] = [];
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") text += b.text;
      if (b.type === "toolCall" && typeof b.toolCallId === "string") toolIds.push(b.toolCallId);
    }
  }
  return { role, hash: hashText(text.trim()), toolIds };
}

/**
 * Returns the live entryId for `coldId`, or null when nothing matches
 * confidently (caller refuses the action and asks the user to reselect).
 */
export function remapColdEntryId(coldId: string, before: ColdMessageView, after: ColdMessageView): string | null {
  const ordinal = before.entryIds.indexOf(coldId);
  if (ordinal < 0) return null;
  const source = fingerprint(before.messages[ordinal]);
  if (!source) return null;
  const atOrdinal = after.entryIds[ordinal];
  const sameSlot = fingerprint(after.messages[ordinal]);
  if (atOrdinal && sameSlot && sameSlot.role === source.role && sameSlot.hash === source.hash) {
    return atOrdinal; // 1) most common: identical turn structure
  }
  for (const toolId of source.toolIds) {
    for (let i = 0; i < after.messages.length; i++) {
      if (fingerprint(after.messages[i])?.toolIds.includes(toolId)) return after.entryIds[i] ?? null;
    }
  }
  const equals = after.entryIds
    .map((id, i) => ({ id, fp: fingerprint(after.messages[i]) }))
    .filter((x) => x.fp && x.fp.role === source.role && x.fp.hash === source.hash);
  if (equals.length === 1) return equals[0].id; // 3) unique role+content match
  let sameRole = -1;
  for (let i = ordinal; i < after.entryIds.length; i++) {
    if (fingerprint(after.messages[i])?.role === source.role) { sameRole = i; break; }
  }
  return sameRole >= 0 ? after.entryIds[sameRole] : null; // 4) nearest role at/after ordinal
}
