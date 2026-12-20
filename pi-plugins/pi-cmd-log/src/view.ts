/**
 * pi-cmd-log human channel helpers.
 *
 * Pure functions shared by the cmd_log_list tool and the /cmd-log TUI command:
 * merged newest-first rows, log path resolution, and a binary-safe tail
 * renderer for the follow view. No pi API and no TUI here, so everything is
 * unit-testable; only index.ts touches ctx.ui.
 */
import { promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { readIndex, readLiveEntries, type CmdLogEntry, type LiveEntry } from "./store.ts";

export interface LogPathRef {
  path: string;
  bytes?: number;
  /** Where a redirect copy came from (`/dev/null`, the original file path). */
  source?: string;
  kind: "tee" | "redirect" | "saved" | "pi-temp";
}

export interface LogRow {
  /** 1-based position in the session index (append order) for finished rows; null while running. */
  index: number | null;
  running: boolean;
  ts: string;
  toolCallId: string;
  command: string;
  exitCode: number | null;
  durationMs?: number;
  logs: LogPathRef[];
  outputPreview?: string;
}

/** One display row per finished bash call (index-file order → stable #N). */
function rowFromEntry(entry: CmdLogEntry, index: number): LogRow {
  const logs: LogPathRef[] = [
    ...(entry.teeLogs ?? []).map((tee) => ({ path: tee.path, bytes: tee.bytes, kind: "tee" as const })),
    ...(entry.redirectLogs ?? []).map((log) => ({
      path: log.path,
      bytes: log.bytes,
      source: log.source,
      kind: "redirect" as const,
    })),
  ];
  if (entry.savedOutput) logs.push({ path: entry.savedOutput, kind: "saved" });
  else if (entry.piTempFile) logs.push({ path: entry.piTempFile, kind: "pi-temp" });
  return {
    index,
    running: false,
    ts: String(entry.ts ?? ""),
    toolCallId: String(entry.toolCallId ?? ""),
    command: String(entry.command ?? ""),
    exitCode: entry.exitCode ?? null,
    durationMs: entry.durationMs,
    logs,
    outputPreview: entry.outputPreview,
  };
}

/** One display row per in-flight bash call (live registry). */
function rowFromLive(live: LiveEntry): LogRow {
  return {
    index: null,
    running: true,
    ts: String(live.ts ?? ""),
    toolCallId: String(live.toolCallId ?? ""),
    command: String(live.command ?? ""),
    exitCode: null,
    logs: [
      ...(live.teePaths ?? []).map((path) => ({ path, kind: "tee" as const })),
      ...(live.redirectPaths ?? []).map((path) => ({ path, kind: "redirect" as const })),
    ],
  };
}

/**
 * Merged finished + running rows, newest first. Finished rows keep their
 * index-file position as a stable #N (the same numbers cmd_log_list prints);
 * running rows carry index null and surface as `running` in the list.
 */
export async function collectRows(sessionId: string, limit = 50): Promise<LogRow[]> {
  const entries = await readIndex(sessionId);
  const indexed = new Set(entries.map((entry) => String(entry.toolCallId)));
  const running = (await readLiveEntries(sessionId)).filter((live) => !indexed.has(String(live.toolCallId)));
  const rows = [
    ...entries.map((entry, i) => rowFromEntry(entry, i + 1)),
    ...running.map((live) => rowFromLive(live)),
  ].sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return rows.slice(0, Math.max(1, limit));
}

const oneLine = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();

function durationText(row: LogRow): string {
  return typeof row.durationMs === "number" ? `${(row.durationMs / 1000).toFixed(1)}s` : "";
}

/** Compact human label for select dialogs and lists. */
export function formatRowLabel(row: LogRow): string {
  const status = row.running ? "running" : `exit ${row.exitCode ?? "?"}`;
  const duration = durationText(row);
  const head = `${row.index !== null ? `#${row.index}` : "·"} ${status}${duration ? ` ${duration}` : ""}`;
  return `${head}  ${oneLine(row.command).slice(0, 90)}`;
}

/** Plain-text list (cmd-log list / fallbacks). */
export function formatRowList(rows: LogRow[]): string {
  return rows.map((row) => formatRowLabel(row)).join("\n");
}

/**
 * Resolve a `/cmd-log tail|open|path <ref>` argument: undefined/`latest` → the
 * newest row; a number → the finished row with that stable index.
 */
export function resolveRow(ref: string | undefined, rows: LogRow[]): LogRow | undefined {
  const trimmed = (ref ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === "latest" || trimmed === "last") return rows[0];
  const n = Number(trimmed);
  if (Number.isInteger(n) && n > 0) return rows.find((row) => row.index === n);
  return undefined;
}

/** Log files of one row in action priority (tee > saved > pi-temp > redirect). */
export function orderedLogs(row: LogRow): LogPathRef[] {
  const rank = { tee: 0, saved: 1, "pi-temp": 2, redirect: 3 } as const;
  return row.logs
    .slice()
    .sort((a, b) => rank[a.kind] - rank[b.kind])
    .filter((log) => log.path);
}

// ── tail view ───────────────────────────────────────────────────────────────

/** Read cap for the follow view; a 100 MiB capture must not flood the TUI. */
export const TAIL_VIEW_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Display-safe text: strip ANSI escapes, make other C0 controls and invalid
 * UTF-8 artifacts visible instead of letting them mangle TUI rendering.
 * Binary captures stay inspectable (as \xNN escapes) rather than corrupting
 * the terminal.
 */
export function displaySafe(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "") // OSC (titles etc.)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI (colors, cursor moves)
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .replace(/[\uD800-\uDFFF]/g, "?");
}

export interface TailView {
  text: string;
  totalBytes: number;
  /** True when the read window cut off the head of the file. */
  truncated: boolean;
}

/** Fill `buffer` from `position` (one read() may return less); returns the bytes read. */
async function readFully(handle: FileHandle, buffer: Buffer, position: number): Promise<number> {
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await handle.read(buffer, done, buffer.length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return done;
}

/** Last window of a log file, binary-safe for terminal display. */
export async function readTailView(path: string, maxBytes = TAIL_VIEW_MAX_BYTES): Promise<TailView> {
  const stat = await fsp.stat(path);
  const start = Math.max(0, stat.size - maxBytes);
  const handle = await fsp.open(path, "r");
  try {
    const buffer = Buffer.alloc(stat.size - start);
    const bytes = await readFully(handle, buffer, start);
    return {
      text: displaySafe(buffer.subarray(0, bytes).toString("utf8")),
      totalBytes: stat.size,
      truncated: start > 0,
    };
  } finally {
    await handle.close();
  }
}

/** Approximate width clip (codepoint-aware); display text has no ANSI left. */
export function clipToWidth(line: string, width: number): string {
  if (width <= 0) return "";
  const chars = Array.from(line);
  return chars.length <= width ? line : chars.slice(0, Math.max(0, width - 1)).join("") + "…";
}

export interface TailRenderOpts {
  width: number;
  /** Visible body lines (header/footer excluded). */
  viewport: number;
  /** Lines scrolled back from the end (0 = follow the tail). */
  offset: number;
}

/** Render the tail window: padded body lines plus scroll position marker. */
export function tailLines(view: TailView, opts: TailRenderOpts): { lines: string[]; atEnd: boolean } {
  const all = view.text.split("\n");
  if (all.length && all[all.length - 1] === "") all.pop();
  const offset = Math.max(0, Math.min(opts.offset, all.length));
  const end = all.length - offset;
  const start = Math.max(0, end - opts.viewport);
  const body = all.slice(start, end).map((line) => clipToWidth(line, opts.width));
  while (body.length < opts.viewport) body.unshift("");
  return { lines: body, atEnd: offset === 0 };
}

/** Content for "open in editor": newest bytes up to the cap, with a note line. */
export async function editorContent(path: string, maxBytes = TAIL_VIEW_MAX_BYTES): Promise<string> {
  const stat = await fsp.stat(path);
  const start = Math.max(0, stat.size - maxBytes);
  const handle = await fsp.open(path, "r");
  try {
    const buffer = Buffer.alloc(stat.size - start);
    const bytes = await readFully(handle, buffer, start);
    const note = start > 0
      ? `# [pi-cmd-log] showing the last ${maxBytes} bytes of ${stat.size} — open ${path} in a shell for the full file\n`
      : "";
    return note + buffer.subarray(0, bytes).toString("utf8");
  } finally {
    await handle.close();
  }
}
