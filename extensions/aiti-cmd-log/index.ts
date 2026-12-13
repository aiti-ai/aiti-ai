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
import { promises as fsp, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "@aiti-ai/ext-shared/paths";

interface IndexEntry {
  ts?: string;
  sessionId?: string;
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

function readJsonSafe(file: string): { name?: string; version?: string; disabled?: boolean } | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function semverCompare(a: string, b: string): number {
  const pa = String(a || "0").split(".").map((n) => Number(n) || 0);
  const pb = String(b || "0").split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * Plugin auto-register: installing THIS extension provisions the pi-cmd-log
 * plugin (vendored under vendor/pi-cmd-log) into <agentDir>/extensions/, where
 * every pi session (TUI and pi-web RPC subprocess) auto-discovers it. Nothing
 * is installed without this extension: the npm manifest entry ships auto:false.
 *
 * Rules:
 *   - absent          → materialize (plugin tree + node_modules/unbash from
 *                       the committed flat vendor/unbash copy)
 *   - ours (@aiti-ai) → upgrade in place when the vendor copy is newer
 *   - foreign/unknown → leave untouched, log once
 *   - opt-out         → <configDir>/plugin-provision.json {"disabled":true}
 *                       or AITI_CMD_LOG_NO_PLUGIN=1
 *
 * Already-running pi sessions keep their loaded set; the plugin joins NEW
 * sessions (next pi start / next agent session).
 */
function provisionPlugin(configDir: string, extDir: string): void {
  try {
    if (process.env.AITI_CMD_LOG_NO_PLUGIN === "1") return;
    const flag = readJsonSafe(join(configDir, "plugin-provision.json"));
    if (flag?.disabled === true) return;

    const vendorPlugin = join(extDir, "vendor", PLUGIN_DIR_NAME);
    const vendorUnbash = join(extDir, "vendor", "unbash");
    const vendorVersion = readJsonSafe(join(vendorPlugin, "package.json"))?.version ?? "";
    if (!vendorVersion) return;

    const dest = join(agentDir(), "extensions", PLUGIN_DIR_NAME);
    const parent = join(agentDir(), "extensions");
    if (existsSync(dest)) {
      const installed = readJsonSafe(join(dest, "package.json"));
      if (installed?.name !== PLUGIN_PKG_NAME) {
        console.log(`[aiti-cmd-log] ${dest} exists and is not ours — leaving it alone`);
        return;
      }
      if (semverCompare(vendorVersion, installed.version ?? "0") <= 0) return; // up to date
    }

    // Materialize into a staging dir first, then swap: a pi session starting
    // mid-copy must never see a half-written plugin (rename is atomic once the
    // old dir is out of the way; the rm→rename gap is two syscalls).
    mkdirSync(parent, { recursive: true });
    const staging = join(parent, `.${PLUGIN_DIR_NAME}.staging-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    cpSync(vendorPlugin, staging, { recursive: true });
    if (existsSync(vendorUnbash)) {
      mkdirSync(join(staging, "node_modules"), { recursive: true });
      cpSync(vendorUnbash, join(staging, "node_modules", "unbash"), { recursive: true });
    }
    rmSync(dest, { recursive: true, force: true });
    renameSync(staging, dest);
    console.log(`[aiti-cmd-log] pi-cmd-log plugin provisioned at ${dest} (v${vendorVersion}) — new pi sessions pick it up`);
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

async function listSessions() {
  const sessions: { id: string; commands: number; lastTs?: string; bytes: number }[] = [];
  for (const name of await fsp.readdir(indexDir()).catch(() => [] as string[])) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -".jsonl".length);
    const entries = await readSessionIndex(id);
    if (!entries.length) continue;
    const st = await fsp.stat(join(indexDir(), name)).catch(() => null);
    sessions.push({
      id,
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
 * virtual, so a 1 GB tee log never lands in memory whole.
 */
async function readWindow(paths: string[], offset: number, maxChars: number) {
  const parts: string[] = [];
  let skipped = offset;
  let budget = maxChars;
  let total = 0;
  const used: string[] = [];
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
      parts.push(buf.subarray(0, bytesRead).toString("utf8"));
      budget -= bytesRead;
      used.push(path);
    } finally {
      await fh.close();
    }
  }
  return { content: parts.join(""), total, paths: used };
}

async function readOutput(sessionId: string, toolCallId: string, offset: number, maxChars: number) {
  const entries = await readSessionIndex(sessionId);
  const entry = entries.find((e) => e.toolCallId === toolCallId);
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
      total: win.total,
      offset,
      nextOffset: offset + win.content.length < win.total ? offset + win.content.length : null,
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
  client: "dist/aiti-cmd-log-client.mjs",
  ui: {
    sidebarExplorerDock: [{ id: "panel", label: "i18n:cl.dock.title" }],
    i18n: {
      en: {
        "ext.displayName": "Command Log",
        "cl.dock.title": "Command log",
        "cl.session": "Session",
        "cl.empty": "No logged commands yet.",
        "cl.loading": "Loading…",
        "cl.output": "Output",
        "cl.loadMore": "Load more",
        "cl.tee": "tee capture",
        "cl.preview": "preview",
        "cl.truncated": "truncated",
        "cl.refresh": "Refresh",
        "cl.win.title": "Full log",
        "cl.win.close": "Close window",
        "cl.full.following": "following (tail -f)",
        "cl.full.ended": "command ended · follow stopped",
        "cl.full.moreEarlier": "Load earlier",
        "cl.full.download": "Download the full log",
        "cl.full.sourceLive": "live tee capture",
        "cl.full.sourceIndex": "on-disk archive",
        "cl.full.sourceMemory": "memory rolling window (no disk copy)",
        "cl.full.apiMissing": "aiti-cmd does not know this command (not installed, or outside its retention)",
      },
      "zh-CN": {
        "ext.displayName": "命令日志",
        "cl.dock.title": "命令日志",
        "cl.session": "会话",
        "cl.empty": "还没有记录的命令。",
        "cl.loading": "加载中…",
        "cl.output": "输出",
        "cl.loadMore": "加载更多",
        "cl.tee": "tee 全量",
        "cl.preview": "预览",
        "cl.truncated": "已截断",
        "cl.refresh": "刷新",
        "cl.win.title": "完整日志",
        "cl.win.close": "关闭窗口",
        "cl.full.following": "跟随中（tail -f）",
        "cl.full.ended": "命令已结束 · 跟随停止",
        "cl.full.moreEarlier": "加载较早内容",
        "cl.full.download": "下载完整日志",
        "cl.full.sourceLive": "tee 实时捕获",
        "cl.full.sourceIndex": "磁盘存档",
        "cl.full.sourceMemory": "内存滚动窗（无磁盘全量）",
        "cl.full.apiMissing": "aiti-cmd 不认识这条命令（未安装或已超出其保留范围）",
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
      if (req.method !== "GET") return json({ ok: false, error: "method not allowed" }, 405);

      if (p.length === 0 || p[0] === "sessions") {
        return json({ ok: true, dir: cmdLogsDir(), sessions: await listSessions() });
      }
      if (p[0] === "commands") {
        const session = safeSessionId(params.get("session") ?? "");
        if (!session) return json({ ok: false, error: "session required" }, 400);
        return json({ ok: true, commands: await listCommands(session) });
      }
      if (p[0] === "output") {
        const session = safeSessionId(params.get("session") ?? "");
        const toolCallId = params.get("toolCallId") ?? "";
        if (!session || !toolCallId) return json({ ok: false, error: "session and toolCallId required" }, 400);
        const offset = Math.max(0, Number(params.get("offset") ?? 0) || 0);
        const maxChars = Math.min(MAX_WINDOW, Math.max(1024, Number(params.get("maxChars") ?? DEFAULT_WINDOW) || DEFAULT_WINDOW));
        const result = await readOutput(session, toolCallId, offset, maxChars);
        return json(result, result.ok ? 200 : 404);
      }
      return json({ ok: false, error: "not found" }, 404);
    },
  },
};
