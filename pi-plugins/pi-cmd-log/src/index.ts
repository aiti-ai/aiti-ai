/**
 * pi-cmd-log: full command output logging for bash tool calls.
 *
 * Two hooks, no changes to the model-visible output:
 *   tool_call (bash)          rewrite `... | tail/head ...` so a tee stage
 *                             captures the stream those stages consume, and
 *                             output redirects to /dev/null into managed logs
 *   tool_execution_end       append an index line, persist pi's truncated-output
 *                             temp file, run lazy retention cleanup
 *
 * Plus a cmd_log_list tool so the agent can find the full output on disk.
 *
 * Data: <pi agent dir>/cmd-logs (see paths.ts), 0700 dirs / 0600 files.
 */
import { wrapCommand, type TeeCapture } from "./wrap.ts";
import { checkDuplicateRegistration } from "./registration-guard.ts";
import { redirectTargets, rewriteDevNullRedirects } from "./redirect.ts";
import {
  appendIndex,
  boundedTeeCommand,
  cleanupIfDue,
  copyPiTempFile,
  ensureDirs,
  newDevNullPath,
  newTeePath,
  persistRedirectLogs,
  plannedPersistPath,
  readIndex,
  readLiveEntries,
  seedTeeLog,
  statTeeLogs,
  writeLive,
} from "./store.ts";

interface PendingCall {
  command: string;
  wrapped: string;
  teePaths: string[];
  /** Files the command redirects its own output into (`cmd > log`). */
  redirectPaths: string[];
  /** Managed logs replacing the command's output redirects to /dev/null. */
  devNullPaths: string[];
  ts: number;
}

const LIST_DESCRIPTION =
  "List this session's captured bash outputs (finished and running): command, exit code and the on-disk log paths. " +
  "Read a path with your own file read tool or `cat`; every log starts with a '#' comment header, and everything after its `---` separator line is the raw captured output (binary-safe).";

function textOfResult(result: any): string {
  const content = result?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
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

/** Command text as header comment lines (the second and later lines aligned). */
function commandCommentLines(command: string): string[] {
  const raw = command.length > HEADER_COMMAND_MAX ? `${command.slice(0, HEADER_COMMAND_MAX)}…` : command;
  return raw.split("\n").map((line, i) => (i === 0 ? `# command: ${line}` : `#          ${line}`));
}

/**
 * Annotation header for one tee capture, written before the stream:
 *   # pi-cmd-log · tee #0 · <ts> · session <id>
 *   # command: ...
 *   # content after --- is the raw output of: <upstream command>
 *   ---
 * The separator `---` is a fixed one-line marker and the payload follows its
 * newline byte-for-byte, so a binary capture is recoverable by cutting there
 * (the command text in the comments is line-prefixed and cannot fake it).
 */
export function teeHeaderText(opts: { command: string; capture: TeeCapture; index: number; sessionId: string; ts: string }): string {
  const { command, capture, index, sessionId, ts } = opts;
  const upstream = (capture.before.replace(/\s+/g, " ").trim() || "(start of command)");
  return [
    `# pi-cmd-log · tee #${index} · ${ts} · session ${sessionId}`,
    ...commandCommentLines(command),
    `# content after --- is the raw output of: ${upstream}`,
    "---",
    "",
  ].join("\n");
}

/**
 * Annotation header for a managed /dev/null log: the output was discarded by
 * the command, so this file is the only copy. Same separator contract as a tee
 * capture (everything after `---` is the raw stream).
 */
export function devNullHeaderText(opts: { command: string; index: number; sessionId: string; ts: string }): string {
  return [
    `# pi-cmd-log · /dev/null #${opts.index} · ${opts.ts} · session ${opts.sessionId}`,
    ...commandCommentLines(opts.command),
    "# the command redirected this output to /dev/null; everything after --- is the raw stream.",
    "---",
    "",
  ].join("\n");
}

export default function piCmdLog(pi: any) {
  // Duplicate-load guard (load-time safe, no pi API): when settings and an extra extension
  // path both provide this plugin, only the authoritative copy registers hooks/tools.
  // Otherwise the bash call is tee-wrapped twice, indexed twice, and `cmd_log_list`
  // collides. See registration-guard.ts.
  const duplicate = checkDuplicateRegistration({ selfUrl: import.meta.url });
  if (duplicate.standDown) {
    console.warn(`[pi-cmd-log] duplicate load skipped: ${duplicate.reason} (keeping ${duplicate.winner})`);
    return;
  }

  const pending = new Map<string, PendingCall>();

  pi.on("tool_call", async (event: any, ctx: any) => {
    if (event.toolName !== "bash") return;
    const command = event.input?.command;
    if (typeof command !== "string" || !command) return;
    // The command's own output redirects are logs too: keep them even when
    // nothing reaches the tool's stdout (`build > log 2>&1`). Best effort.
    let redirectPaths: string[] = [];
    try {
      redirectPaths = redirectTargets(command, String(ctx?.cwd ?? process.cwd()));
    } catch {
      redirectPaths = [];
    }
    let result: ReturnType<typeof wrapCommand> = null;
    try {
      await ensureDirs();
      result = wrapCommand(command, newTeePath, boundedTeeCommand);
    } catch {
      result = null; // never break the call over logging
    }
    let wrapped = result?.wrapped ?? command;
    // Output redirected to /dev/null would otherwise be kept nowhere: point
    // each such redirect at a managed append log. Independent of the tee
    // rewrite (no filter stage needed). Best effort, never breaks the call.
    let devNullPaths: string[] = [];
    let devNullRewrite: ReturnType<typeof rewriteDevNullRedirects> = null;
    try {
      const devNullLog = newDevNullPath(0);
      devNullRewrite = rewriteDevNullRedirects(wrapped, { logPath: devNullLog, teeCommand: boundedTeeCommand(devNullLog) });
    } catch {
      devNullRewrite = null;
    }
    if (devNullRewrite) {
      wrapped = devNullRewrite.command;
      devNullPaths = devNullRewrite.logPaths;
      // Annotate each managed log before the command appends to it.
      try {
        const sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? "unknown");
        const ts = new Date().toISOString();
        for (const [i, logPath] of devNullPaths.entries()) {
          await seedTeeLog(logPath, devNullHeaderText({ command, index: i, sessionId, ts }));
        }
      } catch { /* annotation must never break the tool call */ }
    }
    if (wrapped !== command) event.input.command = wrapped;
    // Annotate each tee capture: a comment header + separator, then the raw
    // stream. Best effort, never breaks the call.
    if (result) {
      try {
        const sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? "unknown");
        const ts = new Date().toISOString();
        for (const [i, capture] of result.teeCaptures.entries()) {
          await seedTeeLog(capture.logPath, teeHeaderText({ command, capture, index: i, sessionId, ts }));
        }
      } catch { /* annotation must never break the tool call */ }
    }
    pending.set(event.toolCallId, {
      command,
      wrapped,
      teePaths: result?.teeLogs ?? [],
      redirectPaths,
      devNullPaths,
      ts: Date.now(),
    });
    // Live registry: lets the pi-web viewer tail a running command's tee logs
    // and redirect files (managed /dev/null logs included) before the index
    // line exists. Best effort, never blocks the call.
    const teePaths = result?.teeLogs ?? [];
    const liveRedirectPaths = [...redirectPaths, ...devNullPaths];
    if (teePaths.length || liveRedirectPaths.length) {
      void writeLive({
        ts: new Date().toISOString(),
        sessionId: String(ctx?.sessionManager?.getSessionId?.() ?? "unknown"),
        toolCallId: String(event.toolCallId),
        command,
        wrapped,
        teePaths,
        redirectPaths: liveRedirectPaths,
      }).catch(() => {});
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
      // Output the command redirected into its own files: persist a copy so it
      // survives the original's cleanup (a /tmp build log is not durable).
      // Managed /dev/null logs already live in the store: index them in place
      // (source /dev/null tells the viewer where they came from).
      const redirectLogs = [
        ...(await persistRedirectLogs(event.toolCallId, rec.redirectPaths ?? [])),
        ...(await statTeeLogs(rec.devNullPaths ?? [])).map((log) => ({ ...log, source: "/dev/null" })),
      ];
      // A /dev/null log is opened by the shell itself, so the file may still
      // grow after this line (a background child): stat is a snapshot, like
      // every other redirect copy.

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
        redirectLogs,
        piTempFile,
        savedOutput,
        outputPreview: textOfResult(result).slice(0, 2000),
      });
      void cleanupIfDue().catch(() => { /* retention is best effort */ });
    } catch {
      /* logging must never break the tool call */
    }
  });

  pi.registerTool({
    name: "cmd_log_list",
    label: "cmd_log_list",
    description: LIST_DESCRIPTION,
    promptSnippet: "List captured bash outputs and their log paths (cmd_log_list)",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max entries, newest first (default 50, max 500)" },
      },
      required: [],
    },
    async execute(_toolCallId: string, params: { limit?: number }, _signal: unknown, _onUpdate: unknown, ctx: any) {
      const sessionId = ctx?.sessionManager?.getSessionId?.();
      if (!sessionId) {
        return { content: [{ type: "text", text: "cmd_log_list failed: no session id" }], isError: true };
      }
      const sid = String(sessionId);
      const limit = Math.min(500, Math.max(1, Number(params?.limit ?? 50) || 50));
      const entries = await readIndex(sid);
      const indexed = new Set(entries.map((e) => String(e.toolCallId)));
      const running = (await readLiveEntries(sid)).filter((live) => !indexed.has(String(live.toolCallId)));
      const rows: any[] = [
        ...entries.map((entry, i) => ({ ...entry, index: i + 1, running: false })),
        ...running.map((entry) => ({ ...entry, index: null, running: true })),
      ]
        .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
        .slice(0, limit);
      if (!rows.length) {
        return { content: [{ type: "text", text: "cmd_log_list: no captured bash outputs in this session yet" }] };
      }
      const oneLine = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();
      const lines = [
        `captured bash outputs · session ${sid} · ${rows.length} of ${entries.length + running.length} (newest first)`,
        "Each log begins with a '#' header; everything after its `---` separator line is the raw output.",
        "",
      ];
      for (const row of rows) {
        const teePaths: string[] = row.running
          ? (row.teePaths ?? [])
          : (row.teeLogs ?? []).map((tee: { path: string; bytes?: number }) => `${tee.path} (${tee.bytes ?? 0} B)`);
        const bytes = row.running ? undefined : (row.teeLogs ?? []).reduce((sum: number, tee: { bytes?: number }) => sum + (tee.bytes || 0), 0);
        lines.push(
          `#${row.index ?? "-"}  ${String(row.toolCallId ?? "").slice(0, 32)}  ${row.ts ?? ""}  ${row.running ? "running" : `exit ${row.exitCode ?? "?"}`}${bytes !== undefined ? `  ${bytes} B` : ""}  ${oneLine(row.command).slice(0, 200)}`,
        );
        for (const tee of teePaths) lines.push(`    tee: ${tee}`);
        if (row.running) for (const r of row.redirectPaths ?? []) lines.push(`    redirect: ${r}`);
        if (!row.running) for (const r of row.redirectLogs ?? []) lines.push(`    redirect: ${r.path} (${r.bytes ?? 0} B) from ${r.source}`);
        if (!row.running && row.savedOutput) lines.push(`    saved: ${row.savedOutput}`);
        else if (!row.running && row.piTempFile) lines.push(`    pi-temp: ${row.piTempFile}`);
        lines.push("");
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  });
}
