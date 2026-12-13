/**
 * pi-cmd-log: full command output logging for bash tool calls.
 *
 * Two hooks, no changes to the model-visible output:
 *   tool_call (bash)          rewrite `... | tail/head ...` so a tee stage
 *                             captures the stream those stages consume
 *   tool_execution_end       append an index line, persist pi's truncated-output
 *                             temp file, run lazy retention cleanup
 *
 * Plus a cmd_log_read tool so the agent can pull the full output back.
 *
 * Data: <pi agent dir>/cmd-logs (see paths.ts), 0700 dirs / 0600 files.
 */
import { wrapCommand, type TeeCapture } from "./wrap.ts";
import {
  appendIndex,
  boundedTeeCommand,
  cleanupIfDue,
  copyPiTempFile,
  ensureDirs,
  newTeePath,
  plannedPersistPath,
  readIndex,
  readback,
  seedTeeLog,
  statTeeLogs,
  writeLive,
  type CmdLogEntry,
} from "./store.ts";

interface PendingCall {
  command: string;
  wrapped: string;
  teePaths: string[];
  ts: number;
}

const READ_DESCRIPTION =
  "Read the full output of an earlier bash command from this session's command log. " +
  "The log keeps what `| tail` / `| head` consumed and discarded, and pi's own truncated long output. " +
  "id: a toolCallId (or its prefix), `latest` / `latest-N`, or a 1-based index number. " +
  "Use it when a previous command's output was truncated or when you need the part a tail/head hid.";

const READ_PARAMS = {
  type: "object",
  properties: {
    id: { type: "string", description: "toolCallId (or prefix), latest / latest-N, or 1-based index number" },
    offset: { type: "number", description: "Character offset into the output (default 0)" },
    maxChars: { type: "number", description: "Maximum characters to return (default 200000)" },
  },
  required: ["id"],
};

function textOfResult(result: any): string {
  const content = result?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

function resolveEntryId(entries: CmdLogEntry[], id: string): CmdLogEntry | undefined {
  const query = id.trim();
  if (!query) return undefined;
  if (/^latest(-\d+)?$/.test(query)) {
    const n = query === "latest" ? 0 : Number(query.slice("latest-".length));
    return entries[entries.length - 1 - n];
  }
  if (/^\d+$/.test(query)) {
    const index = Number(query) - 1;
    return index >= 0 ? entries[index] : undefined;
  }
  const exact = entries.find((e) => e.toolCallId === query);
  if (exact) return exact;
  const matches = entries.filter((e) => typeof e.toolCallId === "string" && e.toolCallId.startsWith(query));
  return matches.length === 1 ? matches[0] : undefined;
}

const sessionNameCache = new Map<string, string | undefined>();

/**
 * Display name for the session: the pi title when one was set, else a slice of
 * the first user message (matches pi-web's sidebar naming convention for
 * untitled/headless sessions, which never write a session_info entry).
 * Walked once per session per process and cached — getEntries() copies the
 * whole session, so this must not run per bash call.
 */
function sessionDisplayName(ctx: any, sessionId: string): string | undefined {
  if (sessionNameCache.has(sessionId)) return sessionNameCache.get(sessionId);
  let name: string | undefined;
  try {
    const sm = ctx?.sessionManager;
    const titled = typeof sm?.getSessionName === "function" ? sm.getSessionName() : undefined;
    if (titled) {
      name = titled;
    } else if (typeof sm?.getEntries === "function") {
      for (const entry of sm.getEntries()) {
        const msg = (entry as { message?: { role?: string; content?: unknown } }).message;
        if (entry?.type !== "message" || msg?.role !== "user") continue;
        const content = msg.content;
        const text = Array.isArray(content)
          ? content.filter((c: { type?: string }) => c?.type === "text").map((c: { text?: string }) => c.text ?? "").join(" ")
          : typeof content === "string" ? content : "";
        const cleaned = text.replace(/\s+/g, " ").trim();
        if (cleaned) { name = cleaned.slice(0, 60); break; }
      }
    }
  } catch { name = undefined; }
  sessionNameCache.set(sessionId, name);
  return name;
}

const HEADER_COMMAND_MAX = 2000;

/**
 * Annotation header for one tee capture, written before the stream:
 *   # pi-cmd-log · tee #0 · <ts> · session <id>
 *   # command: ...
 *   # this file holds everything upstream of `grep` ...
 *   ---- full output from: <upstream command> ----
 * The separator is a FIXED one-line marker and the payload follows its
 * newline byte-for-byte, so a binary capture is recoverable by cutting there
 * (the command text in the comments is line-prefixed and cannot fake it).
 */
export function teeHeaderText(opts: { command: string; capture: TeeCapture; index: number; sessionId: string; ts: string }): string {
  const { command, capture, index, sessionId, ts } = opts;
  const raw = command.length > HEADER_COMMAND_MAX ? `${command.slice(0, HEADER_COMMAND_MAX)}…` : command;
  const cmdLines = raw.split("\n").map((line, i) => (i === 0 ? `# command: ${line}` : `#          ${line}`));
  const upstream = (capture.before.replace(/\s+/g, " ").trim() || "(start of command)");
  return [
    `# pi-cmd-log · tee #${index} · ${ts} · session ${sessionId}`,
    ...cmdLines,
    `# this file holds everything upstream of \`${capture.stage}\` (later stages see only its output)`,
    `---- full output from: ${upstream} ----`,
    "",
  ].join("\n");
}

export default function piCmdLog(pi: any) {
  const pending = new Map<string, PendingCall>();

  pi.on("tool_call", async (event: any, ctx: any) => {
    if (event.toolName !== "bash") return;
    const command = event.input?.command;
    if (typeof command !== "string" || !command) return;
    let result: ReturnType<typeof wrapCommand> = null;
    try {
      await ensureDirs();
      result = wrapCommand(command, newTeePath, boundedTeeCommand);
    } catch {
      result = null; // never break the call over logging
    }
    if (result) {
      event.input.command = result.wrapped;
      // Annotate each capture: a comment header + separator, then the raw
      // stream. Best effort, never breaks the call.
      try {
        const sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? "unknown");
        const ts = new Date().toISOString();
        for (const [i, capture] of result.teeCaptures.entries()) {
          await seedTeeLog(capture.logPath, teeHeaderText({ command, capture, index: i, sessionId, ts }));
        }
      } catch { /* annotation must never break the tool call */ }
      pending.set(event.toolCallId, { command, wrapped: result.wrapped, teePaths: result.teeLogs, ts: Date.now() });
      // Live registry: lets the pi-web viewer tail a running command's tee logs
      // before the index line exists. Best effort, never blocks the call.
      void writeLive({
        ts: new Date().toISOString(),
        sessionId: String(ctx?.sessionManager?.getSessionId?.() ?? "unknown"),
        toolCallId: String(event.toolCallId),
        command,
        wrapped: result.wrapped,
        teePaths: result.teeLogs,
      }).catch(() => {});
    } else {
      pending.set(event.toolCallId, { command, wrapped: command, teePaths: [], ts: Date.now() });
    }
  });

  pi.on("tool_execution_end", async (event: any, ctx: any) => {
    if (event.toolName !== "bash") return;
    const rec = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    if (!rec) return; // no tool_call seen (invalid args / blocked): nothing to index

    try {
      const result = event.result ?? {};
      const structured = result.structuredContent ?? {};
      const details = result.details ?? {};
      const exitCode =
        typeof structured.exit_code === "number" ? structured.exit_code : event.isError ? null : 0;
      // Model-visible truncation lives in details.truncation; structured.truncated
      // only reports the 1 MiB programmatic cap, so either one means truncated.
      const truncated = Boolean(structured.truncated || details.truncation?.truncated);
      // The field carrying pi's own full-output temp file changed across pi
      // versions (`fullOutputPath` vs `n`), and codemode exposes it as
      // `full_output_path`; accept all three.
      const piTempFile =
        typeof structured.full_output_path === "string"
          ? structured.full_output_path
          : typeof details.fullOutputPath === "string"
            ? details.fullOutputPath
            : typeof details.n === "string"
              ? details.n
              : undefined;
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "unknown";
      const savedOutput = truncated && piTempFile ? plannedPersistPath(event.toolCallId) : undefined;
      if (savedOutput && piTempFile) void copyPiTempFile(piTempFile, savedOutput);

      const sessionName = sessionDisplayName(ctx, String(sessionId));
      await appendIndex({
        ts: new Date(rec.ts).toISOString(),
        sessionId: String(sessionId),
        sessionName,
        cwd: String(ctx?.cwd ?? ""),
        toolCallId: String(event.toolCallId),
        command: rec.command,
        wrapped: rec.wrapped,
        exitCode,
        isError: Boolean(event.isError),
        durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
        truncated,
        teeLogs: await statTeeLogs(rec.teePaths),
        piTempFile,
        savedOutput,
        outputPreview: textOfResult(result).slice(0, 2000),
      });
      void cleanupIfDue();
    } catch {
      /* logging must never break the tool call */
    }
  });

  pi.registerTool({
    name: "cmd_log_read",
    label: "cmd_log_read",
    description: READ_DESCRIPTION,
    promptSnippet: "Read full bash output (cmd_log_read) when a command's output was truncated or tail/head hid it",
    parameters: READ_PARAMS,
    async execute(_toolCallId: string, params: { id?: string; offset?: number; maxChars?: number }, _signal: unknown, _onUpdate: unknown, ctx: any) {
      const sessionId = ctx?.sessionManager?.getSessionId?.();
      if (!sessionId) {
        return { content: [{ type: "text", text: "cmd_log_read failed: no session id" }], isError: true };
      }
      const entries = await readIndex(String(sessionId));
      if (!entries.length) {
        return { content: [{ type: "text", text: "cmd_log_read: no logged commands in this session yet" }], isError: true };
      }
      const entry = resolveEntryId(entries, String(params?.id ?? ""));
      if (!entry) {
        const recent = entries
          .slice(-5)
          .map((e, i) => `${entries.length - Math.min(5, entries.length) + i + 1}. ${String(e.toolCallId ?? "?").slice(0, 12)}  ${String(e.command ?? "").slice(0, 80)}`)
          .join("\n");
        return {
          content: [{ type: "text", text: `cmd_log_read: no unique entry for id "${params?.id}". Recent entries:\n${recent}` }],
          isError: true,
        };
      }
      const back = await readback(entry);
      const offset = Math.max(0, Number(params?.offset ?? 0) || 0);
      const maxChars = Math.min(1_000_000, Math.max(1000, Number(params?.maxChars ?? 200_000) || 200_000));
      const window = back.content.slice(offset, offset + maxChars);
      const more = offset + maxChars < back.content.length;
      const header = [
        `id: ${entry.toolCallId}`,
        `command: ${entry.command}`,
        entry.wrapped !== entry.command ? `wrapped: ${entry.wrapped}` : undefined,
        `exitCode: ${entry.exitCode ?? "null"}  isError: ${entry.isError}  source: ${back.source}  bytes: ${back.content.length}`,
        more ? `[showing chars ${offset}-${offset + maxChars}; continue with offset=${offset + maxChars}]` : undefined,
      ]
        .filter(Boolean)
        .join("\n");
      return { content: [{ type: "text", text: `${header}\n\n${window}` }] };
    },
  });
}
