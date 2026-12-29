/**
 * pi-handle.ts — pi fork 的 SessionHandle 实现（aiti-pi-agent 专一后端）。
 *
 * 拆分自旧 pi-rpc-spawn.ts 的 PCliSpawnHandle（PiForkSpec 参数化同时承载 pi/omp）。
 * 现 pi 与 omp 各自独立 handle：本文件只保留 pi 语义（get_entries / fork / get_commands /
 * 无 ready 握手 / 无 contextUsage·dumpTools / 无 host tools / 无 login）。
 * 线协议载体无关层（RpcChildHost / extension_ui 桥接 / CLI 解析 / spawn env / 治理 env）
 * 来自共享层 fork-rpc/（副本同步自 _shared/pi-fork-rpc，见 scripts/sync-pi-fork-rpc.mjs）。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { tmpdir  } from "node:os";
import { createServer, connect, type Server, type Socket } from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { closeSync, existsSync, openSync, readFileSync, readSync, unlinkSync } from "node:fs";
import { appendFile, open, readdir, stat, truncate } from "node:fs/promises";
import { RpcChildHost, toInteractionRequest, toExtensionUIResponse, UI_METHODS_NEEDING_ANSWER, shutdownChild, RPC_CTRL_TIMEOUT_MS, type ExtensionUIRequest } from "./fork-rpc/wire.ts";
// 远端 pi 协议队列 queueManage 适配（共享层 _shared/pi-fork-rpc/remote-queue.ts，副本随扩展部署——改动须双向同步）
import { createRemotePiQueueSupport, type RemoteQueueManageReq, type RemoteQueueManageResult, type RemoteQueueSeedEntry } from "./fork-rpc/remote-queue.ts";
import { capabilitiesFor, type PiForkCommands, type PiForkSpec } from "./fork-rpc/spec.ts";
import { resolveForkCli } from "./fork-rpc/cli-resolve.ts";
import { agentSpawnEnv, spawnEnvList, spawnCommand, spawnArgsPrefix, parseArgsLines, resolveCliLaunch } from "@aiti-ai/ext-shared/agent-spawn-env";
import type { LaunchOverride } from "@aiti-ai/ext-shared/agent-spawn-env";
import { governanceEnv } from "./external-governance.ts";

import { agentDir, agentStarterDir } from "@aiti-ai/ext-shared/paths";

/**
 * Locate pi-web-bridge's ui-bridge entry (rpc-ui-bridge UI layer, standalone
 * `-e` form). Resolution order:
 *   1. PI_RPC_UI_BRIDGE_ENTRY env (explicit override)
 *   2. the published npm package (@aiti-ai/pi-rpc-ui-bridge/entry), resolved
 *      from this deployed copy upward — extman's shared root node_modules
 *      satisfies it when the host declares the dependency;
 *   3. the repo layout (PI_WEB_PKG_DIR / this file's position), for dev checkouts.
 */
function resolveUiBridgeEntry(): string | null {
  const override = process.env.PI_RPC_UI_BRIDGE_ENTRY;
  if (override) {
    try {
      if (existsSync(override)) return override;
    } catch { /* fall through */ }
  }
  try {
    const resolved = createRequire(import.meta.url).resolve("@aiti-ai/pi-rpc-ui-bridge/entry");
    if (resolved && existsSync(resolved)) return resolved;
  } catch { /* package not installed */ }
  const candidates: string[] = [];
  const pkgDir = process.env.PI_WEB_PKG_DIR;
  candidates.push(join(pkgDir || process.cwd(), "pi-plugins", "pi-rpc-ui-bridge", "src", "ui-bridge-entry.ts"));
  try {
    const here = fileURLToPath(import.meta.url);
    candidates.push(resolve(here, "..", "..", "..", "pi-plugins", "pi-rpc-ui-bridge", "src", "ui-bridge-entry.ts"));
  } catch { /* non-file context */ }
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c;
    } catch { /* keep probing */ }
  }
  return null;
}

/**
 * A prompt the child refused because a compaction was running ("Cannot submit a
 * prompt while compaction is in progress"): parked here and flushed FIFO at
 * compaction_end, matching the in-process wrapper's parkedDuringCompaction.
 */
type ParkedPrompt = {
  text: string;
  images?: unknown[];
  /** undefined / "steer" parks as a steer row (the TUI parks Enter as steer); "followUp" keeps its kind. */
  streamingBehavior?: string;
  /** Parked from a plain prompt (no explicit behavior): its client waits for a prompt_done when recalled. */
  plain?: boolean;
};

const COMPACTION_IN_PROGRESS_RE = /compaction is in progress/i;

function isCompactionInProgressError(error: unknown): boolean {
  return COMPACTION_IN_PROGRESS_RE.test(error instanceof Error ? error.message : String(error));
}

function parkedPromptKind(entry: ParkedPrompt): "steer" | "followUp" {
  return entry.streamingBehavior === "followUp" ? "followUp" : "steer";
}

/** Normalize prompt image attachments to the wire/export shape, dropping unusable entries. */
function normalizePromptImages(images?: unknown[]): Array<{ type: "image"; data: string; mimeType: string }> {
  return (Array.isArray(images) ? images : [])
    .filter((im): im is { data: string; mimeType?: unknown } =>
      Boolean(im) && typeof (im as { data?: unknown }).data === "string" && ((im as { data: string }).data as string).length > 0)
    .map((im) => ({
      type: "image" as const,
      data: im.data,
      mimeType: typeof im.mimeType === "string" && im.mimeType ? im.mimeType : "image/png",
    }));
}

// ============================================================================
// 上下文用量（pi RPC 线协议无 contextUsage 命令字段——从会话文件自行换算，语义对齐
// pi 本地 runtime getContextUsage：tokens = usage.totalTokens || 四项和；跳过
// aborted/error/全零 assistant；压缩边界后无新 usage → tokens/percent null。窗口
// 来自 get_state.data.model.contextWindow，会话文件路径来自 get_state.data.sessionFile。）
// ============================================================================

/** pi 语义 tokens：totalTokens 优先，缺省回退四项和（照抄 pi compaction.calculateContextTokens）。 */
function piContextTokens(usage: Record<string, unknown>): number {
  const t = typeof usage.totalTokens === "number" && usage.totalTokens > 0 ? usage.totalTokens : 0;
  if (t > 0) return t;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return n(usage.input) + n(usage.output) + n(usage.cacheRead) + n(usage.cacheWrite);
}

/**
 * 从 pi 会话 jsonl 行倒序挑最近有效 assistant usage → contextUsage 契约。
 * 返回 null = 先碰到压缩边界（压缩后无新 usage，pi 语义 tokens 未知）；
 * undefined = 窗口内既无有效 assistant 也无压缩边界（文件过新/窗口太小，不编数据）。
 */
export function pickContextUsageFromLines(
  lines: string[],
  contextWindow: number,
): { percent: number | null; contextWindow: number; tokens: number | null } | null | undefined {
  if (!(contextWindow > 0)) return undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (e.type === "compaction") return { tokens: null, percent: null, contextWindow };
    if (e.type !== "message") continue;
    const m = (e.message ?? {}) as Record<string, unknown>;
    if (m.role !== "assistant") continue;
    const stop = m.stopReason;
    if (stop === "aborted" || stop === "error") continue;
    const usage = m.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") continue;
    const tokens = piContextTokens(usage);
    if (!(tokens > 0)) continue;
    return { percent: Math.min(100, (tokens / contextWindow) * 100), contextWindow, tokens };
  }
  return undefined;
}

/** 异步读文件尾部（≤1MB，整行对齐——首行可能残缺丢弃），供倒序扫描。 */
export async function readSessionTailLines(filePath: string, maxBytes = 1_000_000): Promise<string[]> {
  try {
    const fh = await open(filePath, "r");
    try {
      const size = (await fh.stat()).size;
      const start = Math.max(0, size - maxBytes);
      const len = size - start;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, start);
      let text = buf.toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl === -1) return []; // 窗口内无完整行
        text = text.slice(nl + 1);
      }
      return text.split("\n");
    } finally {
      await fh.close();
    }
  } catch {
    return []; // 文件不存在/不可读（尚未落盘等）——静默，不编数据
  }
}

const PI_SESSION_TAIL_BYTES = 1_000_000;

/**
 * Custom-entry type of the in-place branch anchor navigateTree() appends. `custom`
 * entries never reach the LLM context (pi's sessionEntryToContextMessages skips them)
 * and pi-web's transcript reader drops them too — the anchor is invisible.
 */
export const BRANCH_POINT_ENTRY_TYPE = "pi-web:branch-point";

/**
 * Append one JSONL entry to a session file on disk.
 *
 * pi writes with append semantics and restores the leaf as the file's last entry, so an
 * external append is a valid new tail. A file left without a trailing newline (crash,
 * hand edit) gets one first, otherwise the new entry would merge into the previous line.
 */
export async function appendSessionEntry(filePath: string, entry: Record<string, unknown>): Promise<void> {
  let needsNewline = false;
  try {
    const size = (await stat(filePath)).size;
    if (size > 0) {
      const fh = await open(filePath, "r");
      try {
        const buf = Buffer.alloc(1);
        await fh.read(buf, 0, 1, size - 1);
        needsNewline = buf[0] !== 0x0a;
      } finally {
        await fh.close();
      }
    }
  } catch {
    // Missing file: appendFile creates it (pi always writes the header first).
  }
  await appendFile(filePath, `${needsNewline ? "\n" : ""}${JSON.stringify(entry)}\n`);
}

const PI_COMMANDS: PiForkCommands = {
  fork: "fork",
  getForkMessages: "get_fork_messages",
  getCommands: "get_commands",
  hasGetEntries: true,
  hasReadyFrame: false,
  hasContextUsage: false,
  hasDumpTools: false,
  hasHostTools: false,
  hasLogin: false,
  hasSubagents: false, // pi RPC 无 subagent 面（A09）
};

/**
 * pi fork spec (its only member).
 *
 * The bridge face for a pi subprocess is the aiti-devtools-pi **pi extension**
 * (@aiti-ai/aiti-devtools-pi, shipped inside pi-web-bridge), which registers the
 * bridge's tools directly — no MCP. MCP registrations are for other agent CLIs
 * (claude/cursor/opencode/vscode), never for pi: the earlier `--mcp-config` /
 * global `mcp.json` shim tiers wrote a second, invisible channel that a user-level
 * `enabled: false` could silently kill (2026-12-07). The spawn only has to tell the
 * extension that this process is a bridge client (AITI_BRIDGE_URL / AITI_BRIDGE_PORT,
 * because the extension's duplicate guard otherwise assumes an in-process host
 * injection that a separate `pi --mode rpc` process never receives.
 */
export const PI_SPEC: PiForkSpec = {
  id: "pi",
  label: "New pi subprocess (--mode rpc)",
  order: 20,
  agentKey: "pi",
  runtime: "node",
  pathBin: "pi",
  cliEnvVar: "PI_WEB_PI_CLI",
  bundledCli() {
    // bin/pi-web.js sets PI_WEB_PKG_DIR; dev servers (`next dev`/`next start` from a
    // repo checkout) run without it — mirror lib/ext data-dir's pkgDir() fallback so
    // the SDK is still found at the project root instead of falling back to a PATH
    // shim (npm's extensionless `pi` is a sh script node cannot execute).
    const pkgDir = process.env.PI_WEB_PKG_DIR || process.cwd();
    if (pkgDir) {
      const rel = join("@earendil-works", "pi-coding-agent", "dist", "cli.js");
      // Source-repo layout: pkgDir is the repo root, deps hoisted at <root>/node_modules.
      // npm install layout: pkgDir is <root>/node_modules/@aiti-ai/pi-web, so the hoisted
      // dep lives two levels up (also covers npm -g / npx cache roots).
      const candidates = [
        join(pkgDir, "node_modules", rel),
        join(pkgDir, "..", "..", rel),
        // Docker standalone image: the traced tree lives beside the server
        // entry, not at the install root (keep in sync with bin/pi-runtime-cli.js
        // and lib/pi-runtime.ts).
        join(pkgDir, ".next", "standalone", "node_modules", rel),
        ...(process.argv[1] ? [join(dirname(process.argv[1]), "node_modules", rel)] : []),
      ];
      for (const bundled of candidates) {
        if (existsSync(bundled)) return bundled;
      }
    }
    return undefined;
  },
  commands: PI_COMMANDS,
};

/**
 * Host-injected process strategy (pi-web core `agent-starter`). Older pi-web
 * builds do not pass it — the extension then falls back to a plain spawn, which
 * is the historical behavior. When the host injects the detachable variant the
 * agent process outlives pi-web and a reattach adopts it (see `attach`).
 */
export interface AgentStarterLike {
  readonly kind: "direct" | "wrapper";
  spawn(
    command: string,
    args: string[],
    options?: {
      windowsHide: true,
      env?: Record<string, string>;
      cwd?: string;
      shell?: boolean | string;
      agentKey?: string;
      sessionId?: string;
      /** rpc-ui-bridge: shared ui socket path registered for peer-instance attach facades. */
      uiSocket?: string;
      /** rpc-ui-bridge: env var name through which the child learns the ui socket path. */
      uiRelayEnv?: string;
    },
  ): Promise<ChildProcess>;
}

/** Adopt an already-live agent process (core recovery after a pi-web restart). */
export interface AttachedChildOptions {
  child: ChildProcess;
  sessionId: string;
  agentKey?: string;
  /** True workspace of the adopted process (core passes the wrapper registry entry's cwd); falls back to the host process cwd. */
  cwd?: string;
  /** The live queue this process still holds, as the host's durable queue sidecar knows it
   *  (text + images): warm-up's hydrate rebuilds the mirror through clear+re-inject and the
   *  RPC clear reports text only, so without this seed the queued attachments are lost. */
  queueSeed?: RemoteQueueSeedEntry[];
}

interface PendingUI {
  id: string;
  requestId: string;
  method: string;
}

/** The ch5 surface of a wrapper-hosted child whose handshake said `uiRelay`.
 *  Null for an older wrapper (no bit): that child's UI socket is served by the
 *  host, so the direct-socket paths still own it. */
export function uiRelaySurfaceOf(child: unknown): { ui: NodeJS.ReadableStream; writeUi: (b: Buffer | string) => boolean } | null {
  const c = child as {
    uiRelay?: unknown;
    ui?: unknown;
    writeUi?: unknown;
  } | null | undefined;
  if (!c || c.uiRelay !== true) return null;
  const ui = c.ui as NodeJS.ReadableStream | undefined;
  const writeUi = c.writeUi as ((b: Buffer | string) => boolean) | undefined;
  if (!ui || typeof writeUi !== "function") return null;
  return { ui, writeUi: writeUi.bind(child) };
}

/** Ui-bridge socket path recorded at spawn time in the agent-starter registry
 *  (wrapper spawn writes it so attach facades on other pi-web instances can reach
 *  the socket as peer clients). Missing/ unreadable → null: the attach facade then
 *  answers argument completions with null, as before this channel existed. */
function readRegisteredUiSocket(sessionId: string, agentKey?: string): string | null {
  try {
    const root = agentStarterDir();
    const file = join(root, "registry", `${agentKey || "pi"}-${sessionId}.json`);
    const entry = JSON.parse(readFileSync(file, "utf8")) as { uiSocket?: string };
    return typeof entry.uiSocket === "string" && entry.uiSocket ? entry.uiSocket : null;
  } catch { return null; }
}

/** pendingUI 封顶：超过即自动取消最老一条（防子进程刷 UI 请求撑爆内存）。 */
const MAX_PENDING_UI = 32;
/** Bound for the reattach warm-up get_state: a busy child must not stall the first read. */
const ATTACH_WARMUP_TIMEOUT_MS = 5_000;

/** pi fork 会话 handle。 */
/**
 * Session id of a pi session file, or null when the first line is not a
 * `{"type":"session"}` header (a truncated/tail file).
 */
export function readPiSessionHeader(file: string): { id: string; cwd?: string } | null {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString("utf8").split("\n")[0];
    const rec = JSON.parse(first) as { type?: unknown; id?: unknown; cwd?: unknown };
    if (rec?.type !== "session" || typeof rec.id !== "string") return null;
    return { id: rec.id, cwd: typeof rec.cwd === "string" ? rec.cwd : undefined };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Session id of a pi session file (null for a headerless/truncated file). */
export function readPiSessionId(file: string): string | null {
  return readPiSessionHeader(file)?.id ?? null;
}

/** Async twin of {@link readPiSessionHeader}: same contract, no blocking read. */
export async function readPiSessionHeaderAsync(file: string): Promise<{ id: string; cwd?: string } | null> {
  let fh;
  try {
    fh = await open(file, "r");
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const first = buf.subarray(0, bytesRead).toString("utf8").split("\n")[0];
    const rec = JSON.parse(first) as { type?: unknown; id?: unknown; cwd?: unknown };
    if (rec?.type !== "session" || typeof rec.id !== "string") return null;
    return { id: rec.id, cwd: typeof rec.cwd === "string" ? rec.cwd : undefined };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Default pi agent dir (honours PI_CODING_AGENT_DIR, like pi itself). */
function defaultSessionsRoot(): string {
  const dir = agentDir();
  return join(dir, "sessions");
}

export type PiSessionFileCandidate = {
  file: string;
  /** Header id, or null when the file starts mid-history (no session header). */
  sessionId: string | null;
  size: number;
};

/**
 * Every `<sessionsRoot>/<projectDir>/*_<sessionId>.jsonl` file, regardless of the project
 * dir encoding. pi only searches the directory it derives from cwd, so a session whose file
 * lives under another encoding (legacy home-stripped dirs, 2026-11-29 incident) is invisible
 * there; this scan is the fallback that finds the real history by id anyway.
 *
 * Async on purpose: the sessions store holds thousands of files and this runs on host
 * start paths — a sync scan would stall the event loop for every spawn.
 */
export async function findPiSessionFilesById(sessionsRoot: string, sessionId: string): Promise<PiSessionFileCandidate[]> {
  const out: PiSessionFileCandidate[] = [];
  const suffix = `_${sessionId}.jsonl`;
  let projectDirs;
  try {
    projectDirs = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const dir of projectDirs) {
    if (!dir.isDirectory()) continue;
    const dirPath = join(sessionsRoot, dir.name);
    let files;
    try {
      files = await readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const file = join(dirPath, entry.name);
      let size = 0;
      try {
        size = (await stat(file)).size;
      } catch {
        continue;
      }
      const header = await readPiSessionHeaderAsync(file);
      out.push({ file, sessionId: header?.id ?? null, size });
    }
  }
  return out;
}

/**
 * Resume arguments for one pi process.
 *
 * `sessionFile` (the host already located it) wins: `--session <path>` opens exactly that
 * file in whatever directory it lives in. Only when the caller has no file do we fall back
 * to `--session-id`, which makes pi search the directory it derives from cwd and — on a
 * miss — create a NEW empty session under the same id. That silent fallback is how a
 * session whose file sat in a legacy (home-stripped) directory turned into a blank chat
 * with the real history untouched next to it (2026-11-29).
 *
 * Throws on a missing file, a non-pi file (no header) or an id mismatch, so the caller
 * sees a clear failure instead of an empty agent that "Continue" can run on the repo.
 *
 * With an id and no file the scan below looks for the history in EVERY project dir first
 * (the host may not know the file — wrapper restore, TUI bridge, fresh spawn). A miss then
 * falls back to `--session-id` (genuinely new session); a headerless tail alone is a hard
 * error, because appending to it would keep growing an invisible half-history.
 */
export async function resolveSessionLaunch(opts: {
  sessionId?: string;
  sessionFile?: string;
  sessionsRoot?: string;
  /**
   * Allow `--session-id` when the id has no file anywhere (a FRESH session the caller
   * minted itself). Default false: a resume that finds no file is an error, because the
   * `--session-id` fallback lets pi guess the bucket and append a headerless file next to
   * the real history (2026-12-07: a restarted wrapper did exactly that after the live
   * session's file had been moved to a legacy bucket).
   */
  allowFreshId?: boolean;
}): Promise<{
  args: string[];
  sessionId: string;
}> {
  const requested = opts.sessionId?.trim();
  const file = opts.sessionFile?.trim();
  if (!file) {
    const id = requested || randomUUID();
    if (requested) {
      const candidates = await findPiSessionFilesById(opts.sessionsRoot ?? defaultSessionsRoot(), requested);
      const real = candidates
        .filter((c) => c.sessionId === requested)
        .sort((a, b) => b.size - a.size);
      if (real.length > 0) {
        if (real.length > 1) {
          console.warn(
            `[aiti-pi-agent] duplicate session files for ${requested}; resuming the largest ` +
              `(${real[0].file}, ${real.length - 1} more)`,
          );
        }
        return { args: ["--session", real[0].file], sessionId: requested };
      }
      if (candidates.length > 0) {
        throw new Error(
          `[aiti-pi-agent] refusing to resume ${requested}: only headerless file(s) found ` +
            `(${candidates.map((c) => c.file).join(", ")}); restore or merge the real history first`,
        );
      }
      if (!opts.allowFreshId) {
        throw new Error(
          `[aiti-pi-agent] refusing to resume ${requested}: no session file under ` +
            `${opts.sessionsRoot ?? defaultSessionsRoot()} — starting with --session-id would ` +
            `let pi create a blank same-id session (pass allowFreshId for a genuinely new session)`,
        );
      }
    }
    return { args: ["--session-id", id], sessionId: id };
  }
  if (!existsSync(file)) throw new Error(`[aiti-pi-agent] session file not found: ${file}`);
  const fileId = (await readPiSessionHeaderAsync(file))?.id ?? null;
  if (!fileId) {
    throw new Error(
      `[aiti-pi-agent] not a pi session file (missing "session" header): ${file} — ` +
        `refusing to start an agent that would append a new empty history`,
    );
  }
  if (requested && requested !== fileId) {
    throw new Error(`[aiti-pi-agent] session file id mismatch: ${fileId} != ${requested} (${file})`);
  }
  return { args: ["--session", file], sessionId: fileId };
}

export class PiSpawnHandle extends RpcChildHost {
  readonly source: string;
  readonly capabilities: Record<string, boolean>;
  /** Current record id — mutable: a fork rebinds the subprocess to a branched child session (new id). */
  id: string;
  readonly spec: PiForkSpec;
  readonly cwd: string;

  private running = false;
  private model: { id: string; provider: string } | undefined;
  /**
   * The child's reasoning level, as pi reports it. Unknown until the first
   * get_state / thinking_level_changed: the host state read answers the level
   * only when it is known (an invented value would override the transcript's).
   */
  private thinkingLevel: string | undefined;
  /** 上下文用量缓存（refreshContextUsage 异步预热；getContextUsage 同步读） */
  private lastContextUsage: { percent: number | null; contextWindow: number; tokens: number | null } | undefined;
  private ctxSessionFile: string | undefined;
  /** Epoch ms of the last agent_end/agent_settled frame (cleared by new run evidence). */
  private runSettledAt: number | undefined;
  private ctxWindow: number | undefined;
  private ctxRefreshing = false;
  private pendingUI = new Map<string, ExtensionUIRequest>();
  /** rpc-ui-bridge frames (method "custom") from the dedicated UI socket: open ones, for answers + closeout. */
  private pendingCustomUI = new Map<string, Record<string, unknown>>();
  /** Tool calls whose end frame was seen (live or journal replay). A custom card for one of
   *  these can never be answered again: the tool already returned. The wrapper's UI journal
   *  keeps frames the child never closed, so after a host restart it replays cards of long-
   *  finished tools; without this set they count as running tools (get_state.runningTools →
   *  the page's "Running bash, ask_user…" phase) for the rest of the session. Bounded: the
   *  oldest ids fall off. */
  private endedToolCalls = new Map<string, number>();
  /** Widgets by key, as `get_state` reports them: a page opened after the fact still draws
   *  them (frames alone are live only, unlike the local host which projects its own map). */
  private widgets = new Map<string, { key: string; lines: string[]; placement: "aboveEditor" | "belowEditor" }>();
  /** Outstanding get_argument_completions asks sent to the child (settled by ui_rpc_result). */
  private pendingUiRpc = new Map<string, (items: unknown) => void>();
  private uiServer: Server | null = null;
  private uiClient: Socket | null = null;
  private uiSocketPath: string | null = null;
  /** Attach facade: the spawn host owns the ui socket server; we reach it as a peer client (path from the agent-starter registry entry). */
  private uiPeerPath: string | null = null;
  private uiPeerSocket: Socket | null = null;
  /** Connection-order classification latch: once a child connection was seen, every later connection is a peer. */
  private uiChildEverConnected = false;
  private syntheticUI = new Map<string, (answer: { action: "accept" | "decline"; answers?: Record<string, string | string[]>; message?: string }) => void>();
  private syntheticSeq = 0;
  private deathReason: string | undefined;
  /** Set by warmUp(): the child reported zero pending messages at spawn/attach time.
   *  false = it reported pending > 0; undefined = unknown (the state read failed or
   *  never ran). Read by the host-side handle-adapter to decide whether a backend
   *  exit can safely clear the queue sidecar (see syncSidecarOnBackendExit). */
  initialQueueEmpty: boolean | undefined;
  /** Settles when an in-flight navigateTree() finished (prompt() waits on it, see below). */
  private navBarrier: Promise<void> | null = null;
  readonly whenReady: Promise<void>;
  /** 远端队列镜像 + queueManage（remote-queue 共享层；镜像由 onFrame 喂 queue_update 帧）。 */
  private readonly rq = createRemotePiQueueSupport({
    clearRemote: async () => {
      const d = (await this.request({ type: "clear_queue" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS })) as { steering?: string[]; followUp?: string[] };
      return { steering: d.steering ?? [], followUp: d.followUp ?? [] };
    },
    reinject: async (text, kind, images) => {
      await this.request({ type: kind === "steer" ? "steer" : "follow_up", message: text, ...(images?.length ? { images } : {}) }, { timeoutMs: RPC_CTRL_TIMEOUT_MS });
    },
  });

  /** Prompts refused while a compaction was running; flushed FIFO at compaction_end. */
  private parkedDuringCompaction: ParkedPrompt[] = [];
  /** Compaction state from the child's compaction_start/end frames (and warm-up get_state). */
  private compacting = false;
  private flushingParked = false;
  // Stop keeps the queue (fork behavior): while the child queue is cleared and re-seated, a
  // queue_update frame feeds the mirror but is not shown until one final view goes out, and
  // queue mutations / new prompts wait on the in-flight hand-off.
  private stopQueueFrozen = false;
  private stopQueueRestore: Promise<void> | null = null;

  constructor(spec: PiForkSpec, id: string, child: ChildProcess, cwd = "") {
    super(child);
    this.spec = spec;
    this.source = "aiti-pi-agent/spawn";
    this.capabilities = capabilitiesFor(spec);
    // Context usage: the RPC wire protocol has no such command field (only omp reports
    // hasContextUsage), but this handle implements getContextUsage() from get_state
    // (sessionFile/model.contextWindow) + the session file. The presence-based host
    // adapter projects by method existence, so the capability is truthfully true.
    this.capabilities = { ...this.capabilities, contextUsage: true, forkRebindHandoff: true };
    // navigateTree: the RPC wire protocol has no such command (capabilitiesFor keeps the
    // probe result false), but this handle implements pi's in-place tree move with a
    // branch-point custom entry + switch_session reopening the same file. Without this
    // declaration "edit from here" degrades to an RPC fork (new file + extra sidebar row).
    this.capabilities = { ...this.capabilities, navigateTree: true };
    // forkFileBranch: the branch button's fork is a host-side file copy (same machinery as
    // the sidebar's Fork); it never sends RPC fork to this process. RPC fork moves the
    // subprocess to a new session file while the agent-starter record (key/socket/systemd
    // unit) still carries the SOURCE id: reopening the source is refused and the copy can
    // be opened by a second agent (double write).
    this.capabilities = { ...this.capabilities, forkFileBranch: true };
    // rpc-ui-bridge: the child carries the UI layer when the spawn injection is on
    // (-e + PI_RPC_UI_SOCKET). Component UI frames travel over the dedicated socket;
    // the three answer methods below route page replies back to it.
    this.capabilities = { ...this.capabilities, customUiResult: true, customUiMessage: true, extensionUiInput: true, argumentCompletions: true };
    this.id = id;
    this.cwd = cwd;
    this.subscribe((e) => {
      if (e.type === "session_backend_dead") this.deathReason = String(e.reason ?? "unknown");
      // 轮末预热：usage 落盘在 agent_settled 前后，前端 agent_end 后拉 state 前大多已完成
      if (e.type === "agent_settled" || e.type === "agent_end") void this.refreshContextUsage();
    });
    this.whenReady = new Promise<void>((r) => setTimeout(r, 300)); // pi 无 ready 握手帧 → 兜底
    void this.whenReady.then(() => this.refreshContextUsage()); // 恢复场景启动即预热
  }

  static async start(
    opts: {
      sessionId?: string;
      /**
       * Resume this exact file. The host locates the session file (its list/attach path);
       * passing it here means pi opens THAT file instead of guessing the directory from
       * cwd. Guessing created blank same-id sessions whenever the file sat in another
       * directory (legacy home-stripped dirs, 2026-11-29 incident).
       */
      sessionFile?: string;
      cwd?: string;
      model?: { provider: string; id: string };
      env?: Record<string, string>;
      /** Per-session display env the host resolved before spawn (merged after the
       *  display-mode snapshot and the persisted session binding). */
      sessionEnv?: Record<string, string>;
      launchOverride?: LaunchOverride;
      /** Injected by the pi-web core (detachable hosting); absent = plain spawn. */
      agentStarter?: AgentStarterLike;
      /** Core recovery: adopt this live process instead of spawning. */
      attached?: AttachedChildOptions;
      /** Durable queue sidecar entries (host): seeded into the remote queue mirror on a reattach. */
      queueSeed?: RemoteQueueSeedEntry[];
    },
    spec: PiForkSpec = PI_SPEC,
  ): Promise<PiSpawnHandle> {
    if (opts.attached) {
      return PiSpawnHandle.attach(
        { ...opts.attached, ...(opts.queueSeed?.length ? { queueSeed: opts.queueSeed } : {}) },
        spec,
      );
    }
    const resolved = resolveForkCli(spec);
    console.log(`[aiti-pi-agent] spawn resolve: origin=${resolved ? resolved.origin : "null"} pkgDir=${process.env.PI_WEB_PKG_DIR ?? "<unset>"}`);
    if (!resolved) {
      throw new Error(`[aiti-pi-agent] ${spec.pathBin} CLI 未找到（PATH 无 ${spec.pathBin}，且无包内 SDK）。`);
    }
    const argv = [...resolved.args, "--mode", "rpc"];
    // rpc-ui-bridge UI layer (AITI_PI_SUBPROCESS_UI_BRIDGE=0 disables): the child
    // gets the shared ui-bridge entry (-e, loaded last by pi's discovery — the
    // layer's conventional-card probe covers the tool-card race) and a dedicated
    // socket path served below. Component UI frames travel over that socket;
    // stdout/stdin stay pure rpc protocol.
    // 会话 id 统一（2026-09-13）：pi-web 记档 id = pi 进程落盘 id。
    // An explicit file wins over the id: pi's --session-id only searches the directory it
    // derives from cwd and silently creates a new file when the lookup misses.
    const resume = await resolveSessionLaunch(opts);
    const recordId = resume.sessionId;
    argv.push(...resume.args);

    let uiSocketPath: string | null = null;
    if (process.env.AITI_PI_SUBPROCESS_UI_BRIDGE !== "0") {
      const uiEntry = resolveUiBridgeEntry();
      if (uiEntry) {
        argv.push("-e", uiEntry);
        uiSocketPath = process.platform === "win32"
          ? `\\\\.\\pipe\\aiti-ui-${randomUUID()}`
          : join(tmpdir(), `aiti-ui-${randomUUID()}.sock`);
      } else {
        console.log("[aiti-pi-agent] ui-bridge entry not found — subprocess custom UI stays upstream rpc (no custom)");
      }
    }

    const ov = opts.launchOverride;
    // The browser's i18n choice rides along as the generic UI-locale env (pi-locale cookie →
    // proxy.ts stash on globalThis, same process), so pi-side i18n (pi-subagents dialog
    // strings) follows the language the operator actually looks at. Only the web locales the
    // consumers understand (en/zh) are forwarded; before the first page load it stays unset
    // and consumers fall to their own default.
    const uiLocale = typeof (globalThis as Record<string, unknown>).__piWebUiLocale === "string"
      ? ((globalThis as Record<string, unknown>).__piWebUiLocale as string)
      : "";
    const forwardUiLocale = /^(en|zh)/i.test(uiLocale) ? { PI_WEB_LOCALE: uiLocale } : {};
    const launchBase = {
      defaultCommand: resolved.runner,
      command: ov?.command?.trim() || spawnCommand("aiti-pi-agent") || undefined,
      argsPrefix: ov?.argsPrefix?.length ? ov.argsPrefix : parseArgsLines(spawnArgsPrefix("aiti-pi-agent")).args,
      env: agentSpawnEnv({
        cli: spec.pathBin,
        governance: governanceEnv,
        extra: { ...opts.env, ...forwardUiLocale, ...(uiSocketPath ? { PI_RPC_UI_SOCKET: uiSocketPath } : {}) },
        extId: "aiti-pi-agent",
        envList: spawnEnvList("aiti-pi-agent"),
        sessionId: recordId,
        sessionEnv: opts.sessionEnv,
      }),
      memberEnv: ov?.env,
      bridge: ov?.bridge,
      cwd: opts.cwd || process.cwd(),
      warn: (m: string) => console.log(`[aiti-pi-agent] ${m}`),
    };
    // The bridge face is the child's own pi extension (aiti-devtools-pi): no MCP
    // config, no --mcp-config flag, no writes into the agent's mcp.json. AITI_BRIDGE_URL
    // (auto-injected by agent-spawn-env) is the address that extension joins — it is
    // also what tells the extension's load guard this pi really is a bridge client.
    if (opts.model?.provider) argv.push("--provider", opts.model.provider);
    if (opts.model?.id) argv.push("--model", opts.model.id);

    const launch = resolveCliLaunch({ ...launchBase, driverArgs: argv });
    // Process strategy comes from the host (agent-starter injection). Without it
    // (older pi-web) this is the historical child_process.spawn.
    const child = opts.agentStarter
      ? await opts.agentStarter.spawn(launch.command, launch.args, {
          windowsHide: true,
          shell: launch.shell,
          cwd: opts.cwd || process.cwd(),
          env: launch.env as Record<string, string>,
          agentKey: spec.agentKey,
          sessionId: recordId,
          // Attach facades on other pi-web instances read this from the registry to
          // reach the ui socket as peer clients (argument completions cross-instance).
          ...(uiSocketPath ? { uiSocket: uiSocketPath } : {}),
          uiRelayEnv: "PI_RPC_UI_SOCKET",
        })
      : spawn(launch.command, launch.args, {
          windowsHide: true,
          shell: launch.shell,
          cwd: opts.cwd || process.cwd(),
          stdio: ["pipe", "pipe", "pipe"],
          env: launch.env,
        });
    const handle = await PiSpawnHandle.adopt(spec, recordId, child, opts.cwd || process.cwd(), {
      ...(opts.queueSeed?.length ? { queueSeed: opts.queueSeed } : {}),
    });
    const relay = (child as { uiRelay?: boolean }).uiRelay === true;
    if (relay) {
      handle.attachUiBridgeRelay(child as unknown as { ui: NodeJS.ReadableStream; writeUi: (b: Buffer | string) => boolean; on: (e: string, cb: (...a: unknown[]) => void) => void });
    } else if (uiSocketPath) {
      handle.attachUiBridgeServer(uiSocketPath);
    }
    return handle;
  }

  /**
   * Build a handle over an existing agent process: a just-spawned child, or (after
   * a pi-web restart) the facade of a detached wrapper the core reattached to.
   * Shared by start() and attach() so both paths get identical warm-up.
   */
  static async adopt(
    spec: PiForkSpec,
    recordId: string,
    child: ChildProcess,
    cwd: string,
    options: { awaitWarmup?: boolean; warmupTimeoutMs?: number; queueSeed?: RemoteQueueSeedEntry[] } = {},
  ): Promise<PiSpawnHandle> {
    const handle = new PiSpawnHandle(spec, recordId, child, cwd);
    // Seed before warm-up: hydrate rebuilds the child queue by clear+re-inject and clear_queue
    // reports text only, so the mirror must already know the queued payloads to keep them.
    if (options.queueSeed?.length) handle.rq.seedMirror(options.queueSeed);
    await handle.whenReady;
    if (!handle.alive()) {
      // fail-loud（加固 P1-5）：进程启动即崩时给清晰错误，替代静默死 handle
      throw new Error(`[aiti-pi-agent] pi 进程启动即退出：${handle.deathReason ?? "unknown"}`);
    }
    // B3（拆分计划）：pi 消费 --provider/--model 启动参数（实测 get_state.data.model 回显完整
    // 解析模型）——ready 后拉一次 get_state 合成 model 状态，agentRunModelRef 即刻对齐实际
    // 运行模型，不必等 pi 主动发 model_select（setModel 切换仍走既有事件链）。
    // 2026-11-24: the warm-up is awaited (below) because lazy open reads state
    // right after the attach / ensure_session: a fire-and-forget echo raced it and
    // the composer showed "Select model." with an empty queue panel.
    const warmup = handle.warmUp(options.warmupTimeoutMs);
    // Await by default: the first state read (ensure_session / lazy open right after
    // the attach) must see the startup model and the restored queue. Callers may opt
    // out for an explicitly non-blocking provisioning path.
    if (options.awaitWarmup !== false) await warmup;
    else void warmup;
    return handle;
  }

  /**
   * Recovery path: pi-web restarted while the agent kept running in a detached
   * wrapper (agent-starter). The child is the reattached facade (its journal was
   * replayed before we got here), so building a handle is enough.
   */
  static async attach(opts: AttachedChildOptions, spec: PiForkSpec = PI_SPEC): Promise<PiSpawnHandle> {
    // opts.cwd = the adopted process's true workspace (wrapper registry entry) — never
    // the host's process.cwd(): the handle cwd feeds the UI workspace identity, and a
    // wrong value pins the session to the wrong project (sidebar/files pointed away).
    const handle = await PiSpawnHandle.adopt(spec, opts.sessionId, opts.child, opts.cwd || process.cwd(), {
      awaitWarmup: true,
      warmupTimeoutMs: ATTACH_WARMUP_TIMEOUT_MS,
      ...(opts.queueSeed?.length ? { queueSeed: opts.queueSeed } : {}),
    });
    // Ui relay: the wrapper serves the child's UI socket itself and carries the
    // frames on ch5, replaying its journal in the handshake we just read. Adopting
    // it any other way leaves this handle blind to a card the child is still
    // waiting on: the page keeps rendering the panel from its own state, every
    // `extension_ui_input` misses (pendingCustomUI is empty) and the block is
    // never answerable again.
    const relaySurface = uiRelaySurfaceOf(opts.child);
    if (relaySurface) {
      console.log(`[aiti-pi-agent] attach ${opts.sessionId.slice(0, 8)} → ui relay (wrapper serves the socket)`);
      handle.attachUiBridgeRelay(relaySurface);
      return handle;
    }
    // Cross-instance argument completions: the ui socket server lives in whichever
    // pi-web instance spawned the wrapper — or, after that instance died, in the
    // first instance that took the listen over. Join it as a peer client when it
    // answers; otherwise take the listen over ourselves (the child's rpc-ui-bridge
    // reconnects with backoff and lands on the new server).
    const registeredUiSocket = readRegisteredUiSocket(opts.sessionId, spec.agentKey);
    if (registeredUiSocket) {
      const peer = await handle.connectPeerSocket(registeredUiSocket, 800);
      if (peer) {
        handle.uiPeerSocket = peer;
        handle.uiPeerPath = registeredUiSocket;
      } else {
        handle.takeOverUiBridgeServer(registeredUiSocket);
      }
    }
    return handle;
  }

  /** 覆写：非 response 帧的 pi 语义分发。 */
  protected override onFrame(msg: Record<string, unknown>): void {
    if (msg.type === "extension_ui_request" && typeof msg.id === "string" && typeof msg.method === "string") {
      const req = msg as unknown as ExtensionUIRequest;
      if (UI_METHODS_NEEDING_ANSWER.has(req.method)) {
        if (this.pendingUI.size >= MAX_PENDING_UI && !this.pendingUI.has(req.id)) {
          this.expirePendingUI(this.pendingUI.keys().next().value as string, "overflow");
        }
        this.pendingUI.set(req.id, req);
        this.emit(toInteractionRequest(req));
      } else if (req.method === "open_url") {
        this.emit(toInteractionRequest(req));
      } else if (req.method === "notify") {
        // A command's output (ctx.ui.notify — /vault's usage text, /vault list) is a one-way
        // frame: dropped here, the page shows nothing while an in-process session shows a
        // notice. Forward it with the same shape the local wrapper emits.
        this.emit({
          type: "extension_ui_request",
          id: req.id,
          method: "notify",
          message: typeof req.message === "string" ? req.message : String(req.message ?? ""),
          ...(typeof req.notifyType === "string" ? { notifyType: req.notifyType } : {}),
        });
      } else if (req.method === "setWidget") {
        // Remember it as well as forward it: a page that attaches later reads the widget
        // from get_state, and this is where that state is kept.
        const key = typeof (req as { widgetKey?: unknown }).widgetKey === "string" ? String((req as unknown as { widgetKey: string }).widgetKey) : "";
        const lines = (req as { widgetLines?: unknown }).widgetLines;
        const placement = (req as { widgetPlacement?: unknown }).widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor";
        if (key) {
          if (Array.isArray(lines)) this.widgets.set(key, { key, lines: lines.map(String), placement });
          else this.widgets.delete(key);
        }
        this.emit(req);
      } else if (req.method === "setStatus" || req.method === "setTitle") {
        // One-way UI state (status rack / session title / widgets): forward the frame as pi
        // sent it — the page renders these through the same useExtensionUi path as a local
        // session. `setWidget` was missing here, so a widget (a live todo overlay, for
        // instance) was emitted by the child and dropped before it reached the page.
        this.emit(req);
      }
      return;
    }
    if (msg.type === "agent_start" || msg.type === "turn_start") {
      this.running = true;
      this.runSettledAt = undefined;
    }
    // A tool call can only run inside a turn: its start is durable evidence that the run
    // is alive even when the replayed journal has already evicted agent_start (a 4 MB
    // ring), and a silent tool emits nothing else for as long as it runs.
    if (msg.type === "tool_execution_start") {
      this.running = true;
      this.runSettledAt = undefined;
    }
    // A card parked on a tool ends with the tool: keep it out of the pending map from here
    // on (see endedToolCalls). Journal replay delivers the old end before the old card.
    if (msg.type === "tool_execution_end" && typeof msg.toolCallId === "string") {
      this.noteToolEnded(msg.toolCallId);
    }
    if (msg.type === "agent_settled" || msg.type === "agent_end") {
      this.closeToolBoundCustoms(() => true);
      this.running = false;
      // Recorded while replaying frames too: a terminal that predates the newest
      // transcript entry must not be overridden by the host's "tool in flight" read.
      this.runSettledAt = Date.now();
    }
    if (msg.type === "model_select" && msg.model) {
      this.model = msg.model as { id: string; provider: string };
    }
    if (msg.type === "compaction_start") this.compacting = true;
    if (msg.type === "compaction_end") this.compacting = false;
    // pi announces the level it actually applied (post-clamp) on every change, including
    // the restore at session start; that is the authority for the composer's display.
    if (msg.type === "thinking_level_changed" && typeof (msg as { level?: unknown }).level === "string") {
      this.thinkingLevel = String((msg as { level?: unknown }).level);
    }
    // pi appends the run's user entry right after this message_end but announces the
    // entry id to no one (#1746): the chat's New-session/Share on that message need
    // the id before the run's end reads the file. Local rpc sessions get this from
    // rpc-manager's announceUserMessageEntry; the subprocess path mirrors it here by
    // asking the child for its entries and matching the just-appended user tail.
    if (msg.type === "message_end" && (msg as { message?: { role?: unknown } }).message?.role === "user") {
      void this.announceUserMessageEntry((msg as { message?: { timestamp?: unknown } }).message);
    }
    this.rq.observeFrame(msg); // queue_update 帧 → 镜像（原帧照常 emit 给前端）
    if (msg.type === "queue_update") {
      // Enrich the text-only frame with the mirror's attachment flags and the prompts
      // parked during compaction (pi-web core's queue_update projection): the frontend
      // marks image-carrying rows at once and shows parked rows beside the child queue.
      // Stop's queue hand-off withholds the intermediate frames; one final view goes out.
      if (!this.stopQueueFrozen) this.emit({ ...msg, ...this.queueView() });
      return;
    }
    this.emit(msg);
    if (msg.type === "compaction_end") {
      // Prompts parked while compaction ran go out now, FIFO, whatever its outcome (as the TUI).
      this.compacting = false;
      this.flushParkedPrompts();
    }
  }

  /** Ask the child for its entries and emit `user_message_entry` for the one this
   *  message_end just delivered (matched by timestamp — the IPC boundary strips
   *  object identity, which is what the local path matches on). Failures are
   *  silent: the run's end read still fills the id, this only speeds it up. */
  private announceUserMessageEntryBusy = false;
  private async announceUserMessageEntry(message: { timestamp?: unknown } | undefined): Promise<void> {
    if (!message || this.announceUserMessageEntryBusy) return;
    this.announceUserMessageEntryBusy = true;
    try {
      const res = await this.request<{ entries?: Array<{ type?: unknown; id?: unknown; message?: { role?: unknown; timestamp?: unknown } }> }>(
        { type: "get_entries" },
        { timeoutMs: RPC_CTRL_TIMEOUT_MS },
      );
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry?.type !== "message") continue;
        const entryMessage = entry.message;
        if (entryMessage?.role !== "user") return; // the tail moved past this prompt: never guess
        if (entryMessage.timestamp !== message.timestamp) return;
        if (typeof entry.id === "string") {
          this.emit({ type: "user_message_entry", entryId: entry.id, timestamp: entryMessage.timestamp });
        }
        return;
      }
    } catch {
      // child busy or dying: the run's end read still fills the id
    } finally {
      this.announceUserMessageEntryBusy = false;
    }
  }

  /**
   * The live queue projection the UI and queue commands read: the child's mirrored
   * queue plus the prompts parked because a compaction was running.
   */
  private queueView(): {
    steering: string[];
    followUp: string[];
    steeringHasImages: boolean[];
    followUpHasImages: boolean[];
  } {
    const snap = this.rq.snapshot();
    const flags = this.rq.attachmentFlags();
    const parkedSteering = this.parkedDuringCompaction.filter((e) => parkedPromptKind(e) === "steer");
    const parkedFollowUp = this.parkedDuringCompaction.filter((e) => parkedPromptKind(e) === "followUp");
    return {
      steering: [...snap.steering, ...parkedSteering.map((e) => e.text)],
      followUp: [...snap.followUp, ...parkedFollowUp.map((e) => e.text)],
      steeringHasImages: [
        ...flags.steeringHasImages,
        ...parkedSteering.map((e) => normalizePromptImages(e.images).length > 0),
      ],
      followUpHasImages: [
        ...flags.followUpHasImages,
        ...parkedFollowUp.map((e) => normalizePromptImages(e.images).length > 0),
      ],
    };
  }

  private emitQueueUpdate(): void {
    this.emit({ type: "queue_update", ...this.queueView() });
  }

  /** Positions in parkedDuringCompaction occupied by one kind, so moves/inserts keep arrival order. */
  private parkedSlots(kind: "steer" | "followUp"): number[] {
    const slots: number[] = [];
    this.parkedDuringCompaction.forEach((entry, index) => {
      if (parkedPromptKind(entry) === kind) slots.push(index);
    });
    return slots;
  }

  /**
   * Take every parked prompt back (Recall, Stop), those a flush has not handed to the
   * child yet included: the texts and images return to the composer.
   */
  private recallParkedPrompts():
    | { steering: string[]; followUp: string[]; images?: Array<{ data: string; mimeType: string }> }
    | undefined {
    const parked = this.parkedDuringCompaction;
    if (parked.length === 0) return undefined;
    this.parkedDuringCompaction = [];
    const steering = parked.filter((e) => parkedPromptKind(e) === "steer").map((e) => e.text);
    const followUp = parked.filter((e) => parkedPromptKind(e) === "followUp").map((e) => e.text);
    const images = parked
      .flatMap((e) => normalizePromptImages(e.images))
      .map(({ data, mimeType }) => ({ data, mimeType }));
    this.emitQueueUpdate();
    // A plain prompt's client waits for prompt_done; nothing ran.
    if (parked.some((e) => e.plain === true)) this.emit({ type: "prompt_done", aborted: true });
    return { steering, followUp, ...(images.length ? { images } : {}) };
  }

  /** Park a prompt refused during compaction (as pi's TUI compactionQueuedMessages). */
  private parkDuringCompaction(entry: ParkedPrompt): void {
    this.parkedDuringCompaction.push({ ...entry });
    this.emitQueueUpdate();
    if (!this.compacting) this.flushParkedPrompts();
  }

  /** The refusal can land after the compaction_end frame (or on a handle adopted mid-compaction). */
  private async syncCompactionStateAndFlush(): Promise<void> {
    try {
      const state = await this.request<{ isCompacting?: unknown }>({ type: "get_state" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS });
      if (typeof state?.isCompacting === "boolean") this.compacting = state.isCompacting;
    } catch {
      return;
    }
    if (!this.compacting) this.flushParkedPrompts();
  }

  /**
   * Deliver the prompts parked while compaction ran, FIFO (parity with the in-process
   * wrapper's flushParkedPrompts): each carries a streamingBehavior (a plain one as
   * steer); the first starts a run when idle and the rest join it.
   */
  private flushParkedPrompts(): void {
    if (this.flushingParked || this.compacting || this.parkedDuringCompaction.length === 0) return;
    this.flushingParked = true;
    void (async () => {
      try {
        while (!this.compacting && this.parkedDuringCompaction.length > 0) {
          const entry = this.parkedDuringCompaction.shift()!;
          this.emitQueueUpdate();
          try {
            await this.sendPromptFrame(entry.text, {
              ...(entry.images?.length ? { images: entry.images } : {}),
              streamingBehavior: entry.streamingBehavior === "followUp" ? "followUp" : "steer",
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // Keep queue order: a refused delivery stays the next one to go out.
            this.parkedDuringCompaction.unshift(entry);
            this.emitQueueUpdate();
            if (isCompactionInProgressError(error)) {
              // Another compaction started first: wait for that one's end.
              this.compacting = true;
              break;
            }
            // Refused unsent: keep it as a queue row for Recall or the next compaction end.
            this.emit({ type: "prompt_error", errorMessage: message });
            break;
          }
        }
      } finally {
        this.flushingParked = false;
      }
    })();
  }

  private async sendPromptFrame(
    text: string,
    options?: { images?: unknown[]; streamingBehavior?: string },
  ): Promise<void | { queued: true }> {
    // A send racing an in-place branch move must land on the branch it moved to: the
    // move's own RPC round trips leave the child's stdin free, so a prompt written
    // meanwhile would be processed BEFORE `switch_session` and grow the old branch
    // (branch navigation fires the move without awaiting it).
    if (this.navBarrier) await this.navBarrier;
    const frame: Record<string, unknown> = {
      type: "prompt",
      message: text,
      ...(options?.images ? { images: options.images } : {}),
      ...(options?.streamingBehavior ? { streamingBehavior: options.streamingBehavior } : {}),
    };
    const kind: "steer" | "followUp" = options?.streamingBehavior === "steer" ? "steer" : "followUp";
    // Image hints feed the remote-queue mirror (the child's queue_update reports text
    // only). Recorded before the request so the frame it triggers consumes them; a
    // turn that started instead of queuing drops the hint again (token-based).
    const sendQueued = async (frm: Record<string, unknown>) => {
      const hint = options?.images?.length ? this.rq.hintImages(kind, options.images, text) : undefined;
      try {
        const r = await this.request<{ disposition?: string }>(frm);
        if (r?.disposition !== "queued" && hint) this.rq.dropHint(kind, hint);
        return r;
      } catch (e) {
        if (hint) this.rq.dropHint(kind, hint);
        throw e;
      }
    };
    let res: { disposition?: string } | undefined;
    try {
      res = await sendQueued(frame);
    } catch (err) {
      if (isCompactionInProgressError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      // A plain prompt (no explicit streamingBehavior) means the caller believed the
      // child idle; when host state lags the subprocess truth the child rejects it
      // mid-run with "Agent is already processing. Specify streamingBehavior...".
      // Re-queue as followUp: the message and the current run are both preserved,
      // pi drains it at settle (the child was streaming, so the queue will be
      // consumed), and the enqueue emits a queue_update row the user can recall.
      // Callers that chose a behavior explicitly still get their error verbatim.
      if (options?.streamingBehavior || !msg.includes("Specify streamingBehavior")) throw err;
      console.log(`[aiti-pi-agent] plain prompt raced a running child; re-queued as followUp`);
      res = await sendQueued({ ...frame, streamingBehavior: "followUp" });
    }
    // pi answers { disposition }: "queued" means the message waits in the child's
    // queue instead of starting a turn (a retry can also report "started" — the run
    // settled before it landed). Report it, or the caller keeps treating a queued
    // message as a sent one and shows the same text twice: its optimistic bubble
    // plus the queue row pi just created.
    return res?.disposition === "queued" ? { queued: true } : undefined;
  }

  async prompt(
    text: string,
    options?: { images?: unknown[]; streamingBehavior?: string },
  ): Promise<void | { queued: true }> {
    if (this.stopQueueRestore) await this.waitForStopQueueRestore();
    try {
      return await this.sendPromptFrame(text, options);
    } catch (error) {
      if (!isCompactionInProgressError(error)) throw error;
      // pi's SDK refuses prompts while a manual compaction runs. Park the submission
      // and flush it at compaction_end (the TUI's compactionQueuedMessages); answer
      // queued so the page drops its optimistic bubble and shows the queue row.
      const wasCompacting = this.compacting;
      this.compacting = true;
      this.parkDuringCompaction({
        text,
        ...(options?.images?.length ? { images: options.images } : {}),
        ...(options?.streamingBehavior ? { streamingBehavior: options.streamingBehavior } : {}),
        plain: !options?.streamingBehavior,
      });
      if (!wasCompacting) void this.syncCompactionStateAndFlush();
      return { queued: true };
    }
  }

  /** Queue commands / prompts wait for Stop's in-flight queue hand-off. */
  private async waitForStopQueueRestore(): Promise<void> {
    while (this.stopQueueRestore) await this.stopQueueRestore;
  }

  /** Re-inject one queued entry into the child after Stop (keeps its images via an image hint). */
  private async injectQueuedEntry(entry: {
    kind: "steer" | "followUp";
    text: string;
    images?: Array<{ type: "image"; data: string; mimeType: string }>;
  }): Promise<void> {
    const hint = entry.images?.length ? this.rq.hintImages(entry.kind, entry.images, entry.text) : undefined;
    try {
      const res = await this.request<{ disposition?: string }>(
        {
          type: entry.kind === "steer" ? "steer" : "follow_up",
          message: entry.text,
          ...(entry.images?.length ? { images: entry.images } : {}),
        },
        { timeoutMs: RPC_CTRL_TIMEOUT_MS },
      );
      if (res?.disposition !== "queued" && hint) this.rq.dropHint(entry.kind, hint);
    } catch (error) {
      if (hint) this.rq.dropHint(entry.kind, hint);
      throw error;
    }
  }

  async abort(): Promise<void> {
    if (this.stopQueueRestore) await this.waitForStopQueueRestore();
    let releaseStopQueueRestore = () => {};
    this.stopQueueRestore = new Promise<void>((resolve) => { releaseStopQueueRestore = resolve; });
    // Stop keeps the queue (fork behavior): snapshot the child's mirrored queue and the
    // prompts parked behind a compaction, clear both so the stopped run cannot take a steer
    // at its turn boundary (nor compaction_end flush the parked ones), abort, then re-seat the
    // entries in the child's queue. Rows, order, kinds and images survive; transient
    // queue_update frames of the round trip are withheld (one final view goes out).
    type ReSeat = {
      kind: "steer" | "followUp";
      text: string;
      images?: Array<{ type: "image"; data: string; mimeType: string }>;
    };
    let abortError: unknown;
    const live = this.rq.exportEntries().live as Array<{
      kind: "steer" | "followUp";
      text: string;
      images?: Array<{ type: "image"; data: string; mimeType: string }>;
    }>;
    const liveOf = (kind: "steer" | "followUp"): ReSeat[] => live
      .filter((entry) => entry.kind === kind)
      .map((entry) => {
        const images = normalizePromptImages(entry.images);
        return { kind, text: entry.text, ...(images.length ? { images } : {}) };
      });
    const parked = this.parkedDuringCompaction;
    this.parkedDuringCompaction = [];
    if (parked.some((entry) => entry.plain === true)) this.emit({ type: "prompt_done", aborted: true });
    const parkedOf = (kind: "steer" | "followUp"): ReSeat[] => parked
      .filter((entry) => parkedPromptKind(entry) === kind)
      .map((entry) => {
        const images = normalizePromptImages(entry.images);
        return { kind, text: entry.text, ...(images.length ? { images } : {}) };
      });
    const liveEntries = [...liveOf("steer"), ...liveOf("followUp")];
    const parkedEntries = [...parkedOf("steer"), ...parkedOf("followUp")];
    let cleared = false;
    this.stopQueueFrozen = true;
    try {
      try {
        await this.rq.queueManage({ action: "clear" });
        cleared = true;
      } catch (error) {
        console.error("[aiti-pi-agent] Stop could not clear the child queue before abort:", error instanceof Error ? error.message : error);
      }
      try {
        await this.request({ type: "abort" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS });
      } catch (error) {
        abortError = error;
      }
      // A failed clear leaves the live entries in the child queue: re-injecting them would
      // duplicate them. Parked entries were only held here, so they still go back.
      const restore = cleared ? [...liveEntries, ...parkedEntries] : parkedEntries;
      for (const entry of restore) {
        try {
          await this.injectQueuedEntry(entry);
        } catch (error) {
          console.error(
            `[aiti-pi-agent] Stop could not re-seat a queued ${entry.kind} entry:`,
            error instanceof Error ? error.message : String(error),
          );
          this.emit({ type: "prompt_error", errorMessage: error instanceof Error ? error.message : String(error) });
        }
      }
    } finally {
      this.stopQueueFrozen = false;
      this.emitQueueUpdate();
      this.stopQueueRestore = null;
      releaseStopQueueRestore();
    }
    if (abortError) throw abortError;
  }

  /**
   * Release this handle. A plain child is killed (historical behavior); a
   * wrapper-hosted child is DETACHED — the agent keeps running so it can be
   * reattached after a pi-web restart / extension reload. Killing such a session
   * is the core's decision (starter.kill) and arrives as an exit frame.
   */
  async dispose(): Promise<void> {
    if (!this.aliveFlag) return;
    const facade = this.child as unknown as { detachable?: unknown; release?: () => void };
    if (facade.detachable === true && typeof facade.release === "function") {
      facade.release();
      this.markDead("detached");
      return;
    }
    await shutdownChild(this.child, 1000);
    this.markDead("disposed");
  }

  alive(): boolean {
    // A wrapper facade whose socket closed can stay exitCode === null for a while (no "exit"
    // event yet) while its stdin is no longer writable: `request()` rejects it as "not running",
    // but an alive() that ignores stdin kept such a dead handle in the store — reads then
    // returned empty transcripts and prompts silently never ran (2026-11-23). Cannot drive it
    // = not alive.
    return this.aliveFlag && this.child.exitCode === null && this.child.stdin?.writable !== false;
  }

  isRunning(): boolean {
    return this.running || this.compacting;
  }

  /** True while the child runs a compaction (manual or auto): the host state read reports it. */
  isCompacting(): boolean {
    return this.compacting;
  }

  /** Session file on disk (learned from the child's get_state; undefined until then).
   *  The host's run-state inference and queue sidecar key read it. */
  getSessionFile(): string | undefined {
    return this.ctxSessionFile;
  }

  /** When this handle last saw a terminal run frame (live or journal replay); undefined
   *  while the run is open. The host rejects older transcript tool calls with it. */
  getRunSettledAt(): number | undefined {
    return this.runSettledAt;
  }

  getModel(): { id: string; provider: string } | undefined {
    return this.model;
  }

  /** Live reasoning level of the child agent (undefined = not reported yet). */
  getThinkingLevel(): string | undefined {
    return this.thinkingLevel;
  }

  /** B3：启动模型合成入口——仅当事件链尚未记到 model 时由 start() 的 get_state 回显调用。 */
  adoptStartModel(model: { id: string; provider: string }): void {
    if (!this.model) this.model = model;
  }

  /**
   * RPC get_state → 缓存 sessionFile + model.contextWindow → 异步读会话文件尾，
   * 倒序挑最近有效 assistant usage（pi 本地语义，含压缩边界）。fire-and-forget：
   * 事件驱动（构造/轮末）+ getContextUsage 每次调用兜底触发，同步读只碰缓存。
   */
  private async refreshContextUsage(): Promise<void> {
    if (this.ctxRefreshing || !this.alive()) return;
    this.ctxRefreshing = true;
    try {
      const d = (await this.request({ type: "get_state" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS })) as {
        sessionFile?: unknown;
        thinkingLevel?: unknown;
        model?: { contextWindow?: unknown };
      };
      // Same state read that warms the context window also carries the restored reasoning
      // level (a resumed child never re-announces it as a change).
      if (typeof d?.thinkingLevel === "string" && d.thinkingLevel) this.thinkingLevel = d.thinkingLevel;
      if (typeof d?.sessionFile === "string" && d.sessionFile) this.ctxSessionFile = d.sessionFile;
      const w = d?.model?.contextWindow;
      if (typeof w === "number" && w > 0) this.ctxWindow = w;
      if (!this.ctxSessionFile || !this.ctxWindow) return;
      const lines = await readSessionTailLines(this.ctxSessionFile, PI_SESSION_TAIL_BYTES);
      this.lastContextUsage = pickContextUsageFromLines(lines, this.ctxWindow) ?? undefined;
    } catch {
      // 进程死亡/RPC 失败：缓存保持旧值，下次轮末再试（不抛——get_state 命令路径不能被它带崩）
    } finally {
      this.ctxRefreshing = false;
    }
  }

  /**
   * @capability contextUsage —— 同步读缓存（refreshContextUsage 异步预热：启动/轮末/
   * 本方法调用时 fire-and-forget 触发）。缓存未热返回 undefined（前端「暂无数据」）。
   */
  getContextUsage(): { percent: number | null; contextWindow: number; tokens: number | null } | undefined {
    void this.refreshContextUsage(); // 兜底预热（幂等：ctxRefreshing 防重入）
    return this.lastContextUsage;
  }

  /**
   * Full stats via pi's own RPC wire command get_session_stats
   * (session.getSessionStats()): per-role message counts, tokens, cost, and the
   * session file path in one frame — everything the host adapter's getUsageTotals
   * fallback cannot express, so the Session Info panel stops showing all zeros /
   * "In-memory" for sessions that actually persist to disk. Fail-soft: a failed
   * read resolves undefined and the adapter degrades to the totals/zeros path.
   */
  async getSessionStats(): Promise<{
    sessionFile?: string;
    sessionId?: string;
    userMessages?: number;
    assistantMessages?: number;
    toolCalls?: number;
    toolResults?: number;
    totalMessages?: number;
    tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
    cost?: number;
    credits?: number;
    contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null };
  } | undefined> {
    try {
      // request() already unwraps frame.data; the wire answer mirrors pi's SessionStats.
      return (await this.request({ type: "get_session_stats" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS })) as {
        sessionFile?: string;
        sessionId?: string;
        userMessages?: number;
        assistantMessages?: number;
        toolCalls?: number;
        toolResults?: number;
        totalMessages?: number;
        tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
        cost?: number;
        credits?: number;
        contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null };
      };
    } catch {
      return undefined; // process death / RPC failure — never break the stats panel
    }
  }

  /**
   * One-shot post-adopt warm-up: ask the child for its state once so a freshly
   * adopted handle answers the first get_state with the real model and queue.
   *
   * - model: pi takes --provider/--model as spawn args and emits no model_select
   *   for the startup model. A reattached handle used to report no model until the
   *   next run, which the composer rendered as "Select model." (lazy open reads
   *   state right after the attach, so the old fire-and-forget echo raced it).
   * - queue: a reattach starts with an empty remote-queue mirror. The wrapper
   *   journal is a 4 MB ring; a long session's last queue_update is already gone,
   *   so the restored panel stayed empty until the user queued something new.
   *   With pending messages present, hydrate() rebuilds the mirror from the child.
   *
   * Never throws: a failed read only degrades to the old event-driven behavior.
   */
  private async warmUp(timeoutMs: number = ATTACH_WARMUP_TIMEOUT_MS): Promise<void> {
    let state: {
      model?: { id?: unknown; provider?: unknown };
      thinkingLevel?: unknown;
      pendingMessageCount?: unknown;
      sessionFile?: unknown;
      isCompacting?: unknown;
    } | undefined;
    try {
      // request() already unwraps frame.data (wire.ts resolves msg.data).
      state = (await this.request({ type: "get_state" }, { timeoutMs })) as typeof state;
    } catch {
      // Read failure never blocks adoption (model arrives via model_select). The
      // reattach seed, if any, stays: the sidecar is the last known queue and a
      // later frame (full snapshot) reconciles it.
      return;
    }
    // A resumed child restores the level from the transcript and never re-announces it as
    // a change, so the warm-up read is the only place the host can learn it.
    if (typeof state?.thinkingLevel === "string" && state.thinkingLevel) {
      this.thinkingLevel = state.thinkingLevel;
    }
    // The host reads the transcript's newest message to tell a long silent tool from an
    // idle session; expose the path right away on a reattach (backfilled later by
    // refreshContextUsage otherwise).
    if (typeof state?.sessionFile === "string" && state.sessionFile) {
      this.ctxSessionFile = state.sessionFile;
    }
    const m = state?.model;
    if (m && typeof m.id === "string" && m.id && !this.getModel()) {
      this.adoptStartModel({ id: m.id, provider: typeof m.provider === "string" && m.provider ? m.provider : "pi" });
    }
    if (typeof state?.isCompacting === "boolean") this.compacting = state.isCompacting;
    const pending = Number(state?.pendingMessageCount ?? 0);
    // Boundary patch (2026-12-12): remember the attach/spawn-time queue state so a
    // later backend exit can tell "queue was drained" from "queue state unknown"
    // without extra RPCs (see handle-adapter syncSidecarOnBackendExit).
    this.initialQueueEmpty = pending === 0;
    if (pending > 0 && this.rq.needsHydrate()) {
      try {
        await this.rq.hydrate();
      } catch (e) {
        console.warn(`[aiti-pi-agent] remote queue hydrate failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else if (pending === 0 && this.rq.needsHydrate()) {
      // The sidecar seed describes a queue the child no longer holds (the detached
      // child drained it while pi-web was down, or a stale write): drop it instead of
      // showing phantom queue rows forever.
      this.rq.resetMirror();
    }
  }

  async steer(text: string, images?: unknown[]): Promise<void> {
    if (this.stopQueueRestore) await this.waitForStopQueueRestore();
    const hint = images?.length ? this.rq.hintImages("steer", images, text) : undefined;
    try {
      const res = await this.request<{ disposition?: string }>(
        { type: "steer", message: text, ...(images?.length ? { images } : {}) },
        { timeoutMs: RPC_CTRL_TIMEOUT_MS },
      );
      // A steer that injected into the current run never queued: drop the unconsumed hint.
      if (res?.disposition !== "queued" && hint) this.rq.dropHint("steer", hint);
    } catch (e) {
      if (hint) this.rq.dropHint("steer", hint);
      throw e;
    }
  }

  async followUp(text: string, images?: unknown[]): Promise<void> {
    if (this.stopQueueRestore) await this.waitForStopQueueRestore();
    const hint = images?.length ? this.rq.hintImages("followUp", images, text) : undefined;
    try {
      const res = await this.request<{ disposition?: string }>(
        { type: "follow_up", message: text, ...(images?.length ? { images } : {}) },
        { timeoutMs: RPC_CTRL_TIMEOUT_MS },
      );
      if (res?.disposition !== "queued" && hint) this.rq.dropHint("followUp", hint);
    } catch (e) {
      if (hint) this.rq.dropHint("followUp", hint);
      throw e;
    }
  }

  /**
   * @capability queueManage —— 远端队列 keeper 全 CRUD（remote-queue 共享层：list=镜像；
   * clear=协议原生 clear_queue 返回清空前文本；move/remove/recall/requeue/convert=clear+重注入）。
   * Parked compaction prompts are merged into the same view and can be recalled, edited or
   * removed like the child queue; only the child-side entries go through RPC clear/re-inject.
   */
  queueManage = async (req: RemoteQueueManageReq): Promise<RemoteQueueManageResult> => {
    if (this.stopQueueRestore) await this.waitForStopQueueRestore();
    const mergedView = (): RemoteQueueManageResult => this.queueView();
    const withMergedView = (result: RemoteQueueManageResult): RemoteQueueManageResult => ({ ...result, ...mergedView() });
    switch (req.action) {
      case "list":
        return mergedView();
      case "clear": {
        // Keep the parked entries until the child clear succeeds: a failed RPC must
        // not drop them, and a prompt parked meanwhile survives this clear.
        const parked = [...this.parkedDuringCompaction];
        const hadPlainParked = parked.some((e) => e.plain === true);
        const parkedSteering = parked.filter((e) => parkedPromptKind(e) === "steer").map((e) => e.text);
        const parkedFollowUp = parked.filter((e) => parkedPromptKind(e) === "followUp").map((e) => e.text);
        const parkedImages = parked.flatMap((e) => normalizePromptImages(e.images));
        const cleared = await this.rq.queueManage(req);
        this.parkedDuringCompaction = this.parkedDuringCompaction.filter((e) => !parked.includes(e));
        this.emitQueueUpdate();
        if (hadPlainParked) this.emit({ type: "prompt_done", aborted: true });
        const images = [...(cleared.images ?? []), ...parkedImages];
        return {
          steering: [...(cleared.steering ?? []), ...parkedSteering],
          followUp: [...(cleared.followUp ?? []), ...parkedFollowUp],
          ...(images.length ? { images } : {}),
        };
      }
      case "remove":
      case "recall": {
        const kind: "steer" | "followUp" = req.kind === "steer" ? "steer" : "followUp";
        const childCount = (kind === "steer" ? this.rq.snapshot().steering : this.rq.snapshot().followUp).length;
        const index = Number(req.index);
        if (!Number.isInteger(index)) throw new Error("queue index out of range");
        if (index >= childCount) {
          const slots = this.parkedSlots(kind);
          const at = index - childCount;
          if (at < 0 || at >= slots.length) throw new Error("queue index out of range");
          const [entry] = this.parkedDuringCompaction.splice(slots[at], 1);
          const images = normalizePromptImages(entry.images);
          this.emitQueueUpdate();
          if (entry.plain === true) this.emit({ type: "prompt_done", aborted: true });
          return {
            ...mergedView(),
            entry: { text: entry.text, ...(images.length ? { images } : {}) },
            ...(req.action === "remove" ? { removed: { text: entry.text } } : {}),
          };
        }
        return withMergedView(await this.rq.queueManage(req));
      }
      case "move": {
        const kind: "steer" | "followUp" = req.kind === "steer" ? "steer" : "followUp";
        const childCount = (kind === "steer" ? this.rq.snapshot().steering : this.rq.snapshot().followUp).length;
        const from = Number(req.from);
        const to = Number(req.to);
        if (from >= childCount || to >= childCount) {
          const slots = this.parkedSlots(kind);
          const a = from - childCount;
          const b = to - childCount;
          if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a >= slots.length || b >= slots.length) {
            throw new Error("queue index out of range");
          }
          const entries = slots.map((slot) => this.parkedDuringCompaction[slot]);
          const [moved] = entries.splice(a, 1);
          entries.splice(b, 0, moved);
          slots.forEach((slot, i) => { this.parkedDuringCompaction[slot] = entries[i]; });
          this.emitQueueUpdate();
          return mergedView();
        }
        return withMergedView(await this.rq.queueManage(req));
      }
      case "convert": {
        const kind: "steer" | "followUp" = req.kind === "steer" ? "steer" : "followUp";
        const targetKind: "steer" | "followUp" = req.targetKind === "followUp" ? "followUp" : "steer";
        if (targetKind === kind) throw new Error("convert requires a targetKind different from the current kind");
        const childCount = (kind === "steer" ? this.rq.snapshot().steering : this.rq.snapshot().followUp).length;
        const index = Number(req.index);
        if (!Number.isInteger(index)) throw new Error("queue index out of range");
        if (index >= childCount) {
          const slots = this.parkedSlots(kind);
          const at = index - childCount;
          if (at < 0 || at >= slots.length) throw new Error("queue index out of range");
          const [entry] = this.parkedDuringCompaction.splice(slots[at], 1);
          entry.streamingBehavior = targetKind === "followUp" ? "followUp" : (entry.plain === true ? undefined : "steer");
          this.parkedDuringCompaction.push(entry);
          const images = normalizePromptImages(entry.images);
          this.emitQueueUpdate();
          return { ...mergedView(), entry: { text: entry.text, ...(images.length ? { images } : {}) } };
        }
        return withMergedView(await this.rq.queueManage(req));
      }
      case "requeue": {
        const kind: "steer" | "followUp" = req.kind === "steer" ? "steer" : "followUp";
        const index = Number(req.index);
        const text = String(req.text ?? "");
        if (!Number.isInteger(index) || index < 0) throw new Error("queue index out of range");
        if (!text.trim()) throw new Error("requeue requires non-empty text");
        const childCount = (kind === "steer" ? this.rq.snapshot().steering : this.rq.snapshot().followUp).length;
        if (index > childCount) {
          const slots = this.parkedSlots(kind);
          const at = index - childCount;
          if (at < 0 || at > slots.length) throw new Error("queue index out of range");
          const images = normalizePromptImages(req.images);
          const entry: ParkedPrompt = {
            text,
            ...(images.length ? { images } : {}),
            ...(kind === "followUp" ? { streamingBehavior: "followUp" } : {}),
          };
          const insertAt = at >= slots.length ? this.parkedDuringCompaction.length : slots[at];
          this.parkedDuringCompaction.splice(insertAt, 0, entry);
          this.emitQueueUpdate();
          return mergedView();
        }
        return withMergedView(await this.rq.queueManage(req));
      }
      default:
        throw new Error(`queueManage: unknown action "${String((req as { action?: unknown }).action)}"`);
    }
  };

  /** Full live queue with images (SessionHandle.queueExport) — the queue panel's
   *  attachment viewer fetches entry images through the export_queue command. */
  queueExport = (): { live: unknown[]; recovery: unknown[] } => {
    const base = this.rq.exportEntries();
    const childLive = base.live as Array<{ kind: "steer" | "followUp"; text: string; images?: unknown }>;
    const childSteering = childLive.filter((entry) => entry.kind === "steer");
    const childFollowUp = childLive.filter((entry) => entry.kind === "followUp");
    const parkedEntries = (kind: "steer" | "followUp") =>
      this.parkedDuringCompaction
        .filter((entry) => parkedPromptKind(entry) === kind)
        .map((entry) => {
          const images = normalizePromptImages(entry.images);
          return { kind, text: entry.text, ...(images.length ? { images } : {}) };
        });
    return {
      live: [
        ...childSteering,
        ...parkedEntries("steer"),
        ...childFollowUp,
        ...parkedEntries("followUp"),
      ],
      recovery: base.recovery,
    };
  };

  /** pi → get_entries（entries 原样）。 */
  async getMessages(): Promise<unknown[]> {
    const d = (await this.request({ type: "get_entries" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS })) as { entries?: unknown[] };
    return d.entries ?? [];
  }

  async setModel(model: { id: string; provider: string }): Promise<boolean> {
    await this.request({ type: "set_model", provider: model.provider, modelId: model.id }, { timeoutMs: RPC_CTRL_TIMEOUT_MS });
    this.model = model;
    return true;
  }

  setThinkingLevel(level: string): void {
    // Optimistic until the child's thinking_level_changed reports the clamped level.
    this.thinkingLevel = level;
    void this.request({ type: "set_thinking_level", level }, { timeoutMs: RPC_CTRL_TIMEOUT_MS }).catch(() => {});
  }

  /**
   * fork — shared by the message "branch" button and "edit from here".
   *
   * pi's fork(position:"before") only accepts a USER message entry: forking at M drops M
   * and everything after, and the branched child keeps the prefix before it (M.parentId
   * empty = first message → fresh empty session linked via parentSession). Input shapes:
   *  - reset (edit-from-here): entryId is the zcode-shaped branch point (previous
   *    assistant entry, or "" for the first message) — the real fork target rides in
   *    opts.editEntryId (the edited user message, sent by the frontend's
   *    handleEditFromStartSend); pi must use it. Missing editEntryId = legacy client →
   *    pass entryId through and let pi reject it explicitly.
   *  - non-reset (branch button): entryId IS the user message to branch at, use as-is.
   *
   * The UI id may be a real pi entry id (local-file context path) or an "ext-N" position
   * id (handle-projection context path — index into the UI message list); resolveForkTarget
   * maps both onto a real pi entry.
   *
   * pi's RPC fork rebinds the subprocess to the branched child session (new file + new
   * id). On success we read get_state.sessionId, announce session_backend_ready (the host
   * re-keys the detached registry record and double-keys the handle store) and return
   * newSessionFile so the frontend can follow to the child (branch button: opens the
   * child with the draft; a rebind-shaped `fork(reset)` from a backend without navigateTree
   * switches + auto-sends).
   *
   * "Edit from here" does NOT come through here any more: navigateTree() rewinds this same
   * session instead of forking a duplicate (see below). pi-web's branch button does not
   * either: this handle declares forkFileBranch, so the host copies the branch on disk
   * (RPC fork leaves the SOURCE id owned by this wrapper's socket/unit — reopening the
   * source was refused and the copy could get a second agent). Kept for callers that
   * explicitly want pi's own fork semantics.
   */
  async fork(entryId: string, opts?: {
 windowsHide: true, reset?: boolean; editEntryId?: string }): Promise<{ cancelled: boolean; newSessionFile?: string }> {
    const requested = opts?.reset && opts.editEntryId ? opts.editEntryId : entryId;
    const target = await this.resolveForkTarget(requested);
    const d = await this.request<{ cancelled?: boolean }>({ type: "fork", entryId: target }, { timeoutMs: RPC_CTRL_TIMEOUT_MS });
    if (d?.cancelled) return { cancelled: true };
    const st = await this.request<{ sessionId?: unknown }>({ type: "get_state" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS }).catch(() => null);
    const newId = typeof st?.sessionId === "string" ? st.sessionId : "";
    if (newId && newId !== this.id) {
      const oldId = this.id;
      this.id = newId;
      this.emit({ type: "session_backend_ready", oldId, id: newId });
      return { cancelled: false, newSessionFile: newId };
    }
    return { cancelled: false };
  }

  /**
   * @capability navigateTree — in-place branch inside the hosted session's own file.
   *
   * pi 1.6's RPC has no `navigate_tree`: tree moves only exist in-process, and the one
   * tree write the wire exposes (`fork`) creates a NEW session file. Falling back to it
   * made "edit from here" fork a duplicate session next to the original in the sidebar.
   * pi rebuilds the leaf from the file on load (the last entry is the leaf), so the same
   * in-place branch local sessions get is reachable from here: append a context-invisible
   * `custom` entry as a child of the target, then re-open the file with `switch_session`.
   * The next prompt grows the new branch inside THIS file (same id, same file), and the
   * abandoned tail stays where it was, off the active path — exactly what pi's in-process
   * navigateTree() leaves behind.
   *
   * Target semantics mirror pi's: a user (or custom) message means "rewind to its parent"
   * (its text belongs in the composer), every other entry becomes the leaf itself.
   */
  async navigateTree(targetId: string, options?: { summarize?: boolean }): Promise<{ cancelled: boolean }> {
    const move = this.moveTree(targetId, options);
    this.navBarrier = move.then(() => {}, () => {});
    try {
      return await move;
    } finally {
      this.navBarrier = null;
    }
  }

  private async moveTree(targetId: string, options?: { summarize?: boolean }): Promise<{ cancelled: boolean }> {
    // A branch summary is a model turn; the wire cannot run one from here. pi also refuses
    // tree moves mid-run (the leaf the running turn appends to would move under it).
    if (options?.summarize) throw new Error("[aiti-pi-agent] navigateTree: branch summaries are not supported over RPC");
    if (this.isRunning()) throw new Error("Wait for the current response to finish before navigating the session tree.");
    const entriesFrame = await this.request<{ entries?: Array<Record<string, unknown>>; leafId?: unknown }>(
      { type: "get_entries" },
      { timeoutMs: RPC_CTRL_TIMEOUT_MS },
    );
    const entries = Array.isArray(entriesFrame?.entries) ? entriesFrame.entries : [];
    const target = entries.find((e) => e && e.id === targetId);
    if (!target) throw new Error(`[aiti-pi-agent] navigateTree: entry "${targetId}" not found`);
    const role = (target.message as { role?: unknown } | undefined)?.role;
    const newLeafId = (target.type === "message" && role === "user") || target.type === "custom_message"
      ? (typeof target.parentId === "string" && target.parentId ? target.parentId : null)
      : targetId;
    // Already there: pi treats it as a no-op too (no marker, no re-open).
    const currentLeaf = typeof entriesFrame?.leafId === "string" && entriesFrame.leafId ? entriesFrame.leafId : null;
    if (newLeafId === currentLeaf) return { cancelled: false };

    const state = await this.request<{ sessionFile?: unknown }>(
      { type: "get_state" },
      { timeoutMs: RPC_CTRL_TIMEOUT_MS },
    );
    const file = typeof state?.sessionFile === "string" && state.sessionFile ? state.sessionFile : this.ctxSessionFile;
    if (!file) throw new Error("[aiti-pi-agent] navigateTree: this session has no file on disk yet");

    // pi's own id shape (8 hex chars, SessionManager.generateId) and must not collide with
    // an entry already in the file: the marker is a first-class entry of this session.
    const taken = new Set(entries.map((e) => String(e.id ?? "")));
    let markerId = "";
    for (let i = 0; i < 100 && !markerId; i++) {
      const id = randomUUID().slice(0, 8);
      if (!taken.has(id)) markerId = id;
    }
    if (!markerId) markerId = randomUUID();
    const marker = {
      type: "custom",
      customType: BRANCH_POINT_ENTRY_TYPE,
      data: { targetId, leafId: newLeafId },
      id: markerId,
      parentId: newLeafId,
      timestamp: new Date().toISOString(),
    };
    const sizeBefore = await stat(file).then((s) => s.size, () => 0);
    await appendSessionEntry(file, marker);
    try {
      const switched = await this.request<{ cancelled?: boolean }>(
        { type: "switch_session", sessionPath: file },
        { timeoutMs: RPC_CTRL_TIMEOUT_MS },
      );
      if (switched?.cancelled) {
        // An extension's session_before_switch said no. Roll the marker back: left in the
        // file it would become the leaf of the next load and silently move the session.
        await truncate(file, sizeBefore).catch(() => {});
        return { cancelled: true };
      }
    } catch (error) {
      await truncate(file, sizeBefore).catch(() => {});
      throw error;
    }
    // The runtime was rebuilt from the file: model/usage now come from the new branch.
    this.ctxSessionFile = file;
    void this.refreshContextUsage();
    void this.request<{ model?: { id?: unknown; provider?: unknown } }>(
      { type: "get_state" },
      { timeoutMs: RPC_CTRL_TIMEOUT_MS },
    ).then((st) => {
      const m = st?.model;
      if (m && typeof m.id === "string" && m.id && typeof m.provider === "string" && m.provider) {
        this.model = { id: m.id, provider: m.provider };
      }
    }).catch(() => { /* the next state read reports it */ });
    return { cancelled: false };
  }

  async setSessionName(name: string): Promise<void> {
    await this.request({ type: "set_session_name", name }, { timeoutMs: RPC_CTRL_TIMEOUT_MS });
  }

  /**
   * Resolve a fork target onto a real pi user-message entry id.
   *
   * Real entry ids (local-file context path) hit the exact-id fast path. "ext-N" position
   * ids (handle-projection context path) index the UI message list — mirror the context
   * route's filter (message entries minus transcript system, plus compaction/
   * branch_summary/custom_message) so the index lines up with what the user clicked.
   * Unresolvable ids throw explicitly — forking the wrong entry would silently rewind
   * the session to the wrong point, so never guess.
   */
  private async resolveForkTarget(id: string): Promise<string> {
    const d = (await this.request({ type: "get_entries" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS })) as { entries?: unknown[] };
    const entries = (Array.isArray(d?.entries) ? d.entries : []) as Array<Record<string, unknown>>;
    const exact = entries.find((e) => e && e.id === id);
    if (exact) return String(exact.id);
    const m = /^ext-(\d+)$/.exec(id);
    if (m) {
      const ui = entries.filter((e) => {
        if (!e || typeof e !== "object") return false;
        if (e.type === "message") return (e.message as { role?: unknown } | undefined)?.role !== "system";
        if (e.type === "compaction" || e.type === "custom_message") return true;
        // branch_summary renders only when it carries a summary (entryToUiMessage parity)
        return e.type === "branch_summary" && !!e.summary;
      });
      const hit = ui[Number(m[1])];
      if (hit && (hit.message as { role?: unknown } | undefined)?.role === "user") return String(hit.id);
    }
    throw new Error(`[aiti-pi-agent] fork: cannot resolve entry "${id || "(empty)"}" to a pi user message`);
  }

  /** compact 无超时（压缩是一个完整 agent 轮次，时长不可预估；死亡仍会 reject）。 */
  async compact(customInstructions?: string): Promise<unknown> {
    return this.request({ type: "compact", customInstructions });
  }

  /** bash 无超时（命令时长不可预估；死亡仍会 reject）。 */
  async executeBash(command: string): Promise<{ output: string; exitCode?: number }> {
    return this.request({ type: "bash", command });
  }

  async getCommands(): Promise<Array<{ name: string; description?: string; source: string }>> {
    const d = (await this.request({ type: "get_commands" }, { timeoutMs: RPC_CTRL_TIMEOUT_MS })) as { commands?: Array<Record<string, unknown>> };
    return (d.commands ?? []).map((c) => ({
      name: String(c.name ?? ""),
      ...(typeof c.description === "string" ? { description: c.description } : {}),
      source: String(c.source ?? "unknown"),
    }));
  }

  /** RPC get_available_models → 归一化 HandleModelOption[]（后台异步刷新，轮询至非空/超时；单探 10s 超时）。 */
  async getAvailableModels(): Promise<Array<{ id: string; provider: string; label?: string }>> {
    const deadline = Date.now() + 12_000;
    let models: Array<Record<string, unknown>> = [];
    while (Date.now() < deadline) {
      const d = (await this.request({ type: "get_available_models" }, { timeoutMs: 10_000 }).catch(() => null)) as {
        models?: Array<Record<string, unknown>>;
      } | null;
      models = d?.models ?? [];
      if (models.length > 0) break;
      await new Promise((r) => setTimeout(r, 800));
    }
    return models.map((m) => ({
      id: String(m.id ?? ""),
      provider: String(m.provider ?? ""),
      ...(typeof m.name === "string" ? { label: String(m.name) } : {}),
    }));
  }

  /** 取消一条挂起 UI 请求（回发 cancelled 帧 + 过期事件；容量封顶/异常清理共用）。 */
  private expirePendingUI(requestId: string, reason: string): void {
    const req = this.pendingUI.get(requestId);
    if (!req) return;
    this.pendingUI.delete(requestId);
    this.writeRaw({ type: "extension_ui_response", id: req.id, cancelled: true });
    this.emit({ type: "interaction_expired", requestId, reason });
  }

  /** 响应挂起中的 extension_ui 请求（interaction_request 事件 → extension_ui_response 帧）。 */
  async respondInteraction(
    requestId: string,
    answer: { action: "accept" | "decline"; answers?: Record<string, string | string[]>; message?: string },
  ): Promise<boolean> {
    const synthetic = this.syntheticUI.get(requestId);
    if (synthetic) {
      this.syntheticUI.delete(requestId);
      synthetic(answer);
      this.emit({ type: "interaction_expired", requestId, reason: "resolved" });
      return true;
    }
    const req = this.pendingUI.get(requestId);
    if (!req) return false;
    const frame = toExtensionUIResponse(req, answer);
    this.pendingUI.delete(requestId);
    if (!frame) return false;
    this.writeRaw(frame);
    this.emit({ type: "interaction_expired", requestId, reason: "resolved" });
    return true;
  }

  // ── rpc-ui-bridge: component UI over the dedicated socket ─────────────

  /** Take the ui-bridge listen over on an attach facade: the socket file may be a
   *  leftover of a dead spawn host (nobody listening) — remove the stale file first
   *  (unix only; named pipes don't litter), then serve. A race with another live
   *  listener degrades to EADDRINUSE which the server's error handler ignores.
   *  A fresh server restarts the classification from scratch: the old child
   *  connection died with the previous owner, so the latch must reset — the
   *  child's backoff reconnect otherwise lands as a "peer" forever. */
  takeOverUiBridgeServer(path: string): void {
    this.uiChildEverConnected = false;
    if (this.uiClient) this.uiClient = null;
    if (!path.startsWith("\\\\.\\")) {
      try { unlinkSync(path); } catch { /* absent */ }
    }
    this.attachUiBridgeServer(path);
  }

  /** Relay mode: the wrapper serves the UI socket; we drive it over ch5. The
   *  child's `ui` stream is the "pi" connection, and answers go back via
   *  `writeUi`. Peer-proxying across instances is the wrapper's broadcast job
   *  in this mode (no local server), so argument-completion proxies degrade
   *  to null — acceptable, cards still render and resolve. */
  attachUiBridgeRelay(child: { ui: NodeJS.ReadableStream; writeUi: (b: Buffer | string) => boolean }): void {
    this.uiSocketPath = null;
    this.uiChildEverConnected = true;
    this.uiClient = child as unknown as import("node:net").Socket;
    try { child.writeUi(JSON.stringify({ type: "ui_replay_open" }) + "\n"); } catch { /* child gone */ }
    let buf: Buffer = Buffer.alloc(0);
    const processLine = (line: string) => {
      if (!line.trim()) return;
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      try { this.onUiFrame(frame); } catch { /* malformed — ignore */ }
    };
    (child.ui as NodeJS.ReadableStream).on("data", (chunk: Buffer | string) => {
      const piece = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);
      for (;;) {
        const idx = buf.indexOf(0x0a);
        if (idx === -1) break;
        const line = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 1);
        processLine(line);
      }
    });
  }

  /** Serve the UI-layer socket (the child connects lazily on its first custom;
   *  peer pi-web instances attached to the same wrapper connect too — connection
   *  order classifies them, see below). */
  attachUiBridgeServer(path: string): void {
    this.uiSocketPath = path;
    const server = createServer((c) => {
      let buf: Buffer = Buffer.alloc(0);
      // Connection ORDER classifies the role: the child's rpc-ui-bridge connects
      // exactly once (no retry) and never speaks until asked, so the first
      // connection is the child; every later connection is a peer pi-web instance
      // (an attach facade) whose asks are proxied to the child. Silent
      // classification: no handshake, so stock child plugins keep working.
      let role: "pi" | "peer";
      if (this.uiClient === null && !this.uiChildEverConnected) {
        role = "pi";
        this.uiChildEverConnected = true;
        this.uiClient = c;
      } else {
        role = "peer";
      }
      if (role === "pi") {
        // A host reconnecting after a restart inherits nothing the previous one
        // relayed (its pending map died with it): ask the child to replay every
        // custom UI that is still open, or the page never learns about the card a
        // parked run waits on. A stock child plugin ignores the frame.
        try { c.write(`${JSON.stringify({ type: "ui_replay_open" })}\n`); } catch { /* child gone */ }
      }
      let firstFrame = true;
      const processLine = (line: string) => {
        if (!line.trim()) return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch { /* malformed line — ignore */ return; }
        if (role === "pi") {
          // First-frame correction: a connection that won the empty "pi" slot while
          // the real child was away (latch reset after a drop) reveals itself by
          // opening with ui_rpc_request — only peers send that. Give the slot back
          // so the child can claim it when its backoff reconnect lands.
          if (firstFrame && frame.type === "ui_rpc_request") {
            firstFrame = false;
            role = "peer";
            if (this.uiClient === c) this.uiClient = null;
            this.uiChildEverConnected = false;
            this.proxyPeerUiRpc(c, frame);
            return;
          }
          firstFrame = false;
          try {
            this.onUiFrame(frame);
          } catch { /* malformed line — ignore */ }
        } else {
          this.proxyPeerUiRpc(c, frame);
        }
      };
      c.on("data", (chunk: Buffer | string) => {
        // Same per-line utf8 decode as wire.ts's lineReader: per-chunk toString
        // would split multi-byte characters across chunks (CJK always trips).
        const piece = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);
        for (;;) {
          const idx = buf.indexOf(0x0a);
          if (idx === -1) break;
          const line = buf.subarray(0, idx).toString("utf8");
          buf = buf.subarray(idx + 1);
          processLine(line);
        }
      });
      c.on("error", () => { if (this.uiClient === c) { this.uiClient = null; this.uiChildEverConnected = false; } });
      c.on("close", () => { if (this.uiClient === c) { this.uiClient = null; this.uiChildEverConnected = false; } });
    });
    this.uiServer = server;
    server.on("error", () => { /* stale pipe etc — the child's layer degrades on its own */ });
    server.listen(path);
  }

  /** Peer-host proxy: forward one ui_rpc_request to the real child connection
   *  under an internal id, then route the child's answer back to the peer.
   *  Keeps the protocol single-client (only the child drives UI frames) while
   *  a second pi-web instance can still ask argument completions. */
  private proxyPeerUiRpc(peer: Socket, frame: Record<string, unknown>): void {
    const peerId = typeof frame.id === "string" ? frame.id : "";
    const settle = (items: unknown) => {
      try { peer.write(JSON.stringify({ type: "ui_rpc_result", id: peerId, items: items ?? null }) + "\n"); } catch { /* dead peer */ }
    };
    if (!peerId || !this.uiClient) { settle(null); return; }
    const internalId = randomUUID();
    const timer = setTimeout(() => {
      if (this.pendingUiRpc.get(internalId) === settleInternal) this.pendingUiRpc.delete(internalId);
      settle(null);
    }, 3000);
    const settleInternal = (items: unknown) => {
      clearTimeout(timer);
      this.pendingUiRpc.delete(internalId);
      settle(items);
    };
    this.pendingUiRpc.set(internalId, settleInternal as never);
    this.uiWrite({ type: "ui_rpc_request", id: internalId, method: frame.method, name: frame.name, prefix: frame.prefix });
  }

  /** Connect to the spawn host's ui socket as a peer client (attach facades
   *  only; the server classifies by connection order and proxies our asks). Only
   *  ui_rpc_result frames come back on this connection. */
  private ensureUiPeer(): Promise<Socket | null> {
    if (this.uiPeerSocket && !this.uiPeerSocket.destroyed) return Promise.resolve(this.uiPeerSocket);
    if (!this.uiPeerPath) return Promise.resolve(null);
    return this.connectPeerSocket(this.uiPeerPath, 1500);
  }

  /** One peer connect attempt against a ui-bridge socket (path may be unix or a
   *  Windows named pipe). Resolves the connected socket, or null when the connect
   *  fails / times out (nobody listening — the caller may take the listen over). */
  private connectPeerSocket(path: string, timeoutMs: number): Promise<Socket | null> {
    return new Promise((resolvePromise) => {
      let settled = false;
      const done = (c: Socket | null) => { if (!settled) { settled = true; resolvePromise(c); } };
      const c = connect(path, () => {
        this.uiPeerSocket = c;
        let buf: Buffer = Buffer.alloc(0);
        c.on("data", (chunk: Buffer | string) => {
          const piece = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);
          for (;;) {
            const idx = buf.indexOf(0x0a);
            if (idx === -1) break;
            const line = buf.subarray(0, idx).toString("utf8");
            buf = buf.subarray(idx + 1);
            if (!line.trim()) continue;
            try { this.onUiFrame(JSON.parse(line) as Record<string, unknown>); } catch { /* malformed line — ignore */ }
          }
        });
        c.on("close", () => { if (this.uiPeerSocket === c) this.uiPeerSocket = null; });
        c.on("error", () => { /* the peer channel is best-effort */ });
        done(c);
      });
      c.on("error", () => { if (this.uiPeerSocket === c) this.uiPeerSocket = null; done(null); });
      setTimeout(() => { if (!settled) { try { c.destroy(); } catch { /* already dead */ } } done(this.uiPeerSocket === c ? c : null); }, timeoutMs).unref?.();
    });
  }

  /** Command argument completions, executed inside the child by the rpc-ui-bridge plugin
   * (`getArgumentCompletions` is an in-process callback, so this is the only way a spawned
   * session can answer the host's get_argument_completions). On an attach facade the
   * child connection belongs to the spawn host — the ask goes through the peer channel
   * and its server proxies it to the child. */
  async getArgumentCompletions(name: string, prefix: string): Promise<Array<{ value: string; label: string; description?: string }> | null> {
    if (!this.uiClient && !this.uiPeerSocket) {
      // The child connects right after its pi process boots; give it a beat.
      await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    }
    if (!this.uiClient && !this.uiPeerSocket && this.uiPeerPath) {
      await this.ensureUiPeer();
    }
    const target = this.uiClient ?? this.uiPeerSocket;
    if (!target) return null;
    const id = randomUUID();
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        this.pendingUiRpc.delete(id);
        resolvePromise(null);
      }, 3000);
      this.pendingUiRpc.set(id, (items) => {
        clearTimeout(timer);
        resolvePromise(items as never);
      });
      this.uiWriteTo(target, { type: "ui_rpc_request", id, method: "get_argument_completions", name, prefix });
    });
  }

  private onUiFrame(msg: Record<string, unknown>): void {
    if (msg.type === "ui_rpc_result" && typeof msg.id === "string") {
      const settle = this.pendingUiRpc.get(msg.id);
      if (settle) {
        this.pendingUiRpc.delete(msg.id);
        settle(Array.isArray(msg.items) ? msg.items : null);
      }
      return;
    }
    if (msg.type !== "extension_ui_request" || typeof msg.id !== "string") return;
    if (msg.closed === true) {
      // The component itself finished (factory done): drop pending, tell the pages.
      this.pendingCustomUI.delete(msg.id);
      this.emit(msg);
      return;
    }
    const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
    if (toolCallId && this.endedToolCalls.has(toolCallId)) {
      // A card replayed for a tool that already returned (the wrapper UI journal keeps
      // frames the child never closed): no answer could reach the tool anymore. Close it
      // on the pages and tell the child it has no taker instead of holding it open.
      this.emit({ type: "extension_ui_request", id: msg.id, method: "custom", lines: [], closed: true });
      this.uiWrite({ id: msg.id, kind: "result", value: undefined });
      return;
    }
    // Pending cap (same 64 as pendingUI's spirit): evict the oldest with a
    // close frame so its page card does not linger forever.
    if (this.pendingCustomUI.size >= 64 && !this.pendingCustomUI.has(msg.id)) {
      const oldest = this.pendingCustomUI.keys().next().value as string;
      this.pendingCustomUI.delete(oldest);
      this.emit({ type: "extension_ui_request", id: oldest, method: "custom", lines: [], closed: true });
    }
    this.pendingCustomUI.set(msg.id, msg);
    // Into the session event stream (buffered: page refresh replays it), then
    // the ack — without it the layer's one-shot guard declines to the terminal.
    this.emit(msg);
    this.uiWrite({ id: msg.id, kind: "accepted" });
  }

  /** Remember a tool call as ended and close the custom cards parked on it. */
  private noteToolEnded(toolCallId: string): void {
    this.endedToolCalls.set(toolCallId, Date.now());
    if (this.endedToolCalls.size > 1024) {
      const oldest = this.endedToolCalls.keys().next().value;
      if (typeof oldest === "string") this.endedToolCalls.delete(oldest);
    }
    this.closeToolBoundCustoms((frame) => frame.toolCallId === toolCallId);
  }

  /** Drop the tool-bound custom cards matching `match`, telling the pages. Their tool call
   *  ids stay remembered as ended, so a later UI-journal replay cannot resurrect them. */
  private closeToolBoundCustoms(match: (frame: Record<string, unknown>) => boolean): void {
    for (const [id, frame] of Array.from(this.pendingCustomUI)) {
      if (typeof frame.toolCallId !== "string" || !match(frame)) continue;
      this.pendingCustomUI.delete(id);
      this.endedToolCalls.set(frame.toolCallId, Date.now());
      this.emit({ type: "extension_ui_request", id, method: "custom", lines: [], closed: true });
    }
  }

  private uiWrite(payload: Record<string, unknown>): void {
    this.uiWriteTo(this.uiClient, payload);
  }

  private uiWriteTo(c: Socket | null, payload: Record<string, unknown>): void {
    if (!c) return;
    const line = JSON.stringify(payload) + "\n";
    const relay = (c as { writeUi?: (b: string) => boolean }).writeUi;
    try {
      if (typeof relay === "function") relay.call(c, line);
      else c.write(line);
    } catch { /* dead socket — the layer's next custom retries the connect */ }
  }

  /** A card's done(value) (ADR 0008): first answer wins, every page drops the card. */
  async customUiResult(requestId: string, value: unknown): Promise<boolean> {
    if (!this.pendingCustomUI.has(requestId)) return false;
    this.pendingCustomUI.delete(requestId);
    this.uiWrite({ id: requestId, kind: "result", value });
    this.emit({ type: "extension_ui_request", id: requestId, method: "custom", lines: [], closed: true });
    return true;
  }

  /** A card's send(message): the extension's onMessage; the layer re-renders. */
  async customUiMessage(requestId: string, message: unknown): Promise<boolean> {
    if (!this.pendingCustomUI.has(requestId)) return false;
    this.uiWrite({ id: requestId, kind: "message", message });
    return true;
  }

  /** ANSI-panel keystrokes (claim-miss fallback): drives component.handleInput. */
  async handleExtensionUiInput(requestId: string, data: string): Promise<boolean> {
    if (!this.pendingCustomUI.has(requestId)) return false;
    this.uiWrite({ id: requestId, kind: "input", data });
    return true;
  }

  /**
   * get_state projection fix: pi's upstream rpc get_state reports
   * isStreaming=false while a tool is parked waiting on a component UI (the run
   * is alive — the page would otherwise judge the session idle, never connect
   * the event stream, and never see the card). Pending UI counts as running.
   */
  pendingUiCount(): number {
    return this.pendingCustomUI.size + this.pendingUI.size;
  }

  pendingUiTools(): Array<{ id: string; name: string }> {
    const out: Array<{ id: string; name: string }> = [];
    for (const [id, frame] of this.pendingCustomUI) {
      const name = typeof frame.toolName === "string" ? frame.toolName : "custom_ui";
      out.push({ id, name });
    }
    for (const [id, req] of this.pendingUI) {
      out.push({ id, name: `extension_ui.${req.method}` });
    }
    return out;
  }

  /** Widgets this session currently shows, for `get_state` (same shape the local host uses). */
  extensionWidgets(): Array<{ key: string; lines: string[]; placement: "aboveEditor" | "belowEditor" }> {
    return Array.from(this.widgets.values());
  }

  /** Outstanding component-UI frames for the adapter's connect-time replay. */
  pendingExtensionUiFrames(): Array<Record<string, unknown>> {
    return Array.from(this.pendingCustomUI.values());
  }

  private teardownUiBridge(): void {
    // Every open custom gets the close a dead session gets; pages clear their
    // cards from the emitted close frames.
    for (const id of this.pendingCustomUI.keys()) {
      this.emit({ type: "extension_ui_request", id, method: "custom", lines: [], closed: true });
    }
    this.pendingCustomUI.clear();
    try { this.uiClient?.destroy(); } catch { /* already gone */ }
    this.uiClient = null;
    try { this.uiPeerSocket?.destroy(); } catch { /* already gone */ }
    this.uiPeerSocket = null;
    this.uiPeerPath = null;
    try { this.uiServer?.close(); } catch { /* already gone */ }
    this.uiServer = null;
    // The socket file must not outlive the handle: paths are per-spawn UUIDs, so
    // leftovers are pure litter in tmpdir (one per stopped UI-bridged session).
    const path = this.uiSocketPath;
    this.uiSocketPath = null;
    if (path && !path.startsWith("\\\\.")) {
      try { unlinkSync(path); } catch { /* already gone */ }
    }
  }

  protected override markDead(reason: string): void {
    console.log(`[aiti-pi-agent] handle dead (${reason})`);
    this.teardownUiBridge();
    super.markDead(reason);
  }

  // fail-loud stubs（pi RPC 无这些能力；显式 false，前端降级）
  async getAllTools(): Promise<never> {
    throw new Error(`Capability "listTools" is not supported by session backend "${this.source}"`);
  }
  setActiveTools(): never {
    throw new Error(`Capability "setActiveTools" is not supported by session backend "${this.source}"`);
  }
  deleteSession(): never {
    throw new Error(`Capability "deleteSession" is not supported by session backend "${this.source}"`);
  }
}

// 测试工厂：不经 spawn 直接构造 handle（单测驱动线协议）
export function createHandleForTest(spec: PiForkSpec, id: string, fakeChild: ChildProcess, cwd = ""): PiSpawnHandle {
  return new PiSpawnHandle(spec, id, fakeChild, cwd);
}
