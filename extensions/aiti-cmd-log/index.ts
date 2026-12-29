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
 * Directory resolution: PI_CMD_LOG_DIR wins, else agentDir()/cmd-logs; it lives
 * in lookup.ts together with the cross-session / command-text resolution (the
 * plugin has its own paths.ts with the same semantics).
 */
import { createReadStream, promises as fsp, existsSync, renameSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { Readable } from "node:stream";
import archiver from "archiver";
import { PassThrough } from "node:stream";
import { BUILTIN_CAPTURE_COMMANDS, captureConfigPath, normalizeCommandList, readCaptureConfig } from "@aiti-ai/pi-cmd-log/src/config.ts";
import { cmdLogsDir, indexDir, readIndexTail, readSessionIndex, resolveEntry, type IndexEntry } from "./lookup.ts";
import { createFollowManager, type FollowManager } from "./follow.ts";
import { DEFAULT_LONG_MS, DEFAULT_RECENT_LIMIT, LONG_MS_ENV, RECENT_LIMIT_ENV, lookupTiming, resolveLongMs, resolveRecentLimit, saveLongMs, saveRecentLimit } from "./timing.ts";

const DEFAULT_WINDOW = 262144; // 256 KiB per output request
const MAX_WINDOW = 4 * 1024 * 1024;
/** Live follow pump for the follow window (created in startup, closed on shutdown). */
let followManager: FollowManager | null = null;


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


async function listSessions() {
  const names = (await fsp.readdir(indexDir()).catch(() => [] as string[])).filter((n) => n.endsWith(".jsonl"));
  // The picker shows a session's name and last activity, not its command list:
  // read just the tail of each index file instead of parsing all 84MB through
  // readSessionIndex (hundreds of files, seconds of JSON.parse for three values).
  const rows = await mapLimit(names, 16, async (name) => {
    const id = name.slice(0, -".jsonl".length);
    const file = join(indexDir(), name);
    const st = await fsp.stat(file).catch(() => null);
    if (!st || !st.size) return null;
    const tail = await readIndexTail(file, st.size);
    if (!tail) return null;
    return { id, name: tail.name, lastTs: tail.ts, bytes: st.size };
  });
  const sessions = rows.filter((r): r is NonNullable<typeof r> => r != null);
  sessions.sort((a, b) => String(b.lastTs ?? "").localeCompare(String(a.lastTs ?? "")));
  return sessions;
}

/** Concurrency-bounded map: the store holds hundreds of index files. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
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
    hasRedirect: Array.isArray(e.redirectLogs) && e.redirectLogs.length > 0,
    redirectBytes: (e.redirectLogs ?? []).reduce((sum, r) => sum + (r.bytes || 0), 0),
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
  const allPaths: string[] = [];
  const offsets: Record<string, number> = {};
  let readBytes = 0;
  for (const path of paths) {
    const st = await fsp.stat(path).catch(() => null);
    if (!st?.isFile()) continue;
    const size = st.size;
    total += size;
    allPaths.push(path);
    offsets[path] = size;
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
  return { content: parts.join(""), total, paths: allPaths, offsets, segments, readBytes };
}

async function readOutput(sessionId: string, toolCallId: string, offset: number, maxChars: number, command?: string) {
  const entry = await resolveEntry(sessionId, toolCallId, command);
  if (!entry) return { ok: false as const, error: "entry not found" };

  const teePaths = (entry.teeLogs ?? []).map((t) => t.path);
  for (const [source, paths] of [
    ["tee", teePaths],
    ["redirect", (entry.redirectLogs ?? []).map((r) => r.path)],
    ["pi-temp", [entry.savedOutput, entry.piTempFile].filter(Boolean) as string[]],
  ] as const) {
    if (!paths.length) continue;
    const existing: string[] = [];
    for (const p of paths) if (await fsp.stat(p).then((s) => s.isFile()).catch(() => false)) existing.push(p);
    if (!existing.length) continue;
    const win = await readWindow(existing, offset, maxChars);
    // Name a persisted redirect copy by the file the command wrote: the copy's
    // own name is an implementation detail.
    const redirectSource = new Map((entry.redirectLogs ?? []).map((r) => [r.path, r.source]));
    return {
      ok: true as const,
      source,
      content: win.content,
      paths: win.paths,
      offsets: win.offsets,
      segments: win.segments.map((seg) => (redirectSource.has(seg.path) ? { ...seg, source: redirectSource.get(seg.path) } : seg)),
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
    clientImmediately: false,
    // Toolbar toggle = open/close the dock panel; also makes the extension a
    // bar-capable entry in the app-center pin grid (with icon).
    toolbar: [{ id: "aiti-cmd-log-open", label: "i18n:cl.toolbar.label", title: "i18n:cl.toolbar.title", icon: "icons/log.svg" }],
    composerTools: [{ id: "aiti-cmd-log-entry", label: "i18n:cl.toolbar.label", title: "i18n:cl.toolbar.title", icon: "icons/log.svg" }],
    // The dock face registers this slot from the client (lazy v2: nothing to
    // paint at boot) — the declaration tells the host the slot set up front.
    sidebarExplorerDock: [],
    // Chat tool-call action row (Log / download / estimate). Must stay NON-EMPTY in
    // the manifest: the server only exposes non-empty slot arrays, and the interactive
    // toolCallActions slot uses this declaration to materialize the client on the
    // first expanded tool card (the static item itself is never rendered).
    toolCallActions: [{ id: "bash-log-actions", label: "i18n:cl.log.button" }],
    // Follow view docked in the right panel (registered by the client when docked).
    rightFileDock: [],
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
        "cl.redirect": "redirect capture",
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
        "cl.win.dock": "Dock to the right panel",
        "cl.win.float": "Float as a window",
        "cl.win.close": "Close window",
        "cl.full.following": "following (tail -f)",
        "cl.full.noFollow": "no disk log to follow",
        "cl.full.ended": "command ended · follow stopped",
        "cl.full.moreEarlier": "Load earlier",
        "cl.full.first": "First",
        "cl.full.last": "Last",
        "cl.full.firstTip": "Jump to the very beginning",
        "cl.full.lastTip": "Jump to the newest output",
        "cl.full.download": "Download the full log",
        "cl.log.button": "Log",
        "cl.log.open": "Open the full output",
        "cl.full.at": "@ to session",
        "cl.full.atTip": "Mention the log file in the composer (with a line range when known)",
        "cl.full.sourceLive": "live tee capture",
        "cl.full.sourceIndex": "on-disk archive",
        "cl.full.sourceMemory": "memory rolling window (no disk copy)",
        "cl.full.apiMissing": "Full log not found — it may not have been captured (plugin absent, or the command was conservatively skipped), or it has been cleaned up",
        "cl.timing.title": "Duration estimate",
        "cl.timing.action": "Est",
        "cl.timing.actionTip": "Run history and expected finish time",
        "cl.timing.cwd": "cwd",
        "cl.timing.refresh": "Refresh",
        "cl.timing.loading": "Loading…",
        "cl.timing.elapsed": "Elapsed",
        "cl.timing.running": "running",
        "cl.timing.estimate": "Estimated total",
        "cl.timing.avgPlus": "success average {avg} + 20%, capped at {max}",
        "cl.timing.noSuccess": "No successful run yet",
        "cl.timing.expectedEnd": "Expected finish",
        "cl.timing.remaining": "remaining {time}",
        "cl.timing.overdue": "over estimate by {time}",
        "cl.timing.settled": "Finished",
        "cl.timing.scope": "Scope",
        "cl.timing.scopeCwd": "this directory",
        "cl.timing.scopeGlobal": "all directories (no run in this directory)",
        "cl.timing.runs": "Runs",
        "cl.timing.success": "Success",
        "cl.timing.failure": "Failure",
        "cl.timing.shortest": "Shortest",
        "cl.timing.longest": "Longest",
        "cl.timing.average": "Average",
        "cl.timing.total": "Total",
        "cl.timing.globalRef": "All directories: {count} runs · success average {avg}",
        "cl.timing.recent": "Recent runs",
        "cl.timing.failed": "failed",
        "cl.timing.empty": "No run at or above {sec}s recorded yet.",
        "cl.timing.emptyHint": "The threshold can be changed in the command log settings.",
        "cl.timing.hint": "Only runs at or above the threshold are counted; failures are aggregated separately and never enter the average.",
        "cl.timing.settings": "Long-command timing",
        "cl.timing.thresholdShort": "Count runs ≥",
        "cl.timing.recentShort": "Keep recent",
        "cl.timing.records": "records",
        "cl.timing.recentHint": "FIFO: the oldest runs drop first once the cap is reached.",
        "cl.timing.recentEnvOverride": "Overridden by AITI_CMD_LOG_RECENT_LIMIT",
        "cl.timing.invalidRecent": "Enter 0-100 recent records",
        "cl.timing.seconds": "seconds",
        "cl.timing.save": "Save",
        "cl.timing.saved": "Saved",
        "cl.timing.invalid": "Enter a non-negative number of seconds",
        "cl.timing.envOverride": "Overridden by AITI_CMD_LOG_LONG_MS",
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
        "cl.redirect": "重定向捕获",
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
        "cl.win.dock": "停靠到右侧面板",
        "cl.win.float": "浮动为窗口",
        "cl.win.close": "关闭窗口",
        "cl.full.following": "跟随中（tail -f）",
        "cl.full.noFollow": "无磁盘日志可跟随",
        "cl.full.ended": "命令已结束 · 跟随停止",
        "cl.full.moreEarlier": "加载较早内容",
        "cl.full.first": "最前",
        "cl.full.last": "最后",
        "cl.full.firstTip": "跳到最前面",
        "cl.full.lastTip": "跳到最后面",
        "cl.full.download": "下载完整日志",
        "cl.log.button": "日志",
        "cl.log.open": "打开完整输出",
        "cl.full.at": "@ 到会话",
        "cl.full.atTip": "在输入框引用日志文件（已知行号时带行范围）",
        "cl.full.sourceLive": "tee 实时捕获",
        "cl.full.sourceIndex": "磁盘存档",
        "cl.full.sourceMemory": "内存滚动窗（无磁盘全量）",
        "cl.full.apiMissing": "未找到完整日志：可能当时未捕获（插件未装或命令被保守跳过），或已过保留期被清理",
        "cl.timing.title": "预估时长",
        "cl.timing.action": "预估",
        "cl.timing.actionTip": "运行历史与预计结束时间",
        "cl.timing.cwd": "工作目录",
        "cl.timing.refresh": "刷新",
        "cl.timing.loading": "加载中…",
        "cl.timing.elapsed": "已运行",
        "cl.timing.running": "运行中",
        "cl.timing.estimate": "预计总时长",
        "cl.timing.avgPlus": "成功平均 {avg} + 20%，封顶 {max}",
        "cl.timing.noSuccess": "还没有成功运行记录",
        "cl.timing.expectedEnd": "预计结束",
        "cl.timing.remaining": "剩余 {time}",
        "cl.timing.overdue": "已超预估 {time}",
        "cl.timing.settled": "已结束",
        "cl.timing.scope": "统计范围",
        "cl.timing.scopeCwd": "当前目录",
        "cl.timing.scopeGlobal": "全部目录（当前目录无记录）",
        "cl.timing.runs": "次数",
        "cl.timing.success": "成功",
        "cl.timing.failure": "失败",
        "cl.timing.shortest": "最短",
        "cl.timing.longest": "最长",
        "cl.timing.average": "平均",
        "cl.timing.total": "总时长",
        "cl.timing.globalRef": "全部目录：{count} 次 · 成功平均 {avg}",
        "cl.timing.recent": "最近运行",
        "cl.timing.failed": "失败",
        "cl.timing.empty": "还没有 ≥ {sec}s 的运行记录。",
        "cl.timing.emptyHint": "可在命令日志设置里调整阈值。",
        "cl.timing.hint": "只统计达到阈值的运行；失败单独聚合，绝不进入平均时长。",
        "cl.timing.settings": "长命令耗时",
        "cl.timing.thresholdShort": "统计 ≥",
        "cl.timing.recentShort": "保留最近",
        "cl.timing.records": "条记录",
        "cl.timing.recentHint": "先进先出：超过上限后丢弃最旧的记录。",
        "cl.timing.recentEnvOverride": "已被环境变量 AITI_CMD_LOG_RECENT_LIMIT 覆盖",
        "cl.timing.invalidRecent": "请输入 0-100 的最近记录条数",
        "cl.timing.seconds": "秒",
        "cl.timing.save": "保存",
        "cl.timing.saved": "已保存",
        "cl.timing.invalid": "请输入非负的秒数",
        "cl.timing.envOverride": "已被环境变量 AITI_CMD_LOG_LONG_MS 覆盖",
      },
    },
  },
  server: {
    startup(ctx: any) {
      // Follow pump: this instance owns the watchers, so the window follows a
      // command no matter which process runs the agent (detached) or which
      // pi-web instance serves the page (shared files).
      try {
        followManager = createFollowManager((topic, data) => {
          const svc = (ctx?.services as { get?: (n: string) => { publish?: (t: string, d: Record<string, unknown>) => void } | undefined } | undefined);
          (svc?.get?.("aiti-event-bus.publish-local") ?? svc?.get?.("aiti-event-bus.publish"))?.publish?.(topic, data);
        });
      } catch { followManager = null; }
    },
    shutdown() {
      try { followManager?.stopAll(); } catch { /* ignore */ }
      followManager = null;
    },
    async api(req: Request, ctx: any): Promise<Response> {
      const p: string[] = ctx?.path ?? [];
      const params: URLSearchParams = ctx?.searchParams ?? new URL(req.url).searchParams;
      // GET-only surface, except the capture-command settings write and the
      // follow subscribe/unsubscribe of the follow window.
      const postAllowed = req.method === "POST" && ["capture-commands", "follow", "unfollow", "timing"].includes(p[0]);
      if (req.method !== "GET" && !postAllowed) return json({ ok: false, error: "method not allowed" }, 405);

      // POST /follow {session,toolCallId,cmd} → watch this command's on-disk
      // sources and publish increments on cmd-<id>; /unfollow stops it.
      if (p[0] === "follow" && req.method === "POST") {
        const body = await req.json().catch(() => null) as { session?: unknown; toolCallId?: unknown } | null;
        // session is optional: a running command resolves from the live registry
        // by toolCallId alone (the follow window opened off the running list).
        const session = typeof body?.session === "string" && body.session ? safeSessionId(body.session) : "";
        const toolCallId = typeof body?.toolCallId === "string" ? body.toolCallId : "";
        if (session === null || !toolCallId) return json({ ok: false, error: "toolCallId required" }, 400);
        if (!followManager) return json({ ok: false, error: "follow unavailable" }, 503);
        const result = await followManager.start({ session, toolCallId });
        return json({ ok: true, ...result });
      }
      if (p[0] === "unfollow" && req.method === "POST") {
        const body = await req.json().catch(() => null) as { toolCallId?: unknown } | null;
        const toolCallId = typeof body?.toolCallId === "string" ? body.toolCallId : "";
        if (!toolCallId) return json({ ok: false, error: "toolCallId required" }, 400);
        followManager?.stop(toolCallId);
        return json({ ok: true });
      }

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
        for (const r of entry.redirectLogs ?? []) if (r.path && existsSync(r.path)) paths.push(r.path);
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
            // Keep the cause in the server log; the client only gets a stable code
            // (raw error messages can carry paths or stack details).
            console.error("[aiti-cmd-log] capture config write failed:", e);
            return json({ ok: false, error: "write-failed" }, 500);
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
      // ---------- long-command timing (chat card estimate + dock settings card) ----------
      // POST /timing {cmd,cwd} → long-run stats for that command; GET/POST
      // /timing/config → the 20s threshold (env > timing.json > default).
      if (p[0] === "timing") {
        const configDir = String(ctx?.configDir ?? "");
        if (p[1] === "config") {
          const defaults = { defaultMs: DEFAULT_LONG_MS, defaultRecentLimit: DEFAULT_RECENT_LIMIT, envVar: LONG_MS_ENV, recentEnvVar: RECENT_LIMIT_ENV };
          if (req.method === "POST") {
            const body = await req.json().catch(() => null) as { longMs?: unknown; recentLimit?: unknown } | null;
            try {
              const saved = {
                ...(body?.longMs !== undefined ? saveLongMs(configDir, body.longMs) : resolveLongMs(configDir)),
                ...(body?.recentLimit !== undefined ? saveRecentLimit(configDir, body.recentLimit) : resolveRecentLimit(configDir)),
              };
              return json({ ok: true, ...saved, ...defaults });
            } catch {
              return json({ ok: false, error: "invalid-timing-value" }, 400);
            }
          }
          return json({ ok: true, ...resolveLongMs(configDir), ...resolveRecentLimit(configDir), ...defaults });
        }
        if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
        const body = await req.json().catch(() => null) as { cmd?: unknown; cwd?: unknown; toolCallId?: unknown } | null;
        const command = typeof body?.cmd === "string" ? body.cmd : "";
        if (!command.trim()) return json({ ok: false, error: "cmd required" }, 400);
        const cwd = typeof body?.cwd === "string" ? body.cwd : undefined;
        const toolCallId = typeof body?.toolCallId === "string" ? body.toolCallId : undefined;
        return json({ ok: true, ...(await lookupTiming({ configDir, cwd, command, toolCallId })) });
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
