/**
 * "A tool call is still in flight" — read from the session transcript tail.
 *
 * pi writes the assistant message that carries a tool call when the call starts and
 * the matching toolResult only after it completes. A transcript whose newest message
 * is an assistant `toolUse` without a result therefore means the agent is mid-turn.
 *
 * This is the durable busy signal for handle-backed sessions: the event-derived
 * running flags can lose a run across a reattach (the wrapper journal is a 4 MB ring,
 * so the `agent_start` frame may already be evicted), and a silent tool — a CI wait,
 * a long build — emits no frames at all for as long as it runs. Without this read a
 * long silent tool looks idle and the session is judged dead (2026-12-10 report).
 *
 * Read cost is one small tail read (default 64 KB), never the whole transcript.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export interface InFlightToolCall {
  /** Tool call id from the assistant message (the id its result will carry). */
  id: string;
  name: string;
  /** Epoch ms the call was written, as the page's running-tools phase shows it. */
  startedAt: number;
}

const DEFAULT_TAIL_BYTES = 64 * 1024;
/** Older calls are left over from a previous process (killed mid-tool), not in flight:
 *  a live tool's call is at most hours old, while a revived session's dangling call can
 *  be days old. Without the bound a revived session would read as running forever. */
const DEFAULT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/**
 * Tool calls of the transcript's newest message when that message is an unfinished
 * assistant tool call; [] when the last message is anything else (a user message,
 * a completed assistant turn, a tool result) or when the tail cannot be read.
 */
export function outstandingToolCalls(
  sessionFile: string | undefined,
  tailBytes = DEFAULT_TAIL_BYTES,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
): InFlightToolCall[] {
  if (!sessionFile) return [];
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    const length = Math.min(size, Math.max(1, tailBytes));
    const offset = size - length;
    const buffer = Buffer.allocUnsafe(length);
    const read = readSync(fd, buffer, 0, length, offset);
    let lines = buffer.subarray(0, read).toString("utf8").split("\n").filter((line) => line.trim().length > 0);
    // A tail window starts mid-line: that partial line is not parseable JSON.
    if (offset > 0 && lines.length > 0) lines = lines.slice(1);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let entry: unknown;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        // An unparseable newest line means the file is being written right now (or the
        // message is larger than the window): the state is unknown — do not claim busy.
        if (i === lines.length - 1) return [];
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const typed = entry as { type?: unknown; timestamp?: unknown; message?: Record<string, unknown> };
      if (typed.type !== "message") continue;
      const message = typed.message;
      if (!message || typeof message !== "object") continue;
      const role = message.role;
      if (role !== "assistant" || message.stopReason !== "toolUse") return [];
      const content = Array.isArray(message.content) ? message.content : [];
      const calls = content.filter((block): block is Record<string, unknown> =>
        Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "toolCall");
      if (calls.length === 0) return [];
      const messageAt = typeof message.timestamp === "number"
        ? message.timestamp
        : typeof typed.timestamp === "string" ? Date.parse(typed.timestamp) : NaN;
      if (!Number.isFinite(messageAt)) return [];
      // A call from before the current process generation cannot still be executing:
      // a resumed agent never re-runs a past tool call, it only leaves the dangling entry.
      if (maxAgeMs > 0 && Date.now() - messageAt > maxAgeMs) return [];
      const startedAt = messageAt;
      return calls.map((call, index) => ({
        id: typeof call.id === "string" && call.id ? call.id : `transcript-tool-${index}`,
        name: typeof call.name === "string" && call.name ? call.name : "tool",
        startedAt,
      }));
    }
    return [];
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}