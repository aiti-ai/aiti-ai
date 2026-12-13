/**
 * aiti-cmd-log · pi-web viewer for the pi-cmd-log store.
 *
 * The pi-cmd-log plugin (pi-plugins/pi-cmd-log) records every bash tool call
 * under <pi agent dir>/cmd-logs:
 *   index/<sessionId>.jsonl   one JSON line per finalized bash call
 *   outputs/*.log            tee captures of `| tail` / `| head` streams and
 *                            persisted copies of pi's truncated-output files
 *
 * This extension is read-only over that store: a sidebar dock panel lists
 * sessions -> commands and shows the full output of one command.
 *
 * Directory resolution: PI_CMD_LOG_DIR wins, else agentDir()/cmd-logs. This
 * file is the single resolution point on the extension side (the plugin has
 * its own paths.ts with the same semantics).
 */
import { createReadStream, promises as fsp, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import archiver from "archiver";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { agentDir } from "@aiti-ai/ext-shared/paths";
import { BUILTIN_CAPTURE_COMMANDS, captureConfigPath, normalizeCommandList, readCaptureConfig } from "./vendor/pi-cmd-log/src/config.ts";

interface IndexEntry {
  ts?: string;
  sessionId?: string;
  sessionName?: string;
  cwd?: string;
  toolCallId?: string;
  command?: string;
  wrapped?: string;
  exitCode?: number | null;
  isError?: boolean;
  durationMs?: number;
  truncated?: boolean;
  teeLogs?: { path: string; bytes: number }[];
  piTempFile?: string;
  savedOutput?: string;
  outputPreview?: string;
}

const DEFAULT_WINDOW = 262144; // 256 KiB per output request
const MAX_WINDOW = 4 * 1024 * 1024;
const PLUGIN_DIR_NAME = "pi-cmd-log";
const PLUGIN_PKG_NAME = "@aiti-ai/pi-cmd-log";

function readJsonSafe(file: string): { name?: string; version?: string; disabled?: boolean; packages?: unknown[] } | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Plugin auto-register: installing THIS extension declares the pi-cmd-log
 * plugin in <agentDir>/settings.json packages (the official pi package
 * manager), pinned to the vendored version. Pi itself installs the package
 * and reconciles it on every session start — offline or unpublished versions
 * are skipped with a warning and retried, so sessions never break over the
 * plugin (pi's documented semantics). Nothing is declared without this
 * extension: the npm manifest entry ships auto:false.
 *
 * Rules:
 *   - no declaration yet          → add `npm:<pkg>@<version>` (idempotent)
 *   - an npm entry of ours        → follow the new pin (upgrade)
 *   - a non-npm entry (local path → user-managed dev copy) → leave untouched
 *   - our old materialized dir    → removed (prevents double registration)
 *   - opt-out                     → <configDir>/plugin-provision.json
 *                                   {"disabled":true} or AITI_CMD_LOG_NO_PLUGIN=1
 *
 * Already-running pi sessions keep their loaded set; the declaration joins
 * NEW sessions (next pi start / next agent session).
 */
function provisionPlugin(configDir: string, extDir: string): void {
  try {
    if (process.env.AITI_CMD_LOG_NO_PLUGIN === "1") return;
    const flag = readJsonSafe(join(configDir, "plugin-provision.json"));
    if (flag?.disabled === true) return;

    const pin = readJsonSafe(join(extDir, "vendor", PLUGIN_DIR_NAME, "package.json"));
    const version = pin?.version ?? "";
    if (!version) return;
    const settingsSource = `npm:${PLUGIN_PKG_NAME}@${version}`;

    const settingsFile = join(agentDir(), "settings.json");
    // settings.json is an open bag (packages, extensions, …): the narrow pin reader
    // above only types the fields it consumes.
    const settings = (readJsonSafe(settingsFile) ?? {}) as Record<string, unknown>;
    const packages: unknown[] = Array.isArray(settings.packages) ? settings.packages : [];
    const existing = packages.find((p) => typeof p === "string" && p.includes(PLUGIN_PKG_NAME));
    if (existing === settingsSource) return; // already declared at this pin
    const next = existing
      ? packages.map((p) => (p === existing ? settingsSource : p)) // follow our new pin
      : [...packages, settingsSource];
    const tmp = `${settingsFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...settings, packages: next }, null, 2)}\n`);
    renameSync(tmp, settingsFile);
    console.log(`[aiti-cmd-log] declared ${settingsSource} in settings.json packages — pi installs/reconciles it on session start`);

    // Drop our old materialized copy (pre-settings-mechanism installs): a dir
    // copy plus the settings package would register the plugin twice.
    const legacy = join(agentDir(), "extensions", PLUGIN_DIR_NAME);
    if (existsSync(legacy)) {
      try {
        const legacyPkg = readJsonSafe(join(legacy, "package.json"));
        if (legacyPkg?.name === PLUGIN_PKG_NAME) {
          rmSync(legacy, { recursive: true, force: true });
          console.log("[aiti-cmd-log] removed legacy materialized plugin dir (now managed via settings)");
        }
      } catch { /* inspect failure = leave it */ }
    }
  } catch (e) {
    console.warn("[aiti-cmd-log] plugin provisioning failed (non-fatal):", e instanceof Error ? e.message : e);
  }
}

function cmdLogsDir(): string {
  const env = process.env.PI_CMD_LOG_DIR?.trim();
  return env ? env : join(agentDir(), "cmd-logs");
}

function indexDir(): string {
  return join(cmdLogsDir(), "index");
}

/** Client-supplied session ids must stay a flat file name (no path traversal). */
function safeSessionId(value: string): string | null {
  if (!value || value.includes("/") || value.includes("\\") || value.includes("..")) return null;
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || null;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** Parse one session index; malformed/partial lines are skipped. */
async function readSessionIndex(sessionId: string): Promise<IndexEntry[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(join(indexDir(), `${sessionId}.jsonl`), "utf8");
  } catch {
    return [];
  }
  const entries: IndexEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed);
    } catch {
      /* crash-torn half line */
    }
  }
  return entries;
}

/**
 * Resolve one command's index entry. The given session is tried first; on a
 * miss every session index is scanned, because a toolCallId is globally unique
 * and the command may have run in another session (subagent child pi, a forked
 * or resumed session) while the chat row still shows the caller's session id.
 * When even the id is not found, the command text recovers the recorded ids
 * from the session transcript(s) (last resort).
 */
async function resolveEntry(sessionId: string, toolCallId: string, command?: string): Promise<IndexEntry | null> {
  const own = await readSessionIndex(sessionId);
  const hit = own.find((e) => e.toolCallId === toolCallId);
  if (hit) return hit;
  const byId = await entryById(toolCallId);
  if (byId) return byId;
  if (command) {
    for (const id of await findToolCallIdsByCommand(sessionId, command)) {
      if (id === toolCallId) continue;
      const recovered = await entryById(id);
      if (recovered) return recovered;
    }
  }
  return null;
}

/** One command's index entry in any session index. */
async function entryById(toolCallId: string): Promise<IndexEntry | null> {
  const names = await fsp.readdir(indexDir()).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const entries = await readSessionIndex(name.slice(0, -".jsonl".length));
    let hit: IndexEntry | undefined;
    for (const e of entries) if (e.toolCallId === toolCallId) hit = e; // last line wins
    if (hit) return hit;
  }
  return null;
}

/** Session transcript files for one session id (normally exactly one). */
async function sessionFilesOf(sessionId: string): Promise<string[]> {
  if (!/^[\w.-]+$/.test(sessionId)) return [];
  const root = join(agentDir(), "sessions");
  const suffix = `_${sessionId}.jsonl`;
  const out: string[] = [];
  for (const dir of await fsp.readdir(root).catch(() => [] as string[])) {
    const names = await fsp.readdir(join(root, dir)).catch(() => [] as string[]);
    for (const name of names) if (name.endsWith(suffix)) out.push(join(root, dir, name));
  }
  return out;
}

/** Subagent artifact transcripts whose run meta names this parent session. */
async function subagentTranscriptsOf(sessionId: string): Promise<string[]> {
  const root = join(agentDir(), "sessions");
  const out: string[] = [];
  for (const dir of await fsp.readdir(root).catch(() => [] as string[])) {
    const artifacts = join(root, dir, "subagent-artifacts");
    for (const name of await fsp.readdir(artifacts).catch(() => [] as string[])) {
      if (!name.endsWith("_meta.json")) continue;
      try {
        const meta = JSON.parse(await fsp.readFile(join(artifacts, name), "utf8")) as { parentSessionId?: unknown };
        if (String(meta?.parentSessionId ?? "") !== sessionId) continue;
        const transcript = join(artifacts, `${name.slice(0, -"_meta.json".length)}_transcript.jsonl`);
        if (await fsp.stat(transcript).then((s) => s.isFile()).catch(() => false)) out.push(transcript);
      } catch {
        /* unreadable meta: skip */
      }
    }
  }
  return out;
}

/** Append the bash toolCall ids of one parsed transcript entry matching the command. */
function collectToolCallIds(entry: unknown, command: string, out: string[]): void {
  const content = (entry as { message?: { content?: unknown } } | null)?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    const b = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: { command?: unknown } };
    if (b?.type !== "toolCall" || b?.name !== "bash") continue;
    if (String(b.arguments?.command ?? "") !== command) continue;
    if (typeof b.id === "string" && b.id) out.push(b.id);
  }
}

/** Stream one JSONL transcript and collect matching toolCall ids in file order. */
async function scanTranscript(file: string, command: string): Promise<string[]> {
  const ids: string[] = [];
  const input = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes("toolCall")) continue;
      try {
        collectToolCallIds(JSON.parse(line), command, ids);
      } catch {
        /* torn line */
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return ids;
}

/**
 * Recover the toolCall ids that ran a command, from the session transcript and
 * its subagent transcripts. Newest call first.
 */
async function findToolCallIdsByCommand(sessionId: string, command: string): Promise<string[]> {
  if (!sessionId || !command) return [];
  const files = [...(await sessionFilesOf(sessionId)), ...(await subagentTranscriptsOf(sessionId))];
  const ids: string[] = [];
  for (const file of files) {
    const found = await scanTranscript(file, command);
    for (let i = found.length - 1; i >= 0; i--) ids.push(found[i]);
  }
  return [...new Set(ids)];
}

async function listSessions() {
  const sessions: { id: string; name?: string; commands: number; lastTs?: string; bytes: number }[] = [];
  for (const name of await fsp.readdir(indexDir()).catch(() => [] as string[])) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -".jsonl".length);
    const entries = await readSessionIndex(id);
    if (!entries.length) continue;
    const st = await fsp.stat(join(indexDir(), name)).catch(() => null);
    // display name = the most recent non-empty sessionName recorded by the plugin
    let display: string | undefined;
    for (const e of entries) {
      const n = typeof e.sessionName === "string" ? e.sessionName.trim() : "";
      if (n) display = n;
    }
    sessions.push({
      id,
      name: display,
      commands: entries.length,
      lastTs: entries[entries.length - 1]?.ts,
      bytes: st?.size ?? 0,
    });
  }
  sessions.sort((a, b) => String(b.lastTs ?? "").localeCompare(String(a.lastTs ?? "")));
  return sessions;
}

/** Summarized command list: the long preview is shortened for the panel. */
async function listCommands(sessionId: string) {
  const entries = await readSessionIndex(sessionId);
  return entries.map((e, i) => ({
    index: i + 1,
    toolCallId: e.toolCallId,
    ts: e.ts,
    cwd: e.cwd,
    command: e.command,
    wrapped: e.wrapped,
    exitCode: e.exitCode,
    isError: e.isError,
    durationMs: e.durationMs,
    truncated: e.truncated,
    hasTee: Array.isArray(e.teeLogs) && e.teeLogs.length > 0,
    teeBytes: (e.teeLogs ?? []).reduce((sum, t) => sum + (t.bytes || 0), 0),
    savedOutput: e.savedOutput,
    preview: String(e.outputPreview ?? "").slice(0, 400),
  }));
}

/**
 * Windowed read across an ordered list of files: the concatenation is
 * virtual, so a 1 GB tee log never lands in memory whole. Each file read in
 * this window is also returned as its own segment, so a viewer can show the
 * captures separately instead of one merged stream.
 */
async function readWindow(paths: string[], offset: number, maxChars: number) {
  const parts: string[] = [];
  const segments: { path: string; bytes: number; start: number; content: string }[] = [];
  let skipped = offset;
  let budget = maxChars;
  let total = 0;
  const used: string[] = [];
  let readBytes = 0;
  for (const path of paths) {
    const st = await fsp.stat(path).catch(() => null);
    if (!st?.isFile()) continue;
    const size = st.size;
    total += size;
    if (skipped >= size) {
      skipped -= size;
      continue;
    }
    if (budget <= 0) continue;
    const start = skipped;
    skipped = 0;
    const length = Math.min(size - start, budget);
    const fh = await fsp.open(path, "r");
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, start);
      const content = buf.subarray(0, bytesRead).toString("utf8");
      parts.push(content);
      segments.push({ path, bytes: size, start, content });
      budget -= bytesRead;
      readBytes += bytesRead;
      used.push(path);
    } finally {
      await fh.close();
    }
  }
  return { content: parts.join(""), total, paths: used, segments, readBytes };
}

async function readOutput(sessionId: string, toolCallId: string, offset: number, maxChars: number, command?: string) {
  const entry = await resolveEntry(sessionId, toolCallId, command);
  if (!entry) return { ok: false as const, error: "entry not found" };

  const teePaths = (entry.teeLogs ?? []).map((t) => t.path);
  for (const [source, paths] of [
    ["tee", teePaths],
    ["pi-temp", [entry.savedOutput, entry.piTempFile].filter(Boolean) as string[]],
  ] as const) {
    if (!paths.length) continue;
    const existing: string[] = [];
    for (const p of paths) if (await fsp.stat(p).then((s) => s.isFile()).catch(() => false)) existing.push(p);
    if (!existing.length) continue;
    const win = await readWindow(existing, offset, maxChars);
    return {
      ok: true as const,
      source,
      content: win.content,
      segments: win.segments,
      total: win.total,
      offset,
      // Byte-accurate cursor: content.length counts characters, and a CJK /
      // emoji log would otherwise re-read overlapping windows forever.
      nextOffset: offset + win.readBytes < win.total ? offset + win.readBytes : null,
      entry: {
        toolCallId: entry.toolCallId,
        command: entry.command,
        wrapped: entry.wrapped,
        exitCode: entry.exitCode,
        isError: entry.isError,
        truncated: entry.truncated,
        ts: entry.ts,
        cwd: entry.cwd,
      },
    };
  }
  const preview = String(entry.outputPreview ?? "");
  const content = preview.slice(offset, offset + maxChars);
  return {
    ok: true as const,
    source: "preview",
    content,
    total: preview.length,
    offset,
    nextOffset: offset + content.length < preview.length ? offset + content.length : null,
    entry: {
      toolCallId: entry.toolCallId,
      command: entry.command,
      wrapped: entry.wrapped,
      exitCode: entry.exitCode,
      isError: entry.isError,
      truncated: entry.truncated,
      ts: entry.ts,
      cwd: entry.cwd,
    },
  };
}

export default {
  id: "aiti-cmd-log",
  name: "命令日志",
  description: "Browse the full output of past bash commands: what `| tail` / `| head` discarded and pi's truncated long output.",
  // App-center grouping (registry passes category/keywords into the manifest):
  // sessions & projects group, next to Open in Terminal.
  category: "session",
  keywords: ["command log", "命令日志", "bash", "full output", "log", "tail", "head"],
  icon: "icon.svg",
  client: "dist/aiti-cmd-log-client.mjs",
  clientDependsOn: ["aiti-float"],
  // Lazy: the panel never shows by default, so there is nothing to paint at boot.
  // The toolbar / composerTools static entries below render as placeholders; the
  // first click materializes the client (staticClickForwarder) and forwards the
  // onClick — the dock face then registers into the sidebar slot on demand.
  ui: {
    // Toolbar toggle = open/close the dock panel; also makes the extension a
    // bar-capable entry in the app-center pin grid (with icon).
    toolbar: [{ id: "aiti-cmd-log-open", label: "i18n:cl.toolbar.label", title: "i18n:cl.toolbar.title", icon: "icons/log.svg" }],
    composerTools: [{ id: "aiti-cmd-log-entry", label: "i18n:cl.toolbar.label", title: "i18n:cl.toolbar.title", icon: "icons/log.svg" }],
    // The dock face registers this slot from the client (lazy v2: nothing to
    // paint at boot) — the declaration tells the host the slot set up front.
    sidebarExplorerDock: [],
    i18n: {
      en: {
        "ext.displayName": "Command Log",
        "cl.dock.title": "Command log",
        "cl.toolbar.label": "Command log",
        "cl.toolbar.title": "Command log: full output of past bash calls (toggle the dock panel)",
        "cl.session": "Session",
        "cl.sessionPlaceholder": "Search sessions (name / id)…",
        "cl.sessionNoMatch": "No matching sessions",
        "cl.sessionClear": "Clear",
        "cl.empty": "No logged commands yet.",
        "cl.loading": "Loading…",
        "cl.output": "Output",
        "cl.loadMore": "Load more",
        "cl.tee": "tee capture",
        "cl.preview": "preview",
        "cl.truncated": "truncated",
        "cl.refresh": "Refresh",
        "cl.captureSettings": "Capture settings",
        "cl.captureBuiltin": "Builtin filters",
        "cl.captureExtra": "Custom filters",
        "cl.captureAdd": "Add",
        "cl.captureAddPlaceholder": "command name",
        "cl.captureSave": "Save",
        "cl.captureCancel": "Cancel",
        "cl.captureInvalid": "Invalid command name (letters, digits, . _ + - only)",
        "cl.captureHint": "Which commands get a tee before them (first filter of a pipeline). Saved to the pi-cmd-log config file; new pi sessions pick it up (running sessions keep their set).",
        "cl.win.title": "Full log",
        "cl.win.close": "Close window",
        "cl.full.following": "following (tail -f)",
        "cl.full.ended": "command ended · follow stopped",
        "cl.full.moreEarlier": "Load earlier",
        "cl.full.download": "Download the full log",
        "cl.full.sourceLive": "live tee capture",
        "cl.full.sourceIndex": "on-disk archive",
        "cl.full.sourceMemory": "memory rolling window (no disk copy)",
        "cl.full.apiMissing": "Full log not found — it may not have been captured (plugin absent, or the command was conservatively skipped), or it has been cleaned up",
      },
      "zh-CN": {
        "ext.displayName": "命令日志",
        "cl.dock.title": "命令日志",
        "cl.toolbar.label": "命令日志",
        "cl.toolbar.title": "命令日志：bash 命令全量输出（开关停靠面板）",
        "cl.session": "会话",
        "cl.sessionPlaceholder": "搜索会话（名称 / id）…",
        "cl.sessionNoMatch": "没有匹配的会话",
        "cl.sessionClear": "清除",
        "cl.empty": "还没有记录的命令。",
        "cl.loading": "加载中…",
        "cl.output": "输出",
        "cl.loadMore": "加载更多",
        "cl.tee": "tee 全量",
        "cl.preview": "预览",
        "cl.truncated": "已截断",
        "cl.refresh": "刷新",
        "cl.captureSettings": "捕获设置",
        "cl.captureBuiltin": "内置过滤命令",
        "cl.captureExtra": "自定义过滤命令",
        "cl.captureAdd": "添加",
        "cl.captureAddPlaceholder": "命令名",
        "cl.captureSave": "保存",
        "cl.captureCancel": "取消",
        "cl.captureInvalid": "命令名非法（仅限字母、数字、. _ + -）",
        "cl.captureHint": "哪些命令前会插 tee（每条管道的第一个过滤命令）。保存到 pi-cmd-log 配置文件；新 pi 会话生效（运行中的会话保持原集合）。",
        "cl.win.title": "完整日志",
        "cl.win.close": "关闭窗口",
        "cl.full.following": "跟随中（tail -f）",
        "cl.full.ended": "命令已结束 · 跟随停止",
        "cl.full.moreEarlier": "加载较早内容",
        "cl.full.download": "下载完整日志",
        "cl.full.sourceLive": "tee 实时捕获",
        "cl.full.sourceIndex": "磁盘存档",
        "cl.full.sourceMemory": "内存滚动窗（无磁盘全量）",
        "cl.full.apiMissing": "未找到完整日志：可能当时未捕获（插件未装或命令被保守跳过），或已过保留期被清理",
      },
    },
  },
  server: {
    startup(ctx: any) {
      try {
        provisionPlugin(String(ctx?.configDir ?? ""), dirname(fileURLToPath(import.meta.url)));
      } catch { /* provisioning is best effort */ }
    },
    async api(req: Request, ctx: any): Promise<Response> {
      const p: string[] = ctx?.path ?? [];
      const params: URLSearchParams = ctx?.searchParams ?? new URL(req.url).searchParams;
      // GET-only surface, except the capture-command settings write.
      if (req.method !== "GET" && !(p[0] === "capture-commands" && req.method === "POST")) return json({ ok: false, error: "method not allowed" }, 405);

      // GET /download?session&toolCallId → the whole recorded output as an
      // attachment: tee captures → persisted copies → pi temp file, streamed
      // (never fully buffered); entries with nothing on disk fall back to the
      // stored preview text so the button always yields something.
      if (p[0] === "download") {
        const session = safeSessionId(params.get("session") ?? "");
        const toolCallId = params.get("toolCallId") ?? "";
        if (!session || !toolCallId) return json({ ok: false, error: "session and toolCallId required" }, 400);
        const entry = await resolveEntry(session, toolCallId, params.get("cmd") ?? undefined);
        if (!entry) return json({ ok: false, error: "entry not found" }, 404);
        const paths: string[] = [];
        for (const t of entry.teeLogs ?? []) if (t.path && existsSync(t.path)) paths.push(t.path);
        if (entry.savedOutput && existsSync(entry.savedOutput)) paths.push(entry.savedOutput);
        else if (entry.piTempFile && existsSync(entry.piTempFile)) paths.push(entry.piTempFile);
        const safeId = toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60);
        const headers = { "cache-control": "no-store" };

        // Everything downloads as a zip (streamed by archiver — no memory
        // ceiling): ordered entries for multi-capture commands, and the stored
        // preview text as a fallback entry when nothing landed on disk.
        const archive = archiver("zip", { zlib: { level: 6 } });
        if (paths.length) {
          for (const [i, path] of paths.entries()) {
            archive.append(createReadStream(path), { name: `${i + 1}-${basename(path)}` });
          }
        } else {
          archive.append(Buffer.from(String(entry.outputPreview ?? "")), { name: "output-preview.log" });
        }
        void archive.finalize();
        // archiver is a Readable-compatible stream; toWeb typing resolves via @types/node
        const passthrough = new PassThrough();
        archive.pipe(passthrough);
        return new Response(passthrough as unknown as BodyInit, {
          headers: {
            ...headers,
            "content-type": "application/zip",
            "content-disposition": `attachment; filename="cmdlog-${safeId}.zip"`,
          },
        });
      }

      if (p.length === 0 || p[0] === "sessions") {
        return json({ ok: true, dir: cmdLogsDir(), sessions: await listSessions() });
      }
      if (p[0] === "commands") {
        const session = safeSessionId(params.get("session") ?? "");
        if (!session) return json({ ok: false, error: "session required" }, 400);
        return json({ ok: true, commands: await listCommands(session) });
      }
      // ---------- capture-command configuration (managed by the dock settings card) ----------
      // The pi-cmd-log plugin reads this file once per process; a write here affects
      // NEW pi sessions only (no watch, by design).
      if (p[0] === "capture-commands") {
        const file = captureConfigPath();
        if (req.method === "POST") {
          const body = await req.json().catch(() => null) as { extraCommands?: unknown; disabledCommands?: unknown } | null;
          if (!body || typeof body !== "object") return json({ ok: false, error: "invalid body" }, 400);
          const next = {
            extraCommands: normalizeCommandList(body.extraCommands),
            disabledCommands: normalizeCommandList(body.disabledCommands),
          };
          try {
            const tmp = `${file}.${process.pid}.tmp`;
            writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
            renameSync(tmp, file);
          } catch (e) {
            return json({ ok: false, error: String((e as Error)?.message ?? e) }, 500);
          }
        }
        const cfg = readCaptureConfig();
        const disabled = new Set(cfg.disabledCommands);
        return json({
          ok: true,
          path: file,
          builtin: [...BUILTIN_CAPTURE_COMMANDS],
          extra: cfg.extraCommands,
          disabled: cfg.disabledCommands,
          effective: [...BUILTIN_CAPTURE_COMMANDS, ...cfg.extraCommands].filter((name) => !disabled.has(name)),
        });
      }
      if (p[0] === "output") {
        const session = safeSessionId(params.get("session") ?? "");
        const toolCallId = params.get("toolCallId") ?? "";
        if (!session || !toolCallId) return json({ ok: false, error: "session and toolCallId required" }, 400);
        const offset = Math.max(0, Number(params.get("offset") ?? 0) || 0);
        const maxChars = Math.min(MAX_WINDOW, Math.max(1024, Number(params.get("maxChars") ?? DEFAULT_WINDOW) || DEFAULT_WINDOW));
        const result = await readOutput(session, toolCallId, offset, maxChars, params.get("cmd") ?? undefined);
        return json(result, result.ok ? 200 : 404);
      }
      return json({ ok: false, error: "not found" }, 404);
    },
  },
};
