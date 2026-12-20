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
import { existsSync, watch } from "node:fs";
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
  seedTeeLog,
  statTeeLogs,
  writeLive,
} from "./store.ts";
import {
  clipToWidth,
  collectRows,
  editorContent,
  formatRowLabel,
  formatRowList,
  orderedLogs,
  readTailView,
  resolveRow,
  tailLines,
  TAIL_VIEW_MAX_BYTES,
  type LogRow,
  type TailView,
} from "./view.ts";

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
      const all = await collectRows(sid, 500000);
      const rows = all.slice(0, limit);
      if (!rows.length) {
        return { content: [{ type: "text", text: "cmd_log_list: no captured bash outputs in this session yet" }] };
      }
      const oneLine = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();
      const lines = [
        `captured bash outputs · session ${sid} · ${rows.length} of ${all.length} (newest first)`,
        "Each log begins with a '#' header; everything after its `---` separator line is the raw output.",
        "",
      ];
      for (const row of rows) {
        const teeBytes = row.logs
          .filter((log) => log.kind === "tee")
          .reduce((sum, log) => sum + (log.bytes ?? 0), 0);
        lines.push(
          `#${row.index ?? "-"}  ${String(row.toolCallId ?? "").slice(0, 32)}  ${row.ts ?? ""}  ${row.running ? "running" : `exit ${row.exitCode ?? "?"}`}${row.running ? "" : `  ${teeBytes} B`}  ${oneLine(row.command).slice(0, 200)}`,
        );
        for (const log of row.logs) {
          const size = log.bytes !== undefined ? ` (${log.bytes} B)` : "";
          if (log.kind === "tee") lines.push(`    tee: ${log.path}${size}`);
          else if (log.kind === "redirect") lines.push(`    redirect: ${log.path}${size}${log.source ? ` from ${log.source}` : ""}`);
          else if (log.kind === "saved") lines.push(`    saved: ${log.path}`);
          else lines.push(`    pi-temp: ${log.path}`);
        }
        lines.push("");
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  });

  // ── Human channel: /cmd-log in the TUI ──────────────────────────────────
  // Mirrors the AI tool for the person at the terminal: browse, live-follow
  // and open captured logs without leaving the session. The follow view is
  // event-driven: it reloads on fs.watch change events (plus manual `r`) —
  // no polling timers anywhere.

  pi.registerCommand("cmd-log", {
    description: "Browse captured bash outputs (list / tail / open / path)",
    getArgumentCompletions: (prefix: string) => argumentCompletions(CMD_LOG_ARGUMENTS, prefix),
    handler: async (args: string | undefined, ctx: any) => {
      try {
        await runCmdLog(args, ctx);
      } catch (e) {
        ctx?.ui?.notify?.(`cmd-log failed: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });

  // If the host tears the follow view down without the component's own q path
  // (session switch, shutdown), the fs.watch handles are reclaimed here.
  pi.on?.("session_shutdown", () => {
    for (const watcher of followWatchers) {
      try { watcher.close(); } catch { /* already gone */ }
    }
    followWatchers.clear();
  });
}

const CMD_LOG_USAGE =
  "Usage: /cmd-log                 interactive browse (pick entry, then action)\n" +
  "       /cmd-log list [n]        newest n entries as plain text (default 20)\n" +
  "       /cmd-log tail [n]        live-follow a log (fs.watch, r reload, q close)\n" +
  "       /cmd-log open [n]        open the log in $EDITOR\n" +
  "       /cmd-log path [n]        show on-disk log paths\n" +
  "       /cmd-log help            this text\n" +
  "       <n> = #index from the list; omitted = newest entry";

/**
 * Arguments of /cmd-log, offered while typing: pi calls getArgumentCompletions()
 * and never the handler, so the menu costs no side effect. Kept beside the
 * command so a new verb lands in the menu too.
 */
const CMD_LOG_ARGUMENTS: ReadonlyArray<{ value: string; description: string }> = [
  { value: "list", description: "newest n entries as plain text (default 20)" },
  { value: "tail", description: "live-follow a log (fs.watch, r reload, q close)" },
  { value: "open", description: "open the log in $EDITOR" },
  { value: "path", description: "show on-disk log paths" },
  { value: "help", description: "the usage text" },
];

/** The argument menu for a typed prefix (what follows the command name). */
function argumentCompletions(
  commands: ReadonlyArray<{ value: string; description: string }>,
  prefix: string,
): Array<{ value: string; label: string; description: string }> | null {
  const raw = prefix.replace(/^\s+/, "");
  // Past the verb the only argument is an entry number: nothing static to offer.
  if (/\s/.test(raw)) return null;
  const query = raw.toLowerCase();
  const items = commands
    .filter((command) => command.value.startsWith(query))
    .map((command) => ({
      value: command.value,
      label: `${command.value} — ${command.description}`,
      description: command.description,
    }));
  return items.length > 0 ? items : null;
}

const TAIL_VIEWPORT = 20;
const SCROLL_STEP = 10;

/** Live fs.watch handles of open follow views (reclaimed on session shutdown). */
const followWatchers = new Set<{ close(): void }>();

/** Ask which of an entry's log files to act on (skipped when there is exactly one). */
async function pickLogPath(ctx: any, row: LogRow): Promise<string | undefined> {
  const ordered = orderedLogs(row);
  // A copy reclaimed by the TTL cleanup must not reach the menu; if nothing
  // exists anymore, offer the recorded paths so the error message names them.
  const onDisk = ordered.filter((log) => existsSync(log.path));
  const existing = onDisk.length ? onDisk : ordered;
  if (!existing.length) {
    ctx?.ui?.notify?.("cmd-log: no log file recorded for this entry", "warning");
    return undefined;
  }
  if (existing.length === 1) return existing[0].path;
  const labels = existing.map((log) => `${log.kind}${log.bytes !== undefined ? ` (${log.bytes} B)` : ""}  ${log.path}`);
  const choice = await ctx.ui.select("cmd-log: which log?", labels);
  if (!choice) return undefined;
  return existing.find((log, i) => labels[i] === choice)?.path;
}

/** Full-screen follow view for one log file; resolves when the user closes it. */
function followView(ctx: any, path: string): Promise<void> {
  return ctx.ui.custom((tui: any, theme: any, keybindings: any, done: () => void) => {
    let view: TailView | null = null;
    let readError = "";
    let offset = 0; // lines scrolled back from the end (0 = follow)
    let cached: { width: number; lines: string[] } | null = null;
    let watcher: { close(): void } | null = null;
    const reload = async () => {
      try {
        view = await readTailView(path);
        readError = "";
      } catch (e) {
        readError = e instanceof Error ? e.message : String(e);
      }
      cached = null;
      tui.requestRender();
    };
    try {
      const w = watch(path, () => { void reload(); });
      w.on("error", () => { /* platform limitation: manual r still reloads */ });
      followWatchers.add(w);
      watcher = w;
    } catch { /* no fs.watch on this platform: manual reload only */ }
    void reload();
    return {
      render(width: number) {
        if (cached && cached.width === width) return cached.lines;
        const head = [theme.fg("accent", clipToWidth(`pi-cmd-log · tail ${path}${view ? ` · ${view.totalBytes} B` : ""}`, width))];
        if (readError) head.push(theme.fg("error", clipToWidth(`read failed: ${readError}`, width)));
        else if (!view) head.push(theme.fg("dim", clipToWidth("loading…", width)));
        else if (view.truncated) head.push(theme.fg("dim", clipToWidth(`(head cut, showing last ${TAIL_VIEW_MAX_BYTES} B)`, width)));
        const body = view ? tailLines(view, { width, viewport: TAIL_VIEWPORT, offset }) : { lines: [], atEnd: true };
        const foot = theme.fg("dim", clipToWidth(
          `${body.atEnd ? "following" : `scrolled back ${offset}L`} · up/down scroll · r reload · q/esc close`,
          width,
        ));
        const lines = [...head, ...body.lines, foot];
        cached = { width, lines };
        return lines;
      },
      handleInput(data: string) {
        if (keybindings.matches(data, "tui.select.cancel") || data === "q") {
          if (watcher) {
            watcher.close();
            followWatchers.delete(watcher);
          }
          done();
          return;
        }
        if (data === "r") {
          void reload();
          return;
        }
        if (keybindings.matches(data, "tui.select.up")) {
          offset += SCROLL_STEP;
        } else if (keybindings.matches(data, "tui.select.down")) {
          offset = Math.max(0, offset - SCROLL_STEP);
        } else {
          return;
        }
        cached = null;
        tui.requestRender();
      },
      invalidate() {
        cached = null;
      },
    };
  });
}

async function followRow(ctx: any, row: LogRow): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx?.ui?.notify?.("cmd-log tail requires the interactive TUI", "error");
    return;
  }
  const path = await pickLogPath(ctx, row);
  if (!path) return;
  await followView(ctx, path);
}

async function openRow(ctx: any, row: LogRow): Promise<void> {
  if (!ctx.hasUI) {
    ctx?.ui?.notify?.("cmd-log open requires an interactive host (TUI/RPC)", "error");
    return;
  }
  const path = await pickLogPath(ctx, row);
  if (!path) return;
  try {
    const text = await editorContent(path);
    await ctx.ui.editor(`pi-cmd-log · ${path}`, text);
  } catch (e) {
    ctx?.ui?.notify?.(`cmd-log open failed: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

function pathRow(ctx: any, row: LogRow): void {
  const lines = row.logs.map((log) => `${log.kind}${log.source ? ` from ${log.source}` : ""}: ${log.path}`);
  ctx?.ui?.notify?.(
    lines.length ? lines.join("\n") : "cmd-log: no log files recorded for this entry",
    "info",
  );
}

/** `/cmd-log` entry point: verb dispatch plus the interactive pick flow. */
async function runCmdLog(args: string | undefined, ctx: any): Promise<void> {
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  if (!sessionId) {
    ctx?.ui?.notify?.("cmd-log: no active session id", "error");
    return;
  }
  const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
  let verb = (parts[0] ?? "").toLowerCase();
  let ref = parts[1];
  if (/^\d+$/.test(verb)) {
    ref = parts[0]; // `/cmd-log 3` presets the entry, then opens the action menu
    verb = "";
  }
  if (verb === "help") {
    ctx?.ui?.notify?.(CMD_LOG_USAGE, "info");
    return;
  }
  const rows = await collectRows(String(sessionId), 500);
  if (!rows.length) {
    ctx?.ui?.notify?.("cmd-log: no captured bash outputs in this session yet", "info");
    return;
  }

  if (verb === "list") {
    const limit = Math.max(1, Math.min(100, Number(ref ?? 20) || 20));
    const shown = rows.slice(0, limit);
    ctx?.ui?.notify?.(
      `cmd-log · ${shown.length} of ${rows.length} (newest first)\n${formatRowList(shown)}`,
      "info",
    );
    return;
  }

  if (!verb) {
    // Interactive browse: pick an entry, then an action. Non-TUI hosts get the
    // plain list instead (dialogs need TUI).
    if (ctx.mode !== "tui") {
      ctx?.ui?.notify?.(`cmd-log · ${rows.length} entries (newest first)\n${formatRowList(rows.slice(0, 20))}`, "info");
      return;
    }
    // `/cmd-log 3` presets the entry when it resolves: straight to its action menu.
    const preset = ref ? resolveRow(ref, rows) : undefined;
    let row = preset;
    if (!row) {
      const candidates = rows.slice(0, 30);
      const picked = await ctx.ui.select("cmd-log: pick an entry", candidates.map((candidate) => formatRowLabel(candidate)));
      if (!picked) return;
      row = candidates.find((candidate) => formatRowLabel(candidate) === picked);
      if (!row) return;
    }
    const action = await ctx.ui.select("cmd-log: action", ["Tail (follow)", "Open in editor", "Show paths"]);
    if (action === "Tail (follow)") return followRow(ctx, row);
    if (action === "Open in editor") return openRow(ctx, row);
    if (action === "Show paths") return pathRow(ctx, row);
    return;
  }

  const target = resolveRow(ref, rows);
  if (!target) {
    ctx?.ui?.notify?.(`cmd-log: no entry ${ref ? `#${ref}` : "(latest)"} — see /cmd-log list`, "warning");
    return;
  }
  if (verb === "tail") return followRow(ctx, target);
  if (verb === "open") return openRow(ctx, target);
  if (verb === "path") return pathRow(ctx, target);
  ctx?.ui?.notify?.(CMD_LOG_USAGE, "info");
}
