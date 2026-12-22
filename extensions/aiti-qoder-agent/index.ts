/**
 * aiti-qoder-agent — 会话后端扩展：Qoder CLI 专属驱动 + 账号 credits。
 *
 * 驱动协议（2026-11-13 ACP 重写）：spawn `qodercli/qoderclicn --acp`（Agent Client
 * Protocol, JSON-RPC over stdio，见 qoder-acp.ts）。此前的 stream-json 双向协议
 * （system/init、assistant/result 帧、control_request/interrupt）随 qoderclicn
 * 1.1.81+ 移除 SDK worker 会话而断链（CLI 原话 "SDK worker sessions are no longer
 * supported"；headless 控制面只余 --acp，2026-11-13 全链路探针取证：session/cancel
 * 秒回、set_model/set_mode/plan 帧齐备）。宿主事件契约不变（message_start/update/end、
 * toolCall/toolResult 卡、agent_settled、permission_mode_changed、task_update）。
 * 本扩展**独占** qoder 两个成员（CC 族清单里不再注册），额外提供：
 *
 *   1. getUsage         — 账号 credits/配额（OpenAPI /api/v2/quota/usage）
 *   2. listModels       — 模型目录（infer 网关 /api/v2/model/list?Encode=1，WASM 签名请求）
 *
 * 认证（逆向结论，见 docs/qodercli-auth-api-analysis.md）：
 *   - 凭据存于 ~/.qoder{,-cn}/.auth/user（WASM 加密）；qoder_auth.wasm 从
 *     qoderclicn 二进制提取，运行时解密出 dt- token / encrypt_user_info / key。
 *   - quota REST 只需 Bearer dt-token；模型目录需 COSY 签名头（WASM QoderContext 构造）。
 *   - 推理走 CLI 子进程（stream-json），认证由 CLI 自理。
 *
 * 区域：cn = qoderclicn + gateway.qoder.com.cn；intl = qodercli + api2-v2.qoder.sh。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { agentSpawnEnv, bridgeEnv, spawnEnvFeature, spawnDisplayEnvFeature, spawnCommandFeature, spawnArgsPrefixFeature, spawnEnvList, spawnCommand, spawnArgsPrefix, parseArgsLines, resolveCliLaunch, captureSpawnEnvFeatures, spawnFeatureI18nEn } from "@aiti-ai/ext-shared/agent-spawn-env";
import type { LaunchOverride } from "@aiti-ai/ext-shared/agent-spawn-env";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createClient, type QoderClient } from "./qoder-core.mjs";
import { qoderIdeSourceApi } from "./qoder-ide-source.ts";
import { createSessionRecycleApi } from "@aiti-ai/ext-shared/session-recycle";
import { ensureGatewayToken, gatewayModelEntries, isGatewayModel } from "./gateway-model-group.ts";
import {
  readExtModelState, readAgentLastUsedModel, readPiModels, renameExtModelState, writeExtModelState,
  mergeModelCatalogs, withCurrentFirst, withLastUsedFirst, type ExtModelEntry,
} from "@aiti-ai/ext-shared/ext-model-state";
// 受控登录共享层 + 家驱动（权威源 pi-web-ext/_shared/，副本随扩展部署——改动须双向同步）
import { createControlledLogin, mountControlledLoginApi } from "@aiti-ai/ext-shared/controlled-login";
// 队列共享实现层（权威源 pi-web-ext/_shared/backend-queue.ts）：运行中输入入本地 followUp
// 队列（面板实时 queue_update、可撤回、settle 后自动续轮）——与 claude-code 后端同款。
import { createBackendQueueSupport, createQueueFilePersistence, migrateQueueSidecar, type BackendQueue } from "@aiti-ai/ext-shared/backend-queue";
// 任务列表（TodoWrite working plan 只读镜像）派生语义共享层（权威源 _shared/task-list.ts）
import { createTaskListMirror, type TaskEntry } from "@aiti-ai/ext-shared/task-list";
// 会话「需用户应答的请求」统一语义共享层（权威源 _shared/agent-interaction.ts）：
// kind 裁决 + pending 账本（sidecar 落盘/重建重发）+ 答案→CC 线协议换算。
import {
  createInteractionLedger, deriveAskKind,
  type InteractionAnswer, type InteractionQuestion, type InteractionRecord,
} from "@aiti-ai/ext-shared/agent-interaction";
// 冷恢复工具行回放共享口径（权威源 _shared/seed-tool.ts；D18 四家归一，含空结果占位文案）
import { createSeedToolReplay, EMPTY_TOOL_ERROR, EMPTY_TOOL_OUTPUT } from "@aiti-ai/ext-shared/seed-tool";
import { qoderLoginBin, resolveQoderCli, qoderLoginDriver, type QoderVariant } from "./login-driver.ts";
import { AcpRpc } from "./qoder-acp.ts";
import { QODER_VARIANTS, qoderVariant, type QoderVariantInfo } from "./variants.ts";
import { dataRoot, modelsJsonPath } from "@aiti-ai/ext-shared/paths";

// steer 能力探针门控（纯函数层）：运行中注入只在「该 CLI 二进制探针 pass」时开放，见 steer-gate.ts
import {
  describeSteerGate, parseSteerProbeBook, steerEvidenceStale, steerProbePassed, steerProbePath, withSteerGate,
  type SteerProbeBook,
} from "./steer-gate.ts";
// Compact capability (ON by default; the probe ledger can veto a refusing binary, see compact-gate.ts)
import {
  compactEnabled, compactEvidenceStale, compactProbePath, describeCompactGate,
  parseCompactProbeBook, withCompactGate, type CompactProbeBook,
} from "./compact-gate.ts";
// Native transcript: context_usage_ratio fallback + compaction-boundary facts
import {
  NATIVE_USAGE_SYNC_READ_MAX, NATIVE_USAGE_TAIL_BYTES, readTailText, resolveNativeSessionFile,
  sessionCompactBoundaries,
} from "./native-transcript.ts";
import {
  contextWindowChoices, defaultContextWindow, parseContextWindowSpec, readConfiguredContextWindow,
  resolveContextWindowTokens, writeConfiguredContextWindow,
} from "./qoder-settings.ts";

let hostSvc: any = null; // DI 方案 P1：startup 捕获 ctx.services（session-manager.sessions 消费）
/** 受控登录 API（startup 里挂载；/login/* 命中返回 Response，其余 null 放行）。 */
let loginApi: ((req: Request, ctx: { path: string[]; method: string; searchParams: URLSearchParams }) => Promise<Response | null>) | null = null;
/** 受控登录控制器引用（shutdown 时终止进行中的登录进程）。 */
let loginCtl: { dispose(): void } | null = null;
/** 队列 sidecar 根（<stateDir>/queues/<sessionId>.json；startup 赋值，见 backend-queue 共享层）。 */
let queueStateDir: string | undefined;
/** 任务快照根（<stateDir>/task-lists/<sid>.json；休眠会话兜底，startup 赋值）。 */
let taskListDir: string | undefined;
/** 未决应答 sidecar 根（<stateDir>/interactions/<sid>.json；刷新/重建后重发卡片，startup 赋值）。 */
let interactionDir: string | undefined;
/**
 * steer 探针账本（`<stateDir>/steer-probe.json` 的解析结果；startup 读一次）。
 * 空 = 无证据 = 所有 CLI 的 steer 保持 false（fail-closed，见 steer-gate.ts）。
 */
let steerProbeBook: SteerProbeBook = {};

/** 换入探针账本（startup 读取 / 单测注入都用它；改完新会话即生效，无需重启宿主）。 */
export function applySteerProbeBook(book: SteerProbeBook): void {
  steerProbeBook = book;
}

/**
 * 读探针账本（小文件同步读；缺文件/坏 JSON → 空账本，绝不因脏数据放开能力）。
 * 只在 startup 跑一次（进程启动前无从知道 CLI 是否被探针验过，句柄创建要同步判定）。
 */
export function loadSteerProbeBook(stateDir: string): SteerProbeBook {
  let text: string | null = null;
  try {
    text = readFileSync(steerProbePath(stateDir), "utf8");
  } catch {
    text = null; // 从未跑过探针 = 正常态
  }
  const book = parseSteerProbeBook(text);
  applySteerProbeBook(book);
  return book;
}

/**
 * Compact probe ledger (`<stateDir>/compact-probe.json`, written by
 * `node tools/compact-probe-acp.mjs --record`). Compact is ON by default; a
 * `fail` record for a binary on the acp driver vetoes it (see compact-gate.ts).
 */
let compactProbeBook: CompactProbeBook = {};

/** Swap the ledger in (startup read and unit-test injection both use this). */
export function applyCompactProbeBook(book: CompactProbeBook): void {
  compactProbeBook = book;
}

/** Read the compact ledger once at startup (broken/missing file -> empty book). */
export function loadCompactProbeBook(stateDir: string): CompactProbeBook {
  let text: string | null = null;
  try {
    text = readFileSync(compactProbePath(stateDir), "utf8");
  } catch {
    text = null; // never probed = normal state
  }
  const book = parseCompactProbeBook(text);
  applyCompactProbeBook(book);
  return book;
}

/**
 * MCP servers handed to the CLI at `session/new` / `session/load`.
 *
 * Qoder is the one backend with no other bridge face: it is an ACP agent driven over stdio
 * (no pi extension system, no host-tool channel like omp's set_host_tools), and its own
 * mcp.json is the user's — writing an `aiti` entry there would leak this instance's dev URL
 * into every later CLI run. ACP accepts per-session MCP servers instead, so the bridge is
 * injected as one HTTP server for THIS session only: the CLI declares
 * `agentCapabilities.mcpCapabilities: { http: true, sse: true }` (qoderclicn 1.1.102) and
 * connects it lazily (verified: `[mcp-client] server=aiti-devtools status=connected`).
 *
 * Endpoint: `AITI_BRIDGE_URL` when the host exported one, else this pi-web instance's own
 * base (PORT / PI_WEB_BASE_PATH, same derivation the spawn env uses). A pi-web extension
 * bridge needs the `mcp/mcp` suffix (its routes require the `mcp/` prefix); a standalone
 * bridge serves `/aiti/mcp`. AITI_QODER_BRIDGE_MCP=0 turns the injection off.
 */
export function bridgeMcpServers(env: Record<string, string | undefined> = process.env): Array<{ name: string; type: "http"; url: string; headers: never[] }> {
  if (env.AITI_QODER_BRIDGE_MCP === "0") return [];
  const server = bridgeMcpServerUrl(env);
  return server ? [{ name: "aiti-devtools", type: "http", url: server, headers: [] }] : [];
}

/** Strip trailing slashes without a backtracking regex (env values are arbitrary strings). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

/** Bridge MCP endpoint for the session-level injection above (see the comment): pi-web serves
 *  `<extBase>/mcp/mcp`, a standalone bridge serves `<base>/aiti/mcp`. */
function bridgeMcpServerUrl(env: Record<string, string | undefined>): string | null {
  const raw = trimTrailingSlashes(String(env.AITI_BRIDGE_URL || bridgeEnv(env).AITI_BRIDGE_URL || ""));
  if (!raw) return null;
  const EXT_SIG = "/api/extensions/aiti-devtools";
  try {
    const u = new URL(raw);
    const idx = u.pathname.indexOf(EXT_SIG);
    if (idx >= 0) return u.origin + u.pathname.slice(0, idx + EXT_SIG.length) + "/mcp/mcp";
    return /\/aiti$/.test(u.pathname) ? raw + "/mcp" : raw + EXT_SIG + "/mcp/mcp";
  } catch {
    return null;
  }
}

/** Actual capability table of one CLI binary (base table + probe-gated steer / compact; ACP evidence only). */
function qoderCapabilitiesFor(cliPath: string | null | undefined): SessionCapabilitiesLike {
  const gated = withSteerGate(QODER_CAPABILITIES, steerProbePassed(steerProbeBook, cliPath, "acp"));
  return withCompactGate(gated, compactEnabled(compactProbeBook, cliPath));
}

/**
 * 外部会话读取（复合 id → { meta, messages }）：唯一权威实现 = session-manager 的
 * AgentAdapter 体系，本扩展不重写各家存储读取。双轨（DI 方案 P1）：ctx.services 优先、
 * byId 穿透兜底；服务缺席/解析失败 → null（fail-silent）。
 * ⚠ 必须调用时动态解析：startup 顺序不保证 session-manager 已注册。
 */
async function parseExternalSession(
  compositeId: string,
): Promise<{ meta?: Record<string, unknown>; messages?: unknown[] } | null> {
  try {
    const reg = (globalThis as { __piWebExt?: { byId?(id: string): { ext?: { services?: Record<string, unknown> } } } }).__piWebExt;
    const svc = (hostSvc?.get?.("session-manager.sessions")
      ?? reg?.byId?.("session-manager")?.ext?.services?.sessions) as
      { parseSession?(id: string): Promise<{ meta?: Record<string, unknown>; messages?: unknown[] } | null> } | undefined;
    if (typeof svc?.parseSession !== "function") return null;
    return (await svc.parseSession(compositeId)) ?? null;
  } catch {
    return null;
  }
}

// ============================================================================
// 结构化契约 + 工具（out-of-tree，无宿主导入）
// ============================================================================

type Listener = (event: Record<string, unknown>) => void;
// capability values also carry string payloads (e.g. gateway: "env-restart")
interface SessionCapabilitiesLike extends Record<string, boolean | string> {}

/** 按 \n 切行的字节级 reader（跨 chunk 多字节字符安全）。⚠ 导出仅为单测可达（qoder-hardening）。 */
export function lineReader(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
  opts?: { maxLineBytes?: number; onOverflow?: (size: number) => void },
): () => void {
  if (!stream) return () => {};
  // 字节累积、按 \n 切 Buffer 后整行 utf8 解码（加固 A1）——逐 chunk toString 会把
  // 跨 chunk 的多字节字符（中文）解码成 U+FFFD。
  const maxLineBytes = opts?.maxLineBytes ?? 10 * 1024 * 1024;
  let buffer: Buffer = Buffer.alloc(0);
  let overflowed = false;
  const onData = (chunk: Buffer | string) => {
    if (overflowed) return;
    const c = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buffer = buffer.length === 0 ? c : Buffer.concat([buffer, c]);
    for (;;) {
      const idx = buffer.indexOf(0x0a);
      if (idx === -1) break;
      const line = buffer.subarray(0, idx).toString("utf8");
      buffer = buffer.subarray(idx + 1);
      if (line.trim()) onLine(line);
    }
    // 溢出闸门必须真的可达（原实现在循环里 return，下面的检查是死代码）：
    // 单行超阈值 = CLI 吐了不该吐的东西（二进制/日志混进 stdout），无限累积会吃满内存
    if (buffer.length > maxLineBytes) {
      overflowed = true;
      opts?.onOverflow?.(buffer.length);
    }
  };
  stream.on("data", onData);
  return () => {
    stream.off("data", onData);
  };
}

/** Extension manager features: captured at startup (and again after a hot reload). */
let hostFeatures: { get?(extId: string, fid: string): unknown } | null = null;
function featureString(fid: string): string {
  const v = hostFeatures?.get?.("aiti-qoder-agent", fid);
  return typeof v === "string" ? v : "";
}
/**
 * Tool-authorization policy: `ask` lets every ordinary tool request reach the card; anything
 * else (default) is the pi-world stance — trust the agent and answer it here. Only the
 * *ordinary* tool asks are covered; plan approvals and questions always go to the user.
 */
function permissionPolicyIsAsk(): boolean {
  return featureString("qoder.permissionPolicy").trim() === "ask";
}

function contextWindowSpecString(): string {
  return featureString("qoder.contextWindow").trim() || "auto";
}

function qoderSettingsLocation(env?: Record<string, string | undefined>): { configDir?: string } {
  const dir = typeof env?.QODER_CONFIG_DIR === "string" ? env.QODER_CONFIG_DIR.trim() : "";
  return dir ? { configDir: dir } : {};
}

/**
 * Write the feature-selected context window into the CLI's settings.json before the
 * process spawns: ACP cannot set it on a session, and the CLI hydrates model preferences
 * once at startup. Best-effort — a settings or catalog failure must never block a session.
 */
async function applyConfiguredContextWindow(opts: {
  variant: "intl" | "cn";
  client?: QoderClient | null;
  model?: { id: string; provider?: string } | null;
  env?: Record<string, string | undefined>;
}): Promise<void> {
  const raw = contextWindowSpecString();
  const spec = parseContextWindowSpec(raw);
  if (!spec || spec === "auto" || !opts.model?.id) return;
  const provider = opts.model.provider;
  if (provider && provider !== "qoder" && provider !== qoderVariant(opts.variant).type) return;
  try {
    const client = opts.client ?? sharedClient ?? (await ensureClient());
    let modelKey = opts.model.id;
    let model: unknown;
    if (client) {
      try {
        const list = await client.listModels() as Array<{ key?: unknown; display_name?: unknown }>;
        const hit = list.find((m) => m.key === modelKey)
          ?? list.find((m) => typeof m.display_name === "string" && m.display_name.toLowerCase() === modelKey.toLowerCase());
        if (typeof hit?.key === "string" && hit.key) {
          modelKey = hit.key;
          model = hit;
        }
      } catch (e) {
        console.warn(`[aiti-qoder-agent] contextWindow 目录查询失败（按模型 key 写入）: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const location = qoderSettingsLocation(opts.env);
    // A per-model preference saved by the session-info panel (or by the user directly)
    // is authoritative for that model; the extension-level feature is only a fallback
    // for models that have no saved preference yet.
    if (readConfiguredContextWindow(opts.variant, modelKey, location) !== undefined) return;
    const tokens = resolveContextWindowTokens(spec, model);
    if (tokens === undefined) {
      console.warn(`[aiti-qoder-agent] contextWindow=${raw} 对模型 ${modelKey} 不可用（可选：${contextWindowChoices(model).join("/") || "未知"}）`);
      return;
    }
    const result = writeConfiguredContextWindow(opts.variant, modelKey, tokens, location);
    if (result.changed) console.log(`[aiti-qoder-agent] contextWindow ${modelKey} = ${tokens} → ${result.file}`);
  } catch (e) {
    console.warn(`[aiti-qoder-agent] contextWindow 写入失败（不阻断会话）: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 工具入参单行摘要（授权卡用；优选 command/path/url 等关键字段，超长截断）。 */
function summarizeToolInput(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") return input.length > 120 ? `${input.slice(0, 120)}…` : input;
  try {
    const rec = input as Record<string, unknown>;
    const preferred = ["reason", "command", "path", "file_path", "url", "pattern", "query", "description"]
      .filter((k) => typeof rec[k] === "string" && rec[k])
      .map((k) => `${k}=${String(rec[k])}`);
    // ExitPlanMode 只带 allowedPrompts（方案正文在 plan 文件里）——不摊平就是满屏 JSON
    if (Array.isArray(rec.allowedPrompts) && rec.allowedPrompts.length) {
      const items = (rec.allowedPrompts as unknown[]).map((p) => {
        const o = p as { prompt?: unknown; tool?: unknown };
        return typeof o?.prompt === "string" ? `${o.prompt}(${typeof o.tool === "string" ? o.tool : "?"})` : JSON.stringify(p);
      });
      preferred.push(`allowedPrompts=${items.join(" ")}`);
    }
    const s = preferred.length ? preferred.join(" ") : JSON.stringify(input);
    return s.length > 120 ? `${s.slice(0, 120)}…` : s;
  } catch {
    return "";
  }
}

/** An edit as the host's split-diff renderer reads it. */
type ToolEdit = { oldText: string; newText: string };

function isToolEdit(value: unknown): value is ToolEdit {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.oldText === "string" && typeof rec.newText === "string";
}

/**
 * The CLI sends the full edit payload in the tool_call frame's `content` diff
 * block (`{type:"diff", path, oldText, newText}`), not only in `rawInput`.
 * Some producers nest the block under `content`; accept both shapes.
 */
function toolDiffContent(u: Record<string, unknown>): { path?: string; edits: ToolEdit[] } {
  const blocks = Array.isArray(u.content) ? u.content as Array<Record<string, unknown>> : [];
  const edits: ToolEdit[] = [];
  let path: string | undefined;
  for (const raw of blocks) {
    if (!raw || typeof raw !== "object") continue;
    const nested = raw.content && typeof raw.content === "object" && !Array.isArray(raw.content)
      ? raw.content as Record<string, unknown> : raw;
    if (nested.type !== "diff") continue;
    if (!path && typeof nested.path === "string" && nested.path) path = nested.path;
    if (isToolEdit(nested)) edits.push({ oldText: nested.oldText, newText: nested.newText });
  }
  return { ...(path ? { path } : {}), edits };
}

/** Edits recoverable from tool arguments when no ACP diff block was sent. */
function editsFromArgs(input: Record<string, unknown>): ToolEdit[] {
  if (Array.isArray(input.edits) && input.edits.every(isToolEdit)) return input.edits as ToolEdit[];
  const oldText = typeof input.oldText === "string" ? input.oldText
    : typeof input.old_string === "string" ? input.old_string : undefined;
  const newText = typeof input.newText === "string" ? input.newText
    : typeof input.new_string === "string" ? input.new_string : undefined;
  return oldText !== undefined && newText !== undefined ? [{ oldText, newText }] : [];
}

/** Same names the host treats as edit cards; other tools keep their arguments untouched. */
function isEditLike(name: string): boolean {
  const n = name.toLowerCase();
  return n === "edit" || n.startsWith("edit_") || n.endsWith(".edit") || n.endsWith("_edit")
    || n.includes("str_replace") || n.includes("replace_editor");
}

/** Tool arguments plus the edits the host needs to draw an edit card. */
function toolInputEdits(rawInput: unknown, diff: { edits: ToolEdit[] }, name: string): { input: Record<string, unknown>; edits: ToolEdit[] } {
  const input: Record<string, unknown> = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
    ? { ...(rawInput as Record<string, unknown>) } : {};
  if (!isEditLike(name)) return { input, edits: [] };
  const edits = diff.edits.length ? diff.edits : editsFromArgs(input);
  if (edits.length) input.edits = edits;
  return { input, edits };
}

function patchLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A unified patch built from the captured edits, in the shape `getResultDiff()` reads. */
function editsPatch(path: string | undefined, edits: ToolEdit[]): string | null {
  if (!edits.length) return null;
  const hunks: string[] = [];
  for (const { oldText, newText } of edits) {
    const before = patchLines(oldText);
    const after = patchLines(newText);
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let oldEnd = before.length;
    let newEnd = after.length;
    while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
    const removed = before.slice(start, oldEnd);
    const added = after.slice(start, newEnd);
    if (!removed.length && !added.length) continue;
    hunks.push(`@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`);
    for (const line of removed) hunks.push(`-${line}`);
    for (const line of added) hunks.push(`+${line}`);
  }
  if (!hunks.length) return null;
  const file = path || "file";
  return `--- ${file}\n+++ ${file}\n${hunks.join("\n")}\n`;
}

/**
 * 占位会话 id 标记：`<prefix>:new-<uuid>`（收到 system/init 前无从得知真实 sid）。
 * recycle 与 id 换绑都以此判「从没真正建立过的空会话」。
 */
const PLACEHOLDER_MARK = "new-";
function isPlaceholderSid(sid: string): boolean {
  return sid.startsWith(PLACEHOLDER_MARK);
}

/**
 * 队列 sidecar 文件名（与共享层 sidecarFileName 同规则；那一行规则就地实现，不导入——
 * 该导出还没发布，已部署实例里的 ext-shared 没有它，调了就是 undefined is not a function）。
 * ⚠ 冒号在 NTFS 是 ADS 流分隔符：`qoder:new-x.json` 会被写成基名 `qoder` + 匿名流，
 *   多会话互相踩踏，且 sidecar 目录的 >7 天 prune 会连带删掉基名文件（=全部会话队列）。
 * ⚠ 导出仅为单测钉死该规则。
 */
export function sidecarBase(id: string): string {
  return `${process.platform === "win32" ? id.replace(/:/g, "_") : id}.json`;
}

/**
 * sidecar 随 id 换绑迁移（共享层 backend-queue）。缺导出时降级为不迁移（只丢占位 id
 * 窗口的崩溃恢复）——部署实例的 @aiti-ai/ext-shared 可能是旧版且 jiti 模块缓存不随扩展
 * reload 更新（同本文件 localQuotaFromUsage 记的教训），届时直接调用会抛 TypeError，
 * 而这是在 stdout data 回调里抛 = 打挂宿主进程，不是降级。
 */
function migrateSidecar(fromId: string, toId: string): void {
  if (typeof migrateQueueSidecar === "function") {
    migrateQueueSidecar(queueStateDir, fromId, toId, (m) => console.warn(`[aiti-qoder-agent] ${m}`));
  }
}

// ----------------------------------------------------------------------------
// 任务列表快照（休眠会话兜底，aiti-zcode-agent 同配方）：get_state 只对活 handle 有
// tasks；handle 空闲 GC / 进程重启后打开历史会话时，core state 路由经
// <extId>.sessionDormantState 服务读这里的最近快照。派生语义本身在共享层 task-list。
// ----------------------------------------------------------------------------

/** 快照文件名白名单（防路径穿越；qoder sid 为 uuid 形态，容字母数字与 - . _）。 */
const TASK_SNAPSHOT_SID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** 复合 id → 裸 sid：**只认本扩展前缀**（qoder:/qodercn:）或无前缀裸 id；占位 id（new-*）→ null。 */
function realSidOf(compositeId: string): string | null {
  if (typeof compositeId !== "string") return null;
  let raw = compositeId;
  // Strip the agent prefix, repeatedly: a client can echo the composite id back
  // with the prefix doubled ("qodercn:qodercn:<uuid>"). The CLI only knows the
  // bare uuid; rejecting the doubled spelling made prompts on such a handle fail
  // with "session not ready" although the reopened page and history worked.
  for (;;) {
    const prefix = ["qodercn:", "qoder:"].find((p) => raw.startsWith(p));
    if (!prefix) break;
    raw = raw.slice(prefix.length);
  }
  if (raw.includes(":")) return null; // 其他后端的复合 id（pi:/claude:…）不认领
  return raw && !isPlaceholderSid(raw) && TASK_SNAPSHOT_SID_RE.test(raw) ? raw : null;
}

function taskSnapshotPath(sid: string): string | undefined {
  return taskListDir && TASK_SNAPSHOT_SID_RE.test(sid) ? join(taskListDir, `${sid}.json`) : undefined;
}

/** 任务快照落盘（每次 task_update 全量覆写；原子写 = tmp + rename，Windows 兼容 §0）。 */
function persistTaskSnapshot(compositeId: string, todos: TaskEntry[]): void {
  const sid = realSidOf(compositeId);
  const fp = sid ? taskSnapshotPath(sid) : undefined;
  if (!fp) return;
  try {
    mkdirSync(taskListDir!, { recursive: true });
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, sid, todos, updatedAt: Date.now() }));
    renameSync(tmp, fp);
  } catch (e) {
    console.warn("[aiti-qoder-agent] 任务快照落盘失败（不影响实时链路）:", e instanceof Error ? e.message : e);
  }
}

async function readTaskSnapshotTodos(compositeId: string): Promise<TaskEntry[] | null> {
  const sid = realSidOf(compositeId);
  const fp = sid ? taskSnapshotPath(sid) : undefined;
  if (!fp || !existsSync(fp)) return null;
  try {
    const data = JSON.parse(readFileSync(fp, "utf8")) as { todos?: TaskEntry[] };
    return Array.isArray(data.todos) ? data.todos : null;
  } catch {
    return null;
  }
}

/**
 * sessionDormantState 服务实现（core state 路由休眠分支消费）：应答字段与
 * AgentStateResponse.wire 对齐 = `{tasks}`（handle 契约 taskList() 才是 `{todos}`）；
 * 无数据/非本扩展会话 → null（core 继续扫下一个提供方）。
 */
async function readTaskSnapshot(compositeId: string): Promise<{ tasks: TaskEntry[] } | null> {
  const todos = await readTaskSnapshotTodos(compositeId);
  return todos ? { tasks: todos } : null;
}

/**
 * 冷恢复 cwd（同 aiti-claude-code-agent 2026-09-16 修复）：resume 时 options.cwd 常缺省，
 * 落 process.cwd() = pi-web 服务端目录 → qodercli 在 ~/.qoder{,-cn}/projects/<cwd-encoded>/
 * 下找不到该会话的 jsonl（CC 族按目录分片存储），--resume 直接起不来或开成空会话。
 * 经 session-manager（qoder 存储的唯一权威）取 meta.cwd；读不到/服务缺席 → null 走旧兜底。
 */
async function restoredCwdFor(sessionId?: string): Promise<string | null> {
  if (!sessionId) return null;
  try {
    const reg = (globalThis as any).__piWebExt;
    const svc = hostSvc?.get?.("session-manager.sessions") ?? reg?.byId?.("session-manager")?.ext?.services?.sessions;
    if (typeof svc?.parseSession !== "function") return null;
    const parsed = await svc.parseSession(`qoder:${sessionId}`);
    const cwd = typeof parsed?.meta?.cwd === "string" ? parsed.meta.cwd.trim() : "";
    return cwd || null;
  } catch {
    return null;
  }
}

/**
 * 计费系数（price_factor，服务端目录下发）→ 选择器行右侧弱化文本（"0.5x"）。
 * 尾零裁剪对齐 CLI 截图观感（0.5→"0.5x"、1→"1x"）；非有限数一律无 hint（不编数据）。
 * original_price_factor 更高（限时降价）时附原价："0.1x→0.5x"（现价→原价，locale 中立）。
 * With an active off-peak window (promotion.active, e.g. 22:00-08:00 at 40%) shows the
 * discounted effective factor — matching the CLI's actual charge; otherwise the catalog
 * factor (the discount teaser is the badge's job, see catalogBadge).
 */
function priceFactorHint(m: { price_factor?: unknown; original_price_factor?: unknown; promotion?: { active?: unknown; discount_factor?: unknown } }): string | undefined {
  const pf = typeof m.price_factor === "number" && Number.isFinite(m.price_factor) ? m.price_factor : null;
  if (pf === null) return undefined;
  const df = m.promotion?.discount_factor;
  if (m.promotion?.active === true && typeof df === "number" && Number.isFinite(df)) {
    return `${trimFactor(pf * df)}x`;
  }
  const trim = (n: number) => n.toFixed(2).replace(/\.?0+$/, "");
  const orig = typeof m.original_price_factor === "number" && Number.isFinite(m.original_price_factor) && m.original_price_factor > pf
    ? m.original_price_factor
    : null;
  return orig !== null ? `${trim(pf)}x→${trim(orig)}x` : `${trim(pf)}x`;
}

/** Same trailing-zero trim as priceFactorHint (shared by the promo branch; a separate function keeps the two branches decoupled). */
function trimFactor(n: number): string {
  return n.toFixed(2).replace(/\.?0+$/, "");
}

/**
 * Catalog metadata → selector-row badge (an {en,zh} pair the host renders in the current
 * language; mirrors the official CLI's "New"/"Free"/off-peak corner marks). Priority:
 * server off-peak promotion (badge ships its own bilingual copy, passed through) >
 * free (is_free) > New (tags); the badge slot is single, so the most actionable hit wins.
 */
function catalogBadge(m: { is_free?: unknown; tags?: unknown; promotion?: { badge?: unknown } }): ExtModelEntry["badge"] {
  const promo = m.promotion?.badge;
  if (promo && typeof promo === "object") {
    const b = promo as { en?: unknown; zh?: unknown };
    const en = typeof b.en === "string" && b.en.trim() ? b.en.trim() : "";
    const zh = typeof b.zh === "string" && b.zh.trim() ? b.zh.trim() : "";
    if (en || zh) return { en: en || zh, zh: zh || en };
  }
  if (m.is_free === true) return { en: "Free", zh: "免费" };
  if (Array.isArray(m.tags) && m.tags.some((t) => t === "new")) return { en: "New", zh: "New" };
  return undefined;
}

/**
 * 认证失效态：refresh_token 被拒（或刷新后仍 401/403/105）时记录最近一次原因。
 * 驱动两处用户可见面：`/login/status` 的 authState=missing（agent-manager 红徽章 +
 * 错误行，descriptor.extReportsAuthState）与聊天里回合收口的提示。任何一次认证调用
 * 成功（目录/额度）或受控登录成功即清除。
 */
let authBroken: string | null = null;

/** 错误是否指向"登录已失效"，而非网络/上游瞬时故障。 */
export function isAuthFailure(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  if (/refresh_token 被拒绝|登录已失效|login expired|请重新登录|"code"\s*:\s*"?105"?|(?:model\/list|token refresh) HTTP 40[13]/i.test(msg)) return true;
  // ACP lines: check the marker's own line instead of `\[acp\][^\n]*(401|403|unauthorized)`
  // (polynomial on repeated markers).
  const acp = msg.toLowerCase().indexOf("[acp]");
  if (acp < 0) return false;
  const nl = msg.indexOf("\n", acp);
  return /(?:401|403|unauthori[sz]ed)/i.test(msg.slice(acp, nl < 0 ? msg.length : nl));
}

function noteAuthFailure(error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  authBroken = msg;
  console.warn(`[aiti-qoder-agent] Qoder 登录已失效：${msg}`);
}

function clearAuthFailure(): void {
  authBroken = null;
}

/** 凭据文件存在且非空（与 manager 的 fs 探测同口径，供 status 的 authState 判定）。 */
function hasQoderCredentials(): boolean {
  return [".qoder-cn", ".qoder"].some((dir) => {
    try { return statSync(join(homedir(), dir, ".auth", "user")).size > 0; } catch { return false; }
  });
}

/** /login/status 的认证态合并（纯函数，供单测）：失效原因优先于文件探测。 */
export function loginStatusPatch(
  base: Record<string, unknown>,
  broken: string | null,
  hasCredentials: boolean,
): Record<string, unknown> {
  return {
    ...base,
    authState: broken || !hasCredentials ? "missing" : "ready",
    ...(broken ? { error: broken } : {}),
  };
}

/**
 * 模型目录核心（handle 方法与注册级静态 listModels 共用）：
 * 网关目录（WASM 签名拉取，client 可为 null——未就绪时静默降级为仅 pi 目录）
 * + pi 目录（models.json 实时扁平化，"pi" 分组）。当前模型置顶。
 * enable:false rows are no longer filtered out (2026-11-25 retrospective: with quota
 * exhausted the server disables every model, and filtering them all made the catalog
 * look broken) — keep them flagged disabled and let the host render them greyed; when
 * everything is disabled the selector shows why at a glance instead of leaving only
 * the pi catalog, misread as a code regression.
 */
/**
 * Effective context window shown on a catalog row: saved per-model preference wins,
 * then the extension feature fallback, then the catalog default, then the model-family
 * heuristic. Mirrors the session-info view's precedence so the picker and panel agree.
 */
function effectiveModelContextWindow(
  variant: QoderVariant,
  model: unknown,
  location: { configDir?: string },
): number | undefined {
  const key = model && typeof model === "object" && typeof (model as { key?: unknown }).key === "string"
    ? String((model as { key: string }).key)
    : "";
  const configured = key ? readConfiguredContextWindow(variant, key, location) : undefined;
  if (configured !== undefined) return configured;
  const feature = resolveContextWindowTokens(parseContextWindowSpec(contextWindowSpecString()), model);
  if (feature !== undefined) return feature;
  return defaultContextWindow(model) ?? qoderContextWindow(key);
}

async function qoderCatalog(
  client: QoderClient | null,
  current?: { id: string; provider: string },
  opts?: { variant?: QoderVariant; env?: Record<string, string | undefined> },
): Promise<ExtModelEntry[]> {
  const external: ExtModelEntry[] = [];
  if (client) {
    try {
      const location = opts?.variant ? qoderSettingsLocation(opts.env ?? process.env) : {};
      for (const m of await client.listModels()) {
        const hint = priceFactorHint(m);
        const badge = catalogBadge(m);
        const contextWindow = opts?.variant ? effectiveModelContextWindow(opts.variant, m, location) : undefined;
        external.push({
          id: m.key,
          provider: "qoder",
          label: m.display_name || m.key,
          source: "ext",
          ...(m.enable === false ? { disabled: true } : {}),
          ...(hint ? { hint } : {}),
          ...(badge ? { badge } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        });
      }
      clearAuthFailure(); // 目录拉取成功 = 认证可用
    } catch (e) {
      if (isAuthFailure(e)) noteAuthFailure(e);
      else console.warn("[aiti-qoder-agent] listModels failed:", e instanceof Error ? e.message : e);
    }
  }
  const piModels = await readPiModels();
  return withCurrentFirst(
    mergeModelCatalogs(external, piModels),
    current,
  );
}

/**
 * 目录内解析模型引用：id 精确命中优先，其次 label（大小写不敏感）。
 * qodercli 帧里回报的是 display_name（"Qwen3.8-Flash"）而不是目录 key（"qfmodel"），
 * 任何「按 id 比对目录」的逻辑都要先过这里，否则恒不命中。
 */
export function resolveCatalogEntry(
  models: ExtModelEntry[],
  ref?: { id: string } | null,
): ExtModelEntry | null {
  if (!ref?.id) return null;
  return models.find((m) => m.id === ref.id)
    ?? models.find((m) => typeof m.label === "string" && m.label.toLowerCase() === ref.id.toLowerCase())
    ?? null;
}

/**
 * 新建页静态目录：把「上次使用的模型」置顶（宿主前端取 list[0] 当默认项）。
 * 存量状态可能存的是 CLI display_name（老版本直接落 trackModel 的原始值），先按目录
 * 归一成 key 再前移，否则恒不命中 → 默认永远落回目录首行（qoder 是 auto）。
 */
export async function qoderStaticCatalog(
  client: QoderClient | null,
  stateKey: string,
  opts?: { variant?: QoderVariant; env?: Record<string, string | undefined> },
): Promise<ExtModelEntry[]> {
  const variant = opts?.variant
    ?? QODER_VARIANTS.find((v) => v.stateKey === stateKey)?.variant
    ?? "intl";
  const base = await qoderCatalog(client, undefined, { variant, env: opts?.env ?? process.env });
  const lastUsed = await readAgentLastUsedModel(stateKey);
  return withLastUsedFirst(base, resolveCatalogEntry(base, lastUsed)?.id ?? lastUsed?.id);
}

/**
 * qoder 模型族上下文窗口（getContextUsage 换算用）：qmodel_* 等自研命名窗口未
 * 公开——未命中返回 undefined（空轨态，不编数字）；claude/gpt 系转发名可判。
 */
export function qoderContextWindow(modelId?: string, configured?: number): number | undefined {
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) return configured;
  if (typeof modelId !== "string" || !modelId) return undefined;
  const m = modelId.toLowerCase();
  if (m.includes("gpt-5")) return 272_000;
  if (m.includes("gpt-4")) return 128_000;
  if (m.includes("claude")) return m.includes("[1m]") ? 1_000_000 : 200_000;
  if (m.includes("gemini")) return 1_000_000;
  return undefined; // qmodel_* 等自研模型不猜
}

/**
 * Per-session usage from the qodercli native transcript
 * (`~/.qoder{,-cn}/projects/<cwd-encoded>/<sid>.jsonl`). The ACP surface reports no
 * token counts (usage all zeros), but each assistant record's usage carries the real
 * `context_usage_ratio` (current context share, dropping after compaction) and
 * per-turn `credits` (actually charged). Neither is fabricated: ratio is only
 * converted to a percentage, credits only summed.
 */
type NativeSessionUsage = { percent?: number; credits?: number; model?: string };
const nativeUsageCache = new Map<string, { key: string; usage: NativeSessionUsage }>();

function scanNativeUsage(text: string, usage: NativeSessionUsage): void {
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"') && !line.includes('"model"') && !line.includes('"compact_boundary"')) continue;
    let rec: {
      type?: unknown;
      subtype?: unknown;
      model?: unknown;
      message?: { model?: unknown; usage?: Record<string, unknown> };
      compactMetadata?: Record<string, unknown>;
      compactUsage?: Record<string, unknown>;
    };
    try { rec = JSON.parse(line); } catch { continue; }
    // The CLI's own post-compaction size. A `/compact` prompt is not a model turn, so
    // no assistant usage_update follows it; without this the last pre-compaction ratio
    // would stand until the next message. The ratio on the boundary is the share
    // BEFORE compacting (= preTokens / window), so preTokens/ratio recovers the window
    // and postTokens/window is the new share. Line order keeps the newest record
    // authoritative, exactly like the assistant ratios below.
    if (rec?.type === "system" && rec.subtype === "compact_boundary") {
      const pre = rec.compactMetadata?.preTokens;
      const post = rec.compactMetadata?.postTokens;
      const before = rec.compactUsage?.context_usage_ratio;
      if (typeof pre === "number" && pre > 0 && typeof post === "number"
        && typeof before === "number" && before > 0) {
        usage.percent = Math.min(100, Math.max(0, (post / (pre / before)) * 100));
      }
      continue;
    }
    // runtime-config is written at session start; assistant records repeat the model.
    // Either is the CLI's own answer — the host start options often carry no model.
    if (typeof rec?.message?.model === "string" && rec.message.model) usage.model = rec.message.model;
    else if (rec?.type === "runtime-config" && typeof rec.model === "string" && rec.model) usage.model = rec.model;
    const u = rec?.message?.usage;
    if (!u || typeof u !== "object") continue;
    const ratio = u.context_usage_ratio;
    if (typeof ratio === "number" && Number.isFinite(ratio)) usage.percent = Math.min(100, Math.max(0, ratio * 100));
    const c = u.credits;
    if (typeof c === "number" && Number.isFinite(c)) usage.credits = (usage.credits ?? 0) + c;
  }
}

function readNativeSessionUsage(nativeSid: string): NativeSessionUsage | undefined {
  const fp = resolveNativeSessionFile(nativeSid);
  if (!fp) return undefined;
  try {
    const st = statSync(fp);
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = nativeUsageCache.get(fp);
    if (hit && hit.key === key) return hit.usage;
    const usage: NativeSessionUsage = {};
    if (st.size <= NATIVE_USAGE_SYNC_READ_MAX) {
      scanNativeUsage(readFileSync(fp, "utf8"), usage);
    } else {
      // Over the cap, read only the tail: the ratio is a tail fact; credits needs a
      // full sum, so when unavailable the whole entry is absent (never fabricated).
      scanNativeUsage(readTailText(fp, st.size, NATIVE_USAGE_TAIL_BYTES), usage);
      delete usage.credits;
    }
    nativeUsageCache.set(fp, { key, usage });
    return usage;
  } catch {
    return undefined;
  }
}

/** The CLI's answer when `/compact` is only available in its interactive TUI (see compact-gate.ts). */
const COMPACT_REFUSAL = /requires interactive UI|not available in ACP/i;

/**
 * Base capability table (NOT the final value: `steer`/`compact` are overridden per CLI by
 * the probe gates, see qoderCapabilitiesFor).
 */
const QODER_CAPABILITIES: SessionCapabilitiesLike = {
  // ACP 驱动（2026-11-13 重写）：运行中注入 = 在途 session/prompt 旁再发一条
  // session/prompt（CLI initialize 自报 `_meta.qoder.promptQueueing`，入队默认
  // priority:"next" → AgentLoop 工具间隙吸收）。能力位仍由 ACP 实跑探针开门
  // （tools/steer-probe-acp.mjs --record → steer-gate.ts）；无证据 = 运行中输入
  // 一律入本地 followUp 队列。
  steer: false,
  followUp: true,
  queueManage: true, // 共享层全 CRUD（followUp 组；steer 组只读——注入后归 CLI 自己的队列管）
  getMessages: true,
  // Context share: arrives opportunistically in ACP usage_update frames; when absent,
  // fall back to the native transcript's context_usage_ratio (the host has outlets in
  // both get_state and get_session_stats).
  contextUsage: true,
  // 2026-08 对 qodercli 1.1.17 取证：CC 族 control_request 支持 subtype "set_model"
  setModel: true,
  setThinkingLevel: false,
  fork: false,
  // 整段会话 fork（ACP session/fork）由 initialize 的 sessionCapabilities.fork 自报后开启； // cjk-ok
  // 与 entry 级 fork 无关，故 fork 保持 false。 // cjk-ok
  forkSession: false,
  renameSession: false,
  // Compact: ACP exposes no session/compact — the only channel is the CLI's own
  // `/compact` slash command sent as a session/prompt. ON by default: 1.1.87+
  // runs it, and a refusing binary (1.1.83) only prints its own error without a
  // model call, so no probe is required per install. A recorded ACP refusal for
  // this binary vetoes the bit (compact-gate.ts); the CLI's own auto-compaction
  // is unaffected either way.
  compact: true,
  executeBash: false,
  listTools: true,
  setActiveTools: false,
  navigateTree: false,
  deleteSession: false,
  getCommands: true,
  // CC 族 control_request/can_use_tool 双向（ask 应答通道）：⚠ bypass_permissions **不**等于
  // 「不再询问」——requiresUserInteraction 类工具（EnterPlanMode/ExitPlanMode/AskUserQuestion）
  // 照样发 can_use_tool（1.1.56 实测）。宿主不应答 = CLI 无超时永久等（本机事故会话挂 5 小时）。
  // 统一契约 interaction_request/respondInteraction（kind 驱动卡片；答案回填 updatedInput）。
  respondInteraction: true,
  // ---- 招牌能力 ----
  getUsage: true,
  listModels: true,
  fileAttachments: false,
  // 2026-09-19 探针实测：control_request/set_permission_mode 接受 default/acceptEdits/
  // dontAsk/bypassPermissions/auto **以及 plan**（plan 是独立的 planStateManager 开关，
  // 与权限档并存；只与 dontAsk 互斥），进出各发一帧 system/plan_mode_changed。
  // 旧记载「qodercli 无 plan 档」是在 bypass 档下没应答测出的假结论。运行时生效（长驻进程）。
  setPermissionMode: true,
  // TodoWrite working plan 只读镜像（共享层 task-list 从工具事件派生；协议无 todo 事件）。
  // 宿主 get_state.tasks = h.taskList?.() —— 方法存在性探测，capability 名必须等于方法名。
  taskList: true,
};

// ============================================================================
// UsageReport 组装（对齐 pi-web lib/session/types.ts UsageReport）
// ============================================================================

type QuotaBucketShape = { total?: number; cap?: number; used?: number; remaining?: number; percentage?: number; unit?: string };

type QoderQuotaResponse = {
  user_quota?: QuotaBucketShape;
  userQuota?: QuotaBucketShape;
  add_on_quota?: QuotaBucketShape;
  addOnQuota?: QuotaBucketShape;
  org_resource_package?: QuotaBucketShape;
  orgResourcePackage?: QuotaBucketShape;
  total_remaining?: number;
  totalRemaining?: number;
  total_usage_percentage?: number;
  totalUsagePercentage?: number;
  is_quota_exceeded?: boolean;
  isQuotaExceeded?: boolean;
  quota_exhausted?: boolean;
  expires_at?: number;
  expiresAt?: number;
  unit?: string;
  plan_name?: string;
  plan_tier_name?: string;
  user_type?: string;
  userType?: string;
};

function bucket(name: string, b?: QuotaBucketShape): { name: string; total?: number; used?: number; remaining?: number; usedPercent?: number } {
  const total = b?.total ?? b?.cap;
  const pct = typeof b?.percentage === "number"
    ? (b.percentage <= 1 ? Math.round(b.percentage * 100) : Math.round(b.percentage))
    : typeof total === "number" && typeof b?.used === "number" && total > 0
      ? Math.round((b.used / total) * 100)
      : undefined;
  return {
    name,
    ...(total !== undefined ? { total } : {}),
    ...(b?.used !== undefined ? { used: b.used } : {}),
    ...(b?.remaining !== undefined ? { remaining: b.remaining } : {}),
    ...(pct !== undefined ? { usedPercent: pct } : {}),
  };
}

/** 查询账号 credits/配额（经 WASM 解密凭据 → Bearer REST；fail-loud）。 */
export async function fetchQoderUsage(client: QoderClient): Promise<{
  provider: string;
  plan?: string;
  buckets: Array<{ name: string; total?: number; used?: number; remaining?: number; usedPercent?: number }>;
  credits?: { remaining?: number; used?: number; usedPercent?: number; unit?: string; expiresAt?: number };
  quotaExceeded?: boolean;
}> {
  const d = (await client.quotaUsage()) as QoderQuotaResponse;

  const buckets: Array<{ name: string; total?: number; used?: number; remaining?: number; usedPercent?: number }> = [];
  const uq = d.user_quota ?? d.userQuota;
  const aq = d.add_on_quota ?? d.addOnQuota;
  const op = d.org_resource_package ?? d.orgResourcePackage;
  if (uq) buckets.push(bucket("user_quota", uq));
  if (aq) buckets.push(bucket("add_on_quota", aq));
  if (op) buckets.push(bucket("org_resource_package", op));

  // API 无 total_remaining 字段时，合并所有配额桶的 remaining（基础 + 扩展包 + 组织包）
  let totalRemaining = d.total_remaining ?? d.totalRemaining;
  if (totalRemaining === undefined) {
    const defined = buckets.filter((b) => b.remaining !== undefined);
    if (defined.length) totalRemaining = defined.reduce((s, b) => s + (b.remaining ?? 0), 0);
  }
  const unit = d.unit ?? uq?.unit ?? aq?.unit ?? op?.unit;
  const expiresAt = d.expires_at ?? d.expiresAt;
  const exceeded = d.is_quota_exceeded ?? d.isQuotaExceeded ?? d.quota_exhausted;
  const totalUsagePct = d.total_usage_percentage ?? d.totalUsagePercentage;
  const usedPct = typeof totalUsagePct === "number"
    ? (totalUsagePct <= 1 ? Math.round(totalUsagePct * 100) : Math.round(totalUsagePct))
    : undefined;
  return {
    provider: client.region.name === "cn" ? "qoder-cn" : "qoder",
    ...(d.plan_tier_name || d.plan_name || d.user_type || d.userType ? { plan: d.plan_tier_name ?? d.plan_name ?? d.user_type ?? d.userType } : {}),
    buckets,
    credits: {
      ...(totalRemaining !== undefined ? { remaining: totalRemaining } : {}),
      ...(unit ? { unit } : {}),
      ...(expiresAt ? { expiresAt: expiresAt > 1e12 ? expiresAt : expiresAt * 1000 } : {}),
      ...(usedPct !== undefined ? { usedPercent: usedPct } : {}),
    },
    ...(exceeded ? { quotaExceeded: true } : {}),
  };
}

/**
 * pi-native user content for `liveHistory` (host `UserMessage` shape: text block + base64
 * image blocks). The mirror must carry the images: the host compares its optimistic bubble
 * with the loaded copy through `userMessageKey()`, which hashes every image block — a
 * text-only mirror fails that comparison, so the bubble (with its pictures) is replaced by
 * a picture-less one and the sent image disappears from the transcript.
 */
function historyUserContent(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
): string | Array<Record<string, unknown>> {
  if (!images?.length) return text;
  const content: Array<Record<string, unknown>> = text ? [{ type: "text", text }] : [];
  for (const img of images) {
    content.push({ type: "image", source: { type: "base64", media_type: img.mimeType, data: img.data } });
  }
  return content;
}

/** Bare native id of a handle id, collapsing a repeated agent prefix ("qodercn:qodercn:<uuid>"). */
function nativeIdOfComposite(id: string): string {
  const colon = id.indexOf(":");
  if (colon <= 0) return id;
  const repeated = `${id.slice(0, colon)}:`;
  let native = id.slice(colon + 1);
  while (native.startsWith(repeated)) native = native.slice(repeated.length);
  return native;
}

/** Peer session/prompt blocks → the liveHistory user-entry shape historyUserContent builds. */
function qoderPeerPromptContent(prompt: unknown): string | Array<Record<string, unknown>> {
  const blocks = Array.isArray(prompt) ? (prompt as Array<Record<string, unknown>>) : [];
  const text = blocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
  const images = blocks
    .filter((b) => b && b.type === "image" && typeof b.data === "string")
    .map((b) => ({ type: "image", source: { type: "base64", media_type: String(b.mimeType ?? "image/png"), data: b.data } }));
  if (!images.length) return text;
  return [...(text ? [{ type: "text", text }] : []), ...images];
}

/** Replayed user image chunk → pi image block (ACP carries {type:"image", data, mimeType}). */
function replayImageBlock(content: Record<string, unknown>): Record<string, unknown> | null {
  if (content.type !== "image" || typeof content.data !== "string" || !content.data) return null;
  const mimeType = typeof content.mimeType === "string" && content.mimeType ? content.mimeType : "image/png";
  return { type: "image", source: { type: "base64", media_type: mimeType, data: content.data } };
}

/**
 * `IndexedMessage.images` → pi image blocks for cold history replay. Inline base64 data
 * URLs stay inline; remote URLs (Qoder uploads a pasted screenshot to its own storage and
 * records the signed URL) become URL-sourced blocks the renderer loads directly.
 */
function seedHistoryImages(images: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(images)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const item of images) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { mime?: unknown; dataUrl?: unknown };
    const dataUrl = typeof rec.dataUrl === "string" ? rec.dataUrl : "";
    if (!dataUrl) continue;
    const inline = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (inline) {
      out.push({ type: "image", source: { type: "base64", media_type: inline[1], data: inline[2] } });
      continue;
    }
    if (/^https?:\/\//i.test(dataUrl)) {
      const mime = typeof rec.mime === "string" && rec.mime ? rec.mime : undefined;
      out.push({ type: "image", source: { type: "url", ...(mime ? { media_type: mime } : {}), url: dataUrl } });
    }
  }
  return out;
}

// ============================================================================
// QoderHandle —— 驱动 qodercli/qoderclicn（ACP: Agent Client Protocol over stdio）
// ============================================================================

/** 导出仅供单测直接驱动（宿主 loader 只消费 default 导出）。 */
/**
 * Injected by the pi-web core (`agent-starter`). Older hosts do not pass it — the
 * extension then keeps its historical `child_process.spawn`. With the detachable
 * variant the long-lived `--acp` process outlives pi-web and a reattach adopts it
 * (see `QoderHandle.adopt`).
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
    },
  ): Promise<ChildProcess>;
}

/** Adopt an already-live agent process (core recovery after a pi-web restart). */
export interface AttachedChildOptions {
  child: ChildProcess;
  sessionId: string;
  agentKey?: string;
}

/** Core signal: the wrapper's journal replay ended, live frames start here. */
const REPLAY_END_EVENT = "replay_end";

/** One entry of the persisted qoder history store (session-manager parse output). */
type SeedHistoryMessage = {
  role?: unknown;
  text?: unknown;
  model?: unknown;
  provider?: unknown;
  tool?: unknown;
  /** session-manager `IndexedMessage.thinking`: the reasoning that preceded this row. */
  thinking?: unknown;
  /** session-manager `IndexedMessage.images` ({mime, dataUrl}): data: URL or remote URL. */
  images?: unknown;
};

/**
 * IndexedMessage[] → liveHistory entries, without touching any handle state.
 *
 * Shared by seedHistory (append) and the adopt path (compare against a wrapper-journal
 * replay and replace when the store is longer), so the two cannot drift in shape.
 *
 * The session-manager store has no per-message model (only a session-level meta.model),
 * so replayed assistant rows would render the provider id ("aiti-qoder-agent") as their
 * model label. `fallbackModel` (the native transcript's message.model) fills that in.
 */
function seedHistoryEntries(messages: SeedHistoryMessage[], fallbackModel?: string): unknown[] {
  const out: unknown[] = [];
  const replay = createSeedToolReplay("qoder-tool");
  for (const m of messages) {
    const role = m.role === "assistant" ? "assistant" : "user";
    const model = (typeof m.model === "string" && m.model) || fallbackModel || "";
    const provider = typeof m.provider === "string" && m.provider ? m.provider : "aiti-qoder-agent";
    // Reasoning first, mirroring the live stream (thinking bubble before the text/tool card).
    const thinking = role === "assistant" && typeof m.thinking === "string" ? m.thinking : "";
    if (thinking.trim()) {
      out.push({ role, content: [{ type: "thinking", thinking }], model, provider });
    }
    const tool = role === "assistant" ? replay.entries(m.tool, { model, provider }) : null;
    if (tool) {
      out.push(...tool);
      continue;
    }
    const text = typeof m.text === "string" ? m.text : "";
    const images = role === "user" ? seedHistoryImages(m.images) : [];
    // An image-only prompt row is a real turn: replay it instead of dropping it.
    if (!text.trim() && images.length === 0) continue;
    out.push(
      role === "assistant"
        ? { role, content: [{ type: "text", text }], model, provider }
        : {
          role,
          content: images.length === 0
            ? text
            : [...(text ? [{ type: "text", text }] : []), ...images],
        },
    );
  }
  return out;
}

export class QoderHandle {
  source: string;
  /**
   * 能力表（ACP 驱动：steer 由 ACP 探针门控，未取证时运行中输入走本地队列）。 // cjk-ok
   * 非 readonly：initialize 会按本 CLI 自报的 sessionCapabilities.fork 打开 forkSession // cjk-ok
   * （gate 未命中时该表可能就是模块级 QODER_CAPABILITIES 本体，必须整体换新对象）。 // cjk-ok
   */
  capabilities: SessionCapabilitiesLike;
  /** 本会话 CLI 二进制路径（日志/排障用）。 */
  readonly cliPath: string;
  id: string;
  readonly cwd: string;
  readonly variant: "intl" | "cn";

  private child: ChildProcess;
  /** ACP JSON-RPC 传输层（session/prompt、session/cancel、set_mode/set_model 全走它）。 */
  private acp: AcpRpc | null = null;
  /** WASM 客户端（异步预热；就绪前 getUsage/getAvailableModels 静默降级）。 */
  private client: QoderClient | null;
  private listeners = new Set<Listener>();
  private aliveFlag = true;
  private running = false;
  /**
   * 在途 session/prompt 计数（主轮 + 运行中注入）。注入轮可能在主轮之后另起一段
   * agent loop——计数器归零才算整轮收口（agent_settled 只发一次，UI 不会在中途闪回空闲）。
   */
  private promptsInFlight = 0;
  /**
   * A turn another client of this wrapper is driving (multi-end access): adopted from live
   * session/update frames, settled by that client's own prompt response, which reaches us
   * as an unknown-id response (AcpRpc.onForeignResponse). Never set for our own turns.
   */
  private foreignTurn = false;
  /** 注入序号（steer 镜像 id 用；协议无 ack，镜像随该请求响应出队）。 */
  private steerSeq = 0;
  /** Injections still awaiting a response, keyed by mirror id. `abandoned` means the grace
   *  window expired and the turn was already settled — a late response must not re-settle. */
  private pendingSteers = new Map<string, { abandoned: boolean }>();
  /** Grace timer armed when the primary prompt settles while injections are still open. */
  private steerGraceTimer: ReturnType<typeof setTimeout> | null = null;
  /** CLI 在 initialize 里自报的 ACP prompt queueing 能力（`_meta.qoder.promptQueueing`）。 */
  private promptQueueing = false;
  private model: { id: string; provider: string } | undefined;
  /** Launch env captured at spawn (QODER_CONFIG_DIR isolation for model-preference writes). */
  private launchEnv: Record<string, string | undefined> | undefined;
  /** 最近一轮 usage（session/prompt 响应机会式提取；部分版本恒缺） */
  private lastUsage: {
    model?: string; inputTokens?: number; outputTokens?: number;
    cacheReadTokens?: number; cacheWriteTokens?: number;
  } | undefined;
  /** 上下文用量（agent 的 session/update:usage_update 帧：{used,size}，机会式）。 */
  private lastContextUsage: { tokens: number; contextWindow: number } | undefined;
  /** 会话累计用量（有 usage 帧才累加；getUsageTotals 数据源） */
  private usageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 };
  /** How long `session/cancel` may take to settle a prompt before the CLI is hard-stopped
   *  (tests may override). A long tool call can take well over 5s to acknowledge a cancel;
   *  killing the CLI there ends the whole session, so the window is 30s. */
  static CANCEL_SETTLE_TIMEOUT_MS = 30_000;
  /** 硬杀宽限（SIGTERM → 该时长后 SIGKILL）；测试可覆盖 */
  static HARD_KILL_GRACE_MS = 1_000;
  /** Live tool-call ledger: toolCallId → name/args + the ACP diff content needed for the result patch. */
  private toolCallOpen = new Map<string, { name: string; input: Record<string, unknown>; edits: ToolEdit[]; path?: string }>();
  /**
   * 未决应答账本（共享层 agent-interaction）：session/request_permission 进、respondInteraction 出。
   * 键集即「仍在等待应答的请求」——turn 收口 / markDead 时逐个 interaction_expired
   * 解锁前端；sidecar 落盘 + subscribe 重发解决「刷新/重建后卡片没了、CLI 还在等」。
   * ⚠ field 初始化器早于 ctor body（此刻 id 还是占位值）→ sidecar 路径惰性取 this.id。
   */
  private interactions = createInteractionLedger({
    emit: (e) => this.emit(e as unknown as Record<string, unknown>),
    // QODER_EXT_STATE_DIR pins the interactions root directly (tests/seeds: registration never ran).
    sidecarFile: () => {
      const root = process.env.QODER_EXT_STATE_DIR || interactionDir;
      return root && realSidOf(this.id) ? join(root, sidecarBase(this.id)) : undefined;
    },
    record: (n) => this.recordInteractionCustom(n),
  });
  /** Pending permission asks (interaction requestId → JSON-RPC id + options + response resolver).
   *  restored=true = waiter rebuilt from the wire sidecar after a handle rebuild: the original
   *  promise chain is dead, so the answer must go through the current transport (acp.respond). */
  private permissionWaiters = new Map<string, {
    rawId: number; allowOpt?: string; denyOpt?: string;
    resolve: (result: unknown) => void;
    restored?: boolean;
  }>();
  /** Wire map of pending permission asks (requestId → rawId + allow/deny optionId), persisted
   *  next to the interaction sidecar. After a handle rebuild (extension reload / idle-GC rebuild /
   *  backend-restart adopt) the new instance never saw the original request_permission frame (the
   *  old transport consumed it) — without this map the replayed card is unanswerable: observed
   *  2026-12-01, markDead answered the CLI "cancelled", the replayed card silently swallowed
   *  clicks and the turn stayed pinned until the user interrupted. */
  private permissionWire = new Map<string, { rawId: number; allowOpt?: string; denyOpt?: string }>();

  private wireFile(): string | undefined {
    // Same root as the ledger sidecarFile: QODER_EXT_STATE_DIR (tests/seeds) wins, prod uses interactionDir.
    const root = process.env.QODER_EXT_STATE_DIR || interactionDir;
    if (!root || !realSidOf(this.id)) return undefined;
    return join(root, sidecarBase(this.id).replace(/\.json$/, ".wire.json"));
  }

  private flushWire(): void {
    const file = this.wireFile();
    if (!file) return;
    try {
      if (this.permissionWire.size === 0) {
        try { rmSync(file, { force: true }); } catch { /* absent is fine */ }
        return;
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(Object.fromEntries(this.permissionWire)), "utf8");
    } catch (e) {
      console.warn(`[aiti-qoder-agent] wire sidecar write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Restore pending permission waiters after a rebuild: only for asks the shared ledger still
   *  tracks (sidecar not invalidated). */
  private restoreWireWaiters(): void {
    const file = this.wireFile();
    if (!file) return;
    let wire: Record<string, { rawId: number; allowOpt?: string; denyOpt?: string }>;
    try { wire = JSON.parse(readFileSync(file, "utf8")) as typeof wire; } catch { return; }
    const pending = new Set(this.interactions.pending().map((a) => a.requestId));
    for (const [requestId, entry] of Object.entries(wire)) {
      if (!pending.has(requestId) || !Number.isFinite(entry?.rawId)) continue;
      this.permissionWire.set(requestId, entry);
      this.permissionWaiters.set(requestId, { ...entry, resolve: () => {}, restored: true });
    }
  }
  /** 流式气泡双线（agent_thought_chunk / agent_message_chunk 各一条），收口时落 message_end。 */
  private thinkingAcc: { contentIndex: number; text: string } | null = null;
  private textAcc: { contentIndex: number; text: string } | null = null;
  private contentSeq = 0;
  private messageStarted = false;
  /** initialize→session/new|load 完成前不受理 prompt：等待者挂 Promise（事件驱动，非轮询）。 */
  private sessionReady = false;
  private readyWaiters: Array<() => void> = [];
  /** Host-index seed for an adopted session; mergeSourceHistory consumes it once. */
  sourceHistory: unknown[] | null = null;
  /** Hosting restart: replace partial live history with the previous handle's full copy. */
  restoreHistory(messages: unknown[]): void {
    if (!Array.isArray(messages) || messages.length <= this.liveHistory.length) return;
    this.liveHistory = messages.slice();
  }

  /**
   * Public readiness seam for hosting switches and read routes: resolves after
   * session/new|load AND, for an adopted handle, after the persisted history seed.
   *
   * An adopt sets `sessionReady` immediately (the ACP session already exists), so the
   * replay/history window used to be invisible to readers: the context route returned an
   * empty transcript and the page never re-read (2026-11-23 qoder: messages appeared, then
   * vanished / stayed empty on reopen).
   */
  async waitUntilReady(): Promise<void> {
    await this.waitSessionReady();
    if (this.historyReady) await this.historyReady;
  }

  /** bootstrap 完成前挂起；markDead 时放行（后半段 aliveFlag 检查会 fail-loud）。 */
  private waitSessionReady(): Promise<void> {
    if (this.sessionReady) return Promise.resolve();
    if (!this.aliveFlag) return Promise.reject(new Error("[aiti-qoder-agent] not running"));
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }
  /** session/load 历史回放窗口：update 静默采集进 liveHistory，不发直播帧。 */
  private loading = false;
  /**
   * Recovery session/load (prompt hit a CLI whose session was still loading): the replay
   * must be dropped, not appended to liveHistory — the history is already seeded and a
   * second copy would duplicate every turn. */
  private replayDiscard = false;
  /** Replay + history seed of an adopted handle: watchers wait on it via waitUntilReady. */
  private historyReady: Promise<void> | null = null;
  private releaseHistoryReady: (() => void) | null = null;
  /** session/load 历史回放的 assistant 文本累积（回放完成时落一条 liveHistory）。 */
  private replayAssistant = "";
  /** Thinking accumulated during replay. Dropping it erased every thinking block from the
   *  history on each reconnect/reopen: thinking only exists in the live stream (the replay
   *  gate used to collect the body text only). */
  private replayThinking = "";
  /** session/new|load 响应的 ACP 目录快照（权限档 + 模型清单）。 */
  private acpModes: { availableModes: Array<{ id: string; name?: string; description?: string }>; currentModeId?: string } | null = null;
  private acpModels: Array<{ modelId: string; name?: string; description?: string }> = [];
  /**
   * 会话级快照（原 init 帧）：commands = slash 目录（available_commands_update 喂），
   * permissionMode = CC 档名（ACP modeId 经映射）。
   */
  private commands: Array<{ name: string; description?: string; source: string }> = [];
  private permissionMode: string | undefined;
  /**
   * The mode this session should be in ("desired"), independent of what the CLI currently
   * reports. The CLI flips its own mode when it enters/leaves plan on its own, and on exit it
   * lands on `default` — so "one set_mode at bootstrap" is not a memory, it is a one-shot.
   * A user-chosen mode is stored here and re-asserted after the CLI drifts.
   */
  private desiredPermissionMode: string | undefined = "bypassPermissions";
  /** The CLI is inside its plan flow: never call set_mode here (it aborts the plan turn). */
  private planActive = false;
  /** A re-assert was deferred to the turn boundary (see noteDesiredModeDrift). */
  private reassertPending = false;
  /** In-flight attempts of the current re-assert (bounded: 2, then log and give up). */
  private reassertAttempts = 0;
  /**
   * Assistant text collector for the compact turn only (`compact()` fills it, the
   * stream handler appends). The CLI answers `/compact` either with a compaction
   * (no text at all) or with a refusal sentence — the latter must become an error,
   * not a silent success.
   */
  private compactTurnText: string | null = null;
  /** One-shot log: the CLI advertises `compact` while the ledger vetoes this binary. */
  private compactHintLogged = false;

  private resetStream(): void {
    this.thinkingAcc = null;
    this.textAcc = null;
    this.messageStarted = false;
    // Each assistant message restarts at block 0: the host reducer only accepts a
    // contentIndex up to the message's current length, so a segment that inherited
    // the previous message's counter rendered nothing.
    this.contentSeq = 0;
  }

  /**
   * 队列支持（共享层 backend-queue）：运行中输入的两种归宿，按 steer 门控分流——
   * 探针 pass（steerOn）→ 注 stdin（CLI 自己的消息队列，工具间隙消费，面板走 steer 镜像）；
   * 否则 → 入本地 followUp 队列（queue_update 上前端面板、可撤回，result 收口后 scheduleDrain 自动续轮）。
   * ⚠ 必须构造后建：`steer` 钩子的有无取决于探针门控，而门控要等 ctor 拿到 cliPath。
   * ⚠ field 初始化器早于 ctor body：id 此刻还是占位值，故 sidecar 路径惰性取 this.id。
   */
  private queueSupport: BackendQueue;
  get q(): BackendQueue {
    return this.queueSupport;
  }


  /**
   * 任务列表镜像（TodoWrite working plan，共享层 task-list）：协议没有 todo 事件，
   * 只能从工具调用入参/结果派生。变更 → task_update 上面板 + 快照落盘（休眠会话兜底）。
   * ⚠ field 初始化器早于 ctor body，回调只在后续 onLine 里触发，取 this.id 时已定。
   */
  private tasks = createTaskListMirror((todos) => {
    this.emit({ type: "task_update", todos });
    persistTaskSnapshot(this.id, todos);
  });

  constructor(
    id: string,
    child: ChildProcess,
    client: QoderClient | null,
    cwd = "",
    variant: "intl" | "cn" = "cn",
    cliPath = "",
  ) {
    this.id = id;
    this.child = child;
    this.client = client;
    this.cwd = cwd;
    this.variant = variant;
    this.source = `aiti-qoder-agent/${qoderVariant(variant).type}`;
    this.cliPath = cliPath;
    // ACP 驱动：steer = 在途 session/prompt 旁再发一条（CLI 自报 promptQueueing）。
    // 能力位与行为同一把门：只有 ACP 探针 pass 才给共享层挂 steer 钩子。
    const steerOn = steerProbePassed(steerProbeBook, cliPath, "acp");
    const compactOn = compactEnabled(compactProbeBook, cliPath);
    this.capabilities = withCompactGate(withSteerGate(QODER_CAPABILITIES, steerOn), compactOn);
    this.queueSupport = createBackendQueueSupport({
      isRunning: () => this.running || !this.aliveFlag,
      alive: () => this.aliveFlag,
      dispatch: (text, images) => this.prompt(text, images?.length ? { images: images as never } : {}),
      ...(steerOn ? { steer: (text, images) => this.injectSteer(text, images as never) } : {}),
      onEvent: (ev) => this.emit(ev),
      log: (m) => console.warn(`[aiti-qoder-agent] ${m}`),
      // steer 钩子缺省 = 运行中输入一律本地排队；开着时注入失败由共享层降级入队。
      persistence: createQueueFilePersistence(
        () => (queueStateDir ? join(queueStateDir, "queues", sidecarBase(this.id)) : undefined),
        (m) => console.warn(m),
      ),
    });
    // Multi-writer sync (wrapper ch4/ch0 → facade.peerStdin): peer user prompts.
    // The CLI queues concurrent session/prompt natively (promptQueueing), so no
    // remote-turn gating here — just materialize the peer user message (history
    // entry, live bubble when not in the replay window). Attached BEFORE the ACP
    // transport opens its stdout reader: the facade holds the journal replay
    // until the stdout reader lands, so replay order stays wire order.
    const facade = child as unknown as { peerStdin?: NodeJS.ReadableStream | null };
    this.detachPeerReader = lineReader(facade.peerStdin ?? null, (line) => this.onPeerLine(line), {
      onOverflow: (size) => console.log(`[aiti-qoder-agent] peer line overflow (${size} bytes)`),
    });
    // ACP JSON-RPC 传输层：session/update → 事件映射（onAcpNotification）；
    // agent 反向请求（session/request_permission 等）→ onAcpRequest。
    this.acp = new AcpRpc(child, {
      onRequest: (method, params, rawId) => this.onAcpRequest(method, params, rawId),
      onNotification: (method, params) => this.onAcpNotification(method, params),
      // Multi-end access (one wrapper, several pi-web instances) broadcasts the agent's
      // stdout to every client, so another instance's session/prompt response lands here
      // with an id this connection never issued. That response is the only settlement
      // signal for a turn we adopted without sending it (see adoptForeignTurn).
      onForeignResponse: (msg) => this.onForeignResponse(msg),
    }, (m) => console.log(`[aiti-qoder-agent] ${m}`));
    // 三个流必须挂 error 监听（加固 A2）：ECONNRESET/EPIPE 无监听器会崩宿主进程。
    child.stdout?.on("error", (err) => this.markDead(`stdout error: ${err.message}`));
    child.stderr?.on("error", (err) => console.log(`[aiti-qoder-agent] stderr error: ${err.message}`));
    child.stdin?.on("error", (err) => console.log(`[aiti-qoder-agent] stdin error: ${err.message}`));
    child.stderr?.on("data", (c: Buffer | string) => {
      const text = String(c).trim();
      if (text) console.log(`[aiti-qoder-agent] ${text.slice(0, 300)}`);
    });
    child.once("exit", (code) => {
      this.running = false;
      this.markDead(`process exited (${code ?? "signal"})`);
    });
    child.once("error", (err) => this.markDead(`process error: ${err.message}`));
    // 未决应答随会话恢复（上次进程被硬杀、没走到 markDead 收口的残留）：
    // 只读盘不发卡，卡片由 subscribe 时定向 replay 投递
    this.interactions.load();
    // Wire-map restore: a rebuilt instance knows nothing of the original request_permission frame;
    // without it the replayed card cannot be answered.
    this.restoreWireWaiters();
  }

  private markDead(reason: string, opts?: { preservePending?: boolean }): void {
    if (!this.aliveFlag) return;
    this.aliveFlag = false;
    this.detachPeerReader?.();
    this.detachPeerReader = undefined;
    this.acp?.close();
    this.promptsInFlight = 0; // 传输已关：在途请求永远不会再响应
    this.clearSteerGrace();
    this.pendingSteers.clear(); // injections die with the transport (reconnect resumes via the CLI's own queue)
    for (const w of this.readyWaiters.splice(0)) w(); // 挂起的 prompt 放行 → 后半段 aliveFlag 检查抛错
    
    if (opts?.preservePending) {
      // Instance replacement (detach: the child survives, a new instance adopts it) is NOT process
      // death: keep the pending asks in the sidecar + wire map so the adopting instance can still
      // answer them after restoreWireWaiters. Never write "cancelled" to the CLI here — that would
      // turn an authorization the user never gave into a denial.
      this.emit({ type: "session_backend_dead", reason });
      return;
    }
    // 未决权限请求随进程一起作废（resolve cancelled，避免 CLI 侧悬挂等响应）
    for (const [, w] of [...this.permissionWaiters.entries()]) {
      try { w.resolve({ outcome: { outcome: "cancelled" } }); } catch { /* 桩响应失败无害 */ }
    }
    this.permissionWaiters.clear();
    this.permissionWire.clear();
    this.flushWire();
    // 未决应答随进程一起作废：必须通知前端解锁（否则批准对话框挂在死会话上）
    this.interactions.failPending("dead");
    // 流式/工具账本清零：进程已死，未闭合的块与未配对的 tool_use 不再有未来（Map 留着是泄漏）
    this.toolCallOpen.clear();
    this.resetStream();
    this.q.dispose(); // 队列清空 + 停未决续轮（进程死了队列没有未来）
    this.emit({ type: "session_backend_dead", reason });
  }

  private emit(event: Record<string, unknown>): void {
    // 逐监听器隔离（加固 A3）：一个订阅者抛错不得漏帧、不得沿流回调裸抛
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (e) {
        console.error(`[aiti-qoder-agent] listener error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /**
   * 会话消息流记录（custom 消息，规范 §6 范式 / ACP 样板）：liveHistory 恒记录（刷新可回放），
   * 同时发 message_end 直播卡。
   */
  private pushOrEmitCustom(opts: { customType: string; content: string; details?: unknown }): void {
    const message = {
      role: "custom",
      customType: opts.customType,
      content: opts.content,
      display: true,
      ...(opts.details !== undefined ? { details: opts.details } : {}),
      timestamp: Date.now(),
    };
    this.liveHistory.push(message);
    this.emit({ type: "message_end", message });
  }

  /** 会话请求/决策写进消息流（规范 §6：ask 有卡有记录；allow 静默放行也留痕）。 */
  private recordInteractionCustom(note: InteractionRecord): void {
    const label = note.decision === "pending" ? "⏳ 等待应答"
      : note.decision === "allow" ? `✅ 已允许${note.note ? `（${note.note}）` : ""}`
        : note.decision === "deny" ? `⛔ 已拒绝${note.note ? `（${note.note}）` : ""}`
          : "🚫 已取消（回合结束）";
    const title = note.kind === "ask_user" ? "提问" : note.kind === "plan_approval" ? "方案审批" : note.toolName || "tool";
    const inputStr = summarizeToolInput(note.input);
    this.pushOrEmitCustom({
      customType: "🔐 会话请求",
      content: `${title}${inputStr ? ` — ${inputStr}` : ""}\n\n${label}`,
      details: { requestId: note.requestId, kind: note.kind, toolName: note.toolName, input: note.input, decision: note.decision },
    });
  }

  // ==========================================================================
  // ACP inbound: notifications (session/update, mode changes) and agent requests
  // (session/request_permission). Maps the ACP surface onto the host event
  // contract (message_start/update/end, toolCall/toolResult cards, task_update,
  // permission_mode_changed) — host sees no difference from the old stream-json era.
  // ==========================================================================

  private onAcpNotification(method: string, params: unknown): void {
    // 同一 ACP 进程可能有多个会话（session/fork 的产物）：只认本句柄的 sid， // cjk-ok
    // 否则子会话的 update/模式帧会漏进父会话的 transcript / 模式状态。 // cjk-ok
    const p = params as Record<string, unknown> | undefined;
    const forSid = typeof p?.sessionId === "string" ? p.sessionId : undefined;
    const ownSid = realSidOf(this.id);
    if (ownSid && forSid && forSid !== ownSid) return;
    if (method === "session/update") {
      const update = (params as Record<string, unknown> | undefined)?.update;
      if (update && typeof update === "object") this.onSessionUpdate(update as Record<string, unknown>);
      return;
    }
    if (method === "session/current_mode_update") {
      const modeId = String((params as Record<string, unknown> | undefined)?.currentModeId ?? "");
      if (modeId) this.applyPermissionMode(this.modeIdToCc(modeId));
      return;
    }
    // Unknown notifications (session/set_model_confirm etc.) are ignored.
  }

  /**
   * A turn we did not start is live on this wrapper: claim it so the running set, the
   * chat's streaming state and the elapsed timer all reflect reality. `foreignTurn`
   * makes the settlement path accept the response that belongs to another client.
   */
  private adoptForeignTurn(): void {
    this.running = true;
    this.foreignTurn = true;
    // Plain (not `resumed`): a real run start as far as every consumer is concerned.
    this.emit({ type: "agent_start", sessionId: this.id, model: this.model });
  }

  /**
   * A response for an id this connection never issued. Only a prompt response carries a
   * stopReason; anything else (set_model, session/load issued by another client) is not a
   * turn boundary and must leave the adopted turn alone.
   */
  private onForeignResponse(msg: { result?: unknown; error?: unknown }): void {
    if (!this.foreignTurn) return;
    const result = (msg.result ?? null) as Record<string, unknown> | null;
    const stopReason = result && typeof result.stopReason === "string" ? result.stopReason : null;
    if (!stopReason && !msg.error) return;
    this.foreignTurn = false;
    this.finishTurn(result);
  }

  private onSessionUpdate(u: Record<string, unknown>): void {
    if (this.replayDiscard) return;
    const kind = String(u.sessionUpdate ?? "");
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = (u.content ?? u.contentBlock ?? {}) as Record<string, unknown>;
      const text = typeof content.text === "string" ? content.text : "";
      if (!text) return;
      if (this.loading) {
        // session/load replay: silently accumulate into liveHistory, no live frames.
        // Thoughts accumulate too: dropping them erased every thinking block from the
        // transcript on each reopen (they never arrive again outside the live stream).
        if (kind === "agent_message_chunk") this.replayAssistant += text;
        else this.replayThinking += text;
        return;
      }
      if (kind === "agent_message_chunk") {
        // No running flag here: our own turn is set by sendPromptTurn and settled by its
        // response (a timed-out turn keeps streaming chunks, and claiming it then would
        // pin "running" forever — the bound is the response). A turn ANOTHER client is
        // driving was already adopted above, where a settlement path exists.
        if (this.compactTurnText !== null) this.compactTurnText += text;
        this.appendChunk("text", text);
      } else {
        this.appendChunk("thinking", text);
      }
      return;
    }
    if (kind === "user_message_chunk") {
      // session/load replay carries the user turns; live runs never send these.
      if (!this.loading) return;
      const content = (u.content ?? u.contentBlock ?? {}) as Record<string, unknown>;
      const text = typeof content.text === "string" ? content.text : "";
      this.flushStreamMessages(); // assistant replay segment before this user turn ends here
      // ACP replays one content block per chunk, so a prompt that carried a picture
      // arrives as text chunk(s) plus an image chunk. Fold the image into the user entry
      // right before it: a separate entry would show the picture as its own bubble.
      const image = replayImageBlock(content);
      if (image) {
        const last = this.liveHistory[this.liveHistory.length - 1] as { role?: unknown; content?: unknown } | undefined;
        if (last?.role === "user") {
          const prior = typeof last.content === "string"
            ? (last.content ? [{ type: "text", text: last.content }] : [])
            : Array.isArray(last.content) ? last.content : [];
          last.content = [...prior, image];
        } else {
          this.liveHistory.push({ role: "user", content: [image] });
        }
        return;
      }
      if (text.trim()) this.liveHistory.push({ role: "user", content: text });
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.onToolCallUpdate(u, kind === "tool_call");
      return;
    }
    if (kind === "plan") {
      // ACP native plan entries → task-list mirror (TodoWrite-derived in the old protocol).
      const entries = Array.isArray(u.entries) ? u.entries as Array<Record<string, unknown>> : [];
      const todos = entries.flatMap((e) => {
        const content = typeof e.content === "string" ? e.content.trim() : "";
        if (!content) return [];
        const status = e.status === "completed" ? "completed" : e.status === "in_progress" ? "in_progress" : "pending";
        const priority = e.priority === "high" ? "high" : e.priority === "low" ? "low" : "medium";
        return [{ content, status, priority } as Record<string, unknown>];
      });
      this.tasks.apply(todos as never);
      return;
    }
    if (kind === "available_commands_update") {
      const cmds = Array.isArray(u.availableCommands) ? u.availableCommands as Array<Record<string, unknown>> : [];
      this.commands = cmds.flatMap((c) => {
        const name = typeof c?.name === "string" ? c.name : "";
        if (!name) return [];
        return [{
          name,
          ...(typeof c.description === "string" && c.description ? { description: c.description } : {}),
          source: "skill",
        }];
      });
      // The catalogue is the CLI's own claim; when the ledger vetoes this binary the
      // two disagree, which is worth one line in the log (compact-gate.ts).
      if (!this.capabilities.compact && !this.compactHintLogged && this.commands.some((c) => c.name === "compact")) {
        this.compactHintLogged = true;
        console.log(
          `[aiti-qoder-agent] ${this.variant} CLI 自报 compact 斜杠命令，但 compact 账本记录了该二进制的 ACP 拒绝 → 手动压缩关闭` +
          "（二进制升级后重跑 node tools/compact-probe-acp.mjs --record 可复核）",
        );
      }
      return;
    }
    if (kind === "usage_update") {
      const used = Number(u.used);
      const size = Number(u.size);
      if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
        this.lastContextUsage = { tokens: used, contextWindow: size };
      }
      return;
    }
    // Unknown update kinds (agent_info_update, current_mode inside update, ...) are ignored.
  }

  /** tool_call (new call) / tool_call_update (progress/result) → host tool cards (方案 X). */
  private onToolCallUpdate(u: Record<string, unknown>, isCall: boolean): void {
    const id = String(u.toolCallId ?? "");
    const meta = (u._meta ?? {}) as Record<string, unknown>;
    const qmeta = (meta.qoder ?? {}) as Record<string, unknown>;
    // The real CLI tool name lives in _meta.qoder.toolName; `title` is a human-friendly label.
    const name = typeof qmeta.toolName === "string" && qmeta.toolName ? qmeta.toolName
      : typeof u.title === "string" && u.title ? u.title : "tool";
    if (isCall) {
      const diff = toolDiffContent(u);
      const { input, edits } = toolInputEdits(u.rawInput, diff, name);
      const alreadyCarded = id ? this.toolCallOpen.has(id) : false;
      if (id && !alreadyCarded) this.toolCallOpen.set(id, { name, input, edits, path: diff.path });
      // 任务列表主通道：TodoWrite 族工具入参（协议兜底；ACP 原生 plan 帧是第一通道）
      this.tasks.fromToolEvent(name, input);
      const status = String(u.status ?? "pending");
      // 出卡：pending/in_progress 直播即时出；completed（含 session/load 回放的单帧态）
      // 也必须出卡——只有 toolResult 没有调用卡时，刷新回放会变成匿名结果行。
      const model = this.effectiveModel();
      const cardMsg = {
        role: "assistant",
        content: [{ type: "toolCall", toolCallId: id, toolName: name, input }],
        model: model?.id ?? "",
        provider: model?.provider ?? "aiti-qoder-agent",
        timestamp: Date.now(),
      };
      if (!alreadyCarded) {
        // A tool call answers the reasoning/text streamed before it. Flush that segment
        // first: the card's message_end closes the host's streaming bubble, so waiting
        // for turn end dropped everything after the first call and stacked the whole
        // turn's thinking after its last tool result. Replay accumulates separately.
        if (this.loading) this.flushReplayAssistant();
        else this.flushStreamMessages();
        this.liveHistoryPush(cardMsg);
        if (!this.loading) this.emit({ type: "message_end", message: cardMsg });
      }
      // Synthesize pi-native tool events: the host's run-activity tracker and the
      // page's phase chip read tool_execution_* only, so a card-only stream left the
      // status line on "Waiting for model" and the sidebar run summary on "thinking".
      // Same start/end-only contract as aiti-acp-agent (no update: ACP streams no
      // partial result).
      if (id && !alreadyCarded && !this.loading) {
        this.emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args: input });
      }
      if (status === "completed" || status === "failed") {
        this.toolCallOpen.delete(id);
        this.emitToolResult(id, name, input, u, edits, diff.path);
        if (id && !this.loading) this.emit({ type: "tool_execution_end", toolCallId: id, toolName: name });
      }
      return;
    }
    // tool_call_update
    const status = String(u.status ?? "");
    if (status !== "completed" && status !== "failed") return; // in_progress etc.
    const open = this.toolCallOpen.get(id);
    this.toolCallOpen.delete(id);
    const endName = open?.name ?? name;
    this.emitToolResult(id, endName, open?.input ?? {}, u, open?.edits ?? [], open?.path);
    if (id && !this.loading) this.emit({ type: "tool_execution_end", toolCallId: id, toolName: endName });
  }

  private emitToolResult(id: string, name: string, input: unknown, u: Record<string, unknown>, edits: ToolEdit[] = [], path?: string): void {
    // content[] blocks (text/diff) or rawOutput — same fallback chain as the old tool_result path.
    const blocks = Array.isArray(u.content) ? u.content as Array<Record<string, unknown>> : [];
    const resultDiff = toolDiffContent(u);
    const texts: string[] = [];
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      const inner = (b.content ?? b) as Record<string, unknown>;
      if (typeof inner.text === "string") texts.push(inner.text);
      else if (typeof b.rawText === "string") texts.push(b.rawText);
      else if (inner.type === "diff" && isToolEdit(inner)) continue; // drawn as a patch below
      else if (b.type === "diff") texts.push(`[diff] ${typeof b.path === "string" ? b.path : ""}`);
    }
    if (!texts.length && typeof u.rawOutput === "string") texts.push(u.rawOutput);
    const outText = texts.join("\n").trim();
    const isError = u.status === "failed";
    // 任务列表第二通道（input 优先、output 兜底）：部分 CLI 把新列表回显在结果里
    this.tasks.fromToolEvent(name, input, outText);
    // The host hides an edit card's arguments once its result arrives and draws the
    // result's diff instead — without a patch the user sees only the CLI's one-line text.
    const patch = isError || !isEditLike(name) ? null
      : editsPatch(path ?? resultDiff.path, edits.length ? edits : resultDiff.edits);
    const resultMsg = {
      role: "toolResult",
      ...(id ? { toolCallId: id } : {}),
      ...(name ? { toolName: name } : {}),
      content: [{ type: "text", text: (outText || (isError ? EMPTY_TOOL_ERROR : EMPTY_TOOL_OUTPUT)).slice(0, 4000) }],
      ...(patch ? { details: { patch } } : {}),
      ...(isError ? { isError: true } : {}),
      timestamp: Date.now(),
    };
    this.liveHistory.push(resultMsg);
    if (!this.loading) this.emit({ type: "message_end", message: resultMsg });
  }

  // ---- streaming bubbles (thinking / text lines), closed at turn end ----

  private ensureMessageStart(): void {
    if (this.messageStarted) return;
    this.messageStarted = true;
    const model = this.effectiveModel();
    this.emit({
      type: "message_start",
      role: "assistant",
      message: { role: "assistant", content: [], model: model?.id ?? "", provider: model?.provider ?? "aiti-qoder-agent" },
    });
  }

  private appendChunk(kind: "text" | "thinking", text: string): void {
    this.ensureMessageStart();
    let acc = kind === "text" ? this.textAcc : this.thinkingAcc;
    if (!acc) {
      acc = { contentIndex: this.contentSeq++, text: "" };
      if (kind === "text") this.textAcc = acc; else this.thinkingAcc = acc;
      this.emit({ type: "message_update", assistantMessageEvent: { type: kind === "thinking" ? "thinking_start" : "text_start", contentIndex: acc.contentIndex } });
    }
    acc.text += text;
    this.emit({
      type: "message_update",
      // top-level delta feeds the adapter's partialText snapshot (reconnect backfill)
      ...(kind === "text" ? { delta: text } : {}),
      assistantMessageEvent: { type: kind === "thinking" ? "thinking_delta" : "text_delta", contentIndex: acc.contentIndex, delta: text },
    });
  }

  /** PeerStdin reader disposer (mirrored peer prompts / journal stdin history). */
  private detachPeerReader?: () => void;

  /**
   * Peer traffic from the shared wrapper (mirrored stdin + stdin journal
   * replay). Read-only: the origin already wrote these lines to the agent, and
   * the CLI queues concurrent prompts natively, so this only materializes the
   * peer user message (history entry; live bubble outside the replay window).
   */
  private onPeerLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.method !== "session/prompt") return;
    const params = (msg.params ?? {}) as { sessionId?: string; prompt?: unknown };
    const nativeId = nativeIdOfComposite(this.id);
    if (nativeId && params.sessionId && params.sessionId !== nativeId) return;
    // A peer client started a turn on this shared wrapper (multi-end access): adopt it
    // so running/streaming reflect reality even though the request — and its response —
    // belong to the peer. The response reaches us as an unknown-id stdout frame and
    // settles the adopted turn (onForeignResponse → finishTurn). Never during a
    // session/load replay (`loading` = history, not live).
    if (!this.loading && !this.running) this.adoptForeignTurn();
    this.flushReplayAssistant();
    const content = qoderPeerPromptContent(params.prompt);
    this.liveHistory.push({ role: "user", content });
    if (!this.loading) this.emit({ type: "message_end", message: { role: "user", content } });
  }

  /** session/load replay tail: accumulated assistant text lands as one liveHistory entry. */
  private flushReplayAssistant(): void {
    const model = this.effectiveModel();
    // Thinking first: live flushes emit the thinking bubble before the text bubble for a turn.
    if (this.replayThinking.trim()) {
      this.liveHistory.push({
        role: "assistant",
        content: [{ type: "thinking", thinking: this.replayThinking }],
        model: model?.id ?? "",
        provider: model?.provider ?? "aiti-qoder-agent",
      });
    }
    this.replayThinking = "";
    if (this.replayAssistant.trim()) {
      this.liveHistory.push({
        role: "assistant",
        content: [{ type: "text", text: this.replayAssistant }],
        model: model?.id ?? "",
        provider: model?.provider ?? "aiti-qoder-agent",
      });
    }
    this.replayAssistant = "";
  }

  /** Turn-end flush: bubble thinking/text lines as message_end entries (live history order). */
  private flushStreamMessages(): void {
    const flushOne = (acc: { contentIndex: number; text: string } | null, kind: "thinking" | "text") => {
      if (!acc) return;
      this.emit({
        type: "message_update",
        assistantMessageEvent: { type: kind === "thinking" ? "thinking_end" : "text_end", contentIndex: acc.contentIndex, content: acc.text },
      });
      if (acc.text.trim()) {
        const block = kind === "thinking" ? { type: "thinking", thinking: acc.text } : { type: "text", text: acc.text };
        const model = this.effectiveModel();
        const groupMsg = {
          role: "assistant",
          content: [block],
          model: model?.id ?? "",
          provider: model?.provider ?? "aiti-qoder-agent",
          timestamp: Date.now(),
        };
        this.liveHistoryPush(groupMsg);
        this.emit({ type: "message_end", message: groupMsg });
      }
    };
    flushOne(this.thinkingAcc, "thinking");
    flushOne(this.textAcc, "text");
    this.resetStream();
  }

  // ---- agent→client requests ----

  private onAcpRequest(method: string, params: unknown, rawId: number): Promise<unknown> | unknown {
    if (method === "session/request_permission") {
      return this.handlePermissionRequest(params as Record<string, unknown>, rawId);
    }
    // fs/* should never arrive (initialize declares no fs capabilities) — fail loudly so
    // silent client-side execution expectations never appear.
    throw new Error(`[aiti-qoder-agent] unsupported agent request: ${method}`);
  }

  /**
   * Does this ask fall under the accept-all policy (answer it without a card)?
   *
   * Three gates, all required: the policy feature is not `ask`; the desired mode is a trust
   * mode (accept-all was chosen for this session); the ask is an ordinary tool authorization.
   * Plan approvals, questions, and the plan-mode toggle stay with the user — auto-answering
   * them would skip the only interaction through which a human sees the plan.
   */
  private shouldAutoAllow(kind: string, toolName: string | undefined): boolean {
    if (permissionPolicyIsAsk()) return false;
    if (!this.desiredPermissionMode || !QoderHandle.TRUST_MODES.has(this.desiredPermissionMode)) return false;
    if (this.planActive || this.permissionMode === "plan") return false;
    if (kind !== "tool_auth") return false;
    const name = String(toolName ?? "").replace(/[^a-z]/gi, "").toLowerCase();
    if (name === "enterplanmode" || name === "exitplanmode") return false;
    return true;
  }

  /**
   * session/request_permission → interaction ledger (kind-derived cards, same UX as the
   * old can_use_tool path). The JSON-RPC response stays pending until respondInteraction
   * (or turn end / death) settles it.
   */
  private handlePermissionRequest(params: Record<string, unknown>, rawId: number): Promise<unknown> {
    const options = Array.isArray(params.options) ? params.options as Array<Record<string, unknown>> : [];
    // Pick allow/deny options by ACP kind (allow_once/allow_always vs deny_once/reject_once).
    const kindOf = (o: Record<string, unknown> | undefined) => String(o?.kind ?? o?.optionKind ?? "");
    const allowOpt = options.find((o) => kindOf(o).startsWith("allow"))?.optionId as string | undefined;
    const denyOpt = options.find((o) => kindOf(o).startsWith("deny") || kindOf(o).startsWith("reject"))?.optionId as string | undefined;
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const tcMeta = ((toolCall._meta ?? {}) as Record<string, unknown>).qoder as Record<string, unknown> | undefined;
    const toolName = (typeof tcMeta?.toolName === "string" && tcMeta.toolName)
      || (typeof toolCall.title === "string" ? toolCall.title : undefined);
    const input = toolCall.rawInput ?? {};
    const requestId = `perm-${rawId}`;
    const kind = deriveAskKind(toolName, input);
    const questions = (input as Record<string, unknown> | undefined)?.questions;
    const plan = typeof (input as Record<string, unknown> | undefined)?.plan === "string"
      ? ((input as Record<string, unknown>).plan as string)
      : undefined;
    // One line per ask: the options table drives allow/deny mapping — when the CLI sends
    // non-standard kinds (neither allow* nor deny*/reject*), both stay undefined and every
    // answer degrades to "cancelled" (CLI auto-denies). This log makes that instantly visible.
    console.log(`[aiti-qoder-agent] request_permission id=${rawId} tool=${toolName ?? "?"} kind=${kind} options=${JSON.stringify(options)}`);
    // Accept-all fallback: the CLI sometimes asks anyway (a turn started before a mode switch
    // landed, a silent reset, a resumed session that bootstrapped late). Answering here keeps
    // the session from degrading into per-tool approval cards, and re-asserts the mode that
    // the CLI apparently forgot. Interactive asks (plan approval / questions / entering or
    // leaving plan) are never auto-answered — those are the plan flow, not permissions.
    if (this.shouldAutoAllow(kind, toolName)) {
      const optionId = allowOpt;
      if (optionId) {
        const label = "auto (accept-all)";
        this.recordInteractionCustom({ requestId, kind, toolName, input, decision: "allow", note: label });
        console.log(`[aiti-qoder-agent] request_permission id=${rawId} auto-allowed tool=${toolName ?? "?"} option=${optionId}`);
        // Drift check on the same signal: an ask arriving while the desired mode is accept-all
        // almost always means the CLI lost the mode. Re-assert at the next boundary.
        if (this.desiredPermissionMode && this.permissionMode !== this.desiredPermissionMode) {
          this.noteDesiredModeDrift(String(this.permissionMode ?? ""));
        }
        return Promise.resolve({ outcome: { outcome: "selected", optionId } });
      }
    }
    this.interactions.open({ requestId, kind, toolName, input, ...(questions ? { questions: questions as InteractionQuestion[] } : {}), ...(plan ? { plan } : {}) });
    const waiterEntry = { rawId, allowOpt, denyOpt };
    this.permissionWire.set(requestId, waiterEntry);
    this.flushWire();
    return new Promise<unknown>((resolve) => {
      this.permissionWaiters.set(requestId, { ...waiterEntry, resolve });
    });
  }

  private liveHistory: unknown[] = [];
  private liveHistoryPush(entry: unknown): void {
    this.liveHistory.push(entry);
  }

  static async start(opts: {
    sessionId?: string;
    cwd?: string;
    extraArgs?: string[];
    variant: "intl" | "cn";
    client?: QoderClient | null;
    model?: { provider: string; id: string };
    /** P2 协议委托：成员级启动包装（custom-agent 路径），优先于 extman spawn.* feature。 */
    launchOverride?: LaunchOverride;
    /** Injected by the pi-web core (detachable hosting); absent = plain spawn. */
    agentStarter?: AgentStarterLike;
    /** Core recovery: adopt this live process instead of spawning. */
    attached?: AttachedChildOptions;
  }): Promise<QoderHandle> {
    if (opts.attached) return QoderHandle.adopt(opts, opts.attached.child, opts.attached.sessionId);
    // env 覆盖 > PATH > 安装位兜底（Windows qoderclicn 常不在 PATH）；均未命中留约定名让 spawn fail-loud
    const cli = resolveQoderCli(opts.variant) ?? qoderLoginBin(opts.variant);
    const { agentKey, stateKey } = qoderVariant(opts.variant);
    // Callers hand back the requested composite id as sessionId when it was
    // itself double-prefixed ("qodercn:qodercn:<uuid>"). The CLI only knows the
    // bare uuid: forwarding the prefix makes session/load reject the session and
    // every reopen spawns another orphaned process.
    let loadSid = opts.sessionId;
    if (loadSid) {
      const repeated = `${agentKey}:`;
      while (loadSid.startsWith(repeated)) loadSid = loadSid.slice(repeated.length);
    }
    // 种子模型：显式指定 > 状态文件恢复（重开会话不丢上次切换）；同族 CC CLI，--model 同款
    let seedModel = opts.model?.id;
    if (!seedModel && loadSid) {
      const restored = await readExtModelState(stateKey, `${agentKey}:${loadSid}`);
      if (restored?.selected?.id) seedModel = restored.selected.id;
    }
    // 新会话（无显式模型/无同会话恢复）→ 该 agent 上次使用的模型（per-agent last used）
    // ⚠ 仅新会话：resume 会话模型以 CLI 自身为准，不用 agent 级默认覆盖
    if (!seedModel && !loadSid) {
      const lastUsed = await readAgentLastUsedModel(stateKey);
      if (lastUsed?.id) seedModel = lastUsed.id;
    }
    // 接管既有会话：一次读取（session-manager 权威存储）同时拿到「原 cwd」与「历史」。
    // cwd 必须以原会话归属为准——qodercli 的 --resume 只在 cwd 对应的项目目录里找历史，
    // 回退到 pi-web 进程 cwd 会报「会话不存在」（URL 直开 / ?session= 恢复都不带 cwd）。
    const external = loadSid ? await parseExternalSession(`${agentKey}:${loadSid}`) : null;
    const metaCwd = typeof external?.meta?.cwd === "string" ? external.meta.cwd.trim() : "";
    const cwd = opts.cwd || metaCwd || process.cwd();
    // ACP 驱动（qoderclicn 1.1.81+ 移除 stream-json SDK worker 的入站控制通道）：
    // 长驻 `--acp` 进程，控制面走 JSON-RPC（session/prompt、session/cancel、set_mode/set_model）。
    // 起步最大权限在 bootstrap 里用 session/set_mode("yolo") 设置（对应原 --permission-mode
    // bypass_permissions）；模型种子在 bootstrap 里 session/set_model。
    const args = [
      "--acp",
      ...(opts.extraArgs ?? []),
    ];
    // P1' 启动包装（docs/aiti-custom-agent-plan.md）：extman spawn.command/spawn.argsPrefix，缺省 = 行为不变
    // P2：launchOverride（custom-agent 委托路径）优先于 extman feature
    const ov = opts.launchOverride;
    const launch = resolveCliLaunch({
      defaultCommand: cli,
      command: ov?.command?.trim() || spawnCommand("aiti-qoder-agent") || undefined,
      argsPrefix: ov?.argsPrefix?.length ? ov.argsPrefix : parseArgsLines(spawnArgsPrefix("aiti-qoder-agent")).args,
      driverArgs: args,
      env: agentSpawnEnv({ extId: "aiti-qoder-agent", envList: spawnEnvList("aiti-qoder-agent") }),
      memberEnv: ov?.env,
      bridge: ov?.bridge,
      cwd,
      warn: (m) => console.log(`[aiti-qoder-agent] ${m}`),
    });
    const modelKey = opts.model?.id ?? seedModel;
    await applyConfiguredContextWindow({
      variant: opts.variant,
      client: opts.client ?? sharedClient,
      model: modelKey ? { id: modelKey, provider: opts.model?.provider } : undefined,
      env: launch.env as Record<string, string | undefined>,
    });
    // One native key shared by the detached registry and the provisional handle id
    // (the ACP session id only arrives with the session/new response).
    const nativeKey = loadSid ?? `${PLACEHOLDER_MARK}${randomUUID()}`;
    const child = opts.agentStarter
      ? await opts.agentStarter.spawn(launch.command, launch.args, {
          windowsHide: true,
          cwd,
          env: launch.env as Record<string, string>,
          agentKey,
          sessionId: nativeKey,
        })
      : spawn(launch.command, launch.args, {
          windowsHide: true,
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: launch.env,
        });
    const provisionalId = `${agentKey}:${nativeKey}`;
    // cliPath 传 CLI 本体（不是启动包装）：steer 门控的证据键要落在实际执行注入的二进制上，
    // spawn.command/launchOverride 只是外层 wrapper，换 wrapper 不该让探针结论失效。
    const handle = new QoderHandle(provisionalId, child, opts.client, cwd, opts.variant, cli);
    handle.launchEnv = launch.env as Record<string, string | undefined>;
    if (seedModel) handle.model = { id: seedModel, provider: "qoder" };
    // Hosting switch restarts the process: if the CLI's session/load replay is
    // empty, fall back to the source index so the reopened session is not blank.
    if (Array.isArray(external?.messages) && external.messages.length > 0) {
      handle.sourceHistory = external.messages as typeof handle.sourceHistory;
    }
    // 接管既有会话：历史由 session/load 的 CLI 回放填充（比宿主索引 seedHistory 更权威——
    // 宿主侧历史是 CLI 会话的投影，双喂会重复）。metaCwd 已保证 load 在原项目目录里进行。
    // 启动即写状态文件（pi 目录快照 + selected），引导外部 agent
    handle.persistModelState();
    // ACP 握手 + 会话引导（异步不阻塞 start 返回；失败 → markDead → 前端复位）
    void handle.startSession({ sessionId: loadSid, seedModel });
    return handle;
  }

  /**
   * Recovery: adopt the still-open `--acp` process the core reattached to.
   *
   * ACP is a stateful JSON-RPC stream, so the adopted handle must behave as the
   * SAME logical client that just reconnected: the agent sees one continuous stdio,
   * and re-running `initialize`/`session/new` would create a second session.
   * Therefore: no bootstrap (the negotiated session id is already known), and the
   * wrapper's journal replay is consumed as history — `loading` keeps
   * `session/update` frames out of the live stream until the replay boundary
   * (`replay_end`) arrives. Replayed responses carry request ids this client never
   * issued, so `AcpRpc` drops them (pending-map miss); replayed permission requests
   * stay answerable — a request that was genuinely pending before the restart is
   * exactly what this feature is meant to preserve.
   */
  private static adopt(
    opts: {
      cwd?: string;
      variant: "intl" | "cn";
      client?: QoderClient | null;
      model?: { provider: string; id: string };
    },
    child: ChildProcess,
    nativeSessionId: string,
  ): QoderHandle {
    const cli = resolveQoderCli(opts.variant) ?? qoderLoginBin(opts.variant);
    const { agentKey } = qoderVariant(opts.variant);
    const handle = new QoderHandle(`${agentKey}:${nativeSessionId}`, child, opts.client, opts.cwd || process.cwd(), opts.variant, cli);
    if (opts.model?.id) handle.model = { id: opts.model.id, provider: "qoder" };
    // The ACP session already exists in the live process: no handshake to replay.
    handle.sessionReady = true;
    handle.loading = true; // replay = history, not live streaming
    // Readers (context/state/hosting) wait for this, not just sessionReady: the replay tail
    // and the history seed are what make the transcript complete.
    handle.historyReady = new Promise<void>((resolve) => { handle.releaseHistoryReady = resolve; });
    let replayEnded = false;
    const endReplay = async () => {
      if (replayEnded) return;
      replayEnded = true;
      handle.loading = false;
      handle.flushStreamMessages();
      handle.flushReplayAssistant();
      // The wrapper journal replays a bounded tail of the PREVIOUS client's live frames.
      // After an adopt that tail is often shorter than the authoritative history store
      // (observed 2026-11-23: replay landed 1 frame while the store held the whole
      // conversation), and the old "seed only when the replay is empty" guard left the
      // page with an empty/partial transcript — history visibly disappeared after a
      // reconnect. Compare the two and let the longer one win: seed appends (empty
      // replay), restoreHistory replaces (store longer; it only ever grows).
      // AWAIT the seed: readiness (waitUntilReady / the context read's waitSessionReady) must
      // not resolve before the transcript exists, or the page projects an empty history and
      // never re-reads. The parse is local (ms) and failure is harmless.
      try {
        const external = await parseExternalSession(`${agentKey}:${nativeSessionId}`);
        const stored = Array.isArray(external?.messages) ? external.messages.length : 0;
        if (stored > 0) {
          const messages = external!.messages as SeedHistoryMessage[];
          // The store carries no per-message model; take it from the native transcript so
          // replayed rows show the model name, not the provider id.
          const fallbackModel = readNativeSessionUsage(nativeSessionId)?.model;
          if (handle.liveHistory.length === 0) handle.seedHistory(messages, fallbackModel);
          else {
            const mapped = seedHistoryEntries(messages, fallbackModel);
            if (mapped.length > handle.liveHistory.length) handle.restoreHistory(mapped);
          }
        }
      } catch { /* unreadable store: the replay tail is all we have */ }
      handle.releaseHistoryReady?.();
      handle.releaseHistoryReady = null;
      for (const w of handle.readyWaiters.splice(0)) w();
      // `resumed`: readiness announcement after an adopt, NOT a run start. A live run start
      // carries the plain shape; the frontend must not show "Waiting for model…" for this
      // one (an adopted idle backend otherwise looked like a run that never produced output).
      handle.emit({ type: "agent_start", sessionId: handle.id, model: handle.model, resumed: true });
    };
    const facade = child as unknown as { detachable?: unknown; on?: (event: string, listener: () => void) => unknown };
    if (facade.detachable === true && typeof facade.on === "function") {
      // Wrapper child: history arrives first, then the boundary.
      facade.on(REPLAY_END_EVENT, () => { void endReplay(); });
      // Older hosts predate the boundary event: the replay is one batch written
      // before any live traffic, so a short fallback keeps the session usable
      // (otherwise `loading` would swallow every update forever).
      setTimeout(() => {
        if (handle.loading) void endReplay();
      }, 3000).unref?.();
    } else {
      void endReplay(); // plain child: no journal, live from the start
    }
    return handle;
  }

  /**
   * ACP bootstrap: initialize → initialized → session/new | session/load → set_mode(yolo)
   * → set_model(seed). Failures land in markDead so the frontend settles (session_backend_dead)
   * instead of hanging on a half-open session. agent_start fires after the real sid is bound.
   */
  private async startSession(opts: { sessionId?: string; seedModel?: string }): Promise<void> {
    if (!this.acp) return;
    try {
      const init = await this.acp.request(
        "initialize",
        { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
        60_000,
      ) as Record<string, unknown> | null;
      const initMeta = ((init?.agentCapabilities as Record<string, unknown> | undefined)?._meta ?? {}) as Record<string, unknown>;
      const qoderMeta = (initMeta.qoder ?? {}) as Record<string, unknown>;
      this.promptQueueing = qoderMeta.promptQueueing === true;
      // Whole-session fork support is advertised by the agent at initialize
      // (agentCapabilities.sessionCapabilities.fork). Flip the bit only then:
      // an older CLI without it keeps the composer's Fork hidden. ACP capability
      // markers are empty objects (`fork: {}`), not `true` — absent means no.
      const sessionCaps = ((init?.agentCapabilities as Record<string, unknown> | undefined)?.sessionCapabilities ?? {}) as Record<string, unknown>;
      const forkAdvertised = sessionCaps.fork !== undefined && sessionCaps.fork !== false && sessionCaps.fork !== null;
      if (forkAdvertised) this.capabilities = { ...this.capabilities, forkSession: true };
      if (this.capabilities.steer && !this.promptQueueing) {
        console.warn(`[aiti-qoder-agent] steer 探针已通过但本 CLI 未自报 ACP promptQueueing — 注入将降级为本地队列`);
      }
      const cliVersion = String((init?.agentInfo as Record<string, unknown> | undefined)?.version ?? "");
      const stale = this.capabilities.steer && cliVersion ? steerEvidenceStale(steerProbeBook, this.cliPath, cliVersion) : null;
      if (stale) console.warn(`[aiti-qoder-agent] ${stale}`);
      const staleCompact = this.capabilities.compact && cliVersion
        ? compactEvidenceStale(compactProbeBook, this.cliPath, cliVersion)
        : null;
      if (staleCompact) console.warn(`[aiti-qoder-agent] ${staleCompact}`);
      this.acp.notify("initialized", {});
      const { agentKey } = qoderVariant(this.variant);
      if (opts.sessionId) {
        // 接管：session/load（cwd 已按原会话归属解析——CLI 只在原项目目录里找历史）
        this.loading = true;
        let res: Record<string, unknown> | null = null;
        // A hosting switch stops the previous qoder process right before this
        // one starts; the CLI briefly reports "The operation was aborted" while
        // releasing that session. One short retry avoids leaving the reopened
        // session dead on the first attempt (observed 2026-11-23).
        for (let attempt = 0; attempt < 2; attempt++) {
          const replayMark = this.liveHistory.length;
          try {
            res = await this.acp.request(
              "session/load", { sessionId: opts.sessionId, cwd: this.cwd || undefined, mcpServers: bridgeMcpServers() }, 150_000,
            ) as Record<string, unknown> | null;
            break;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (attempt === 0 && /aborted|locked|busy|conflict/i.test(message)) {
              // The failed attempt may already have streamed part of its replay into
              // liveHistory (the CLI emits updates before settling the request). Drop
              // that partial copy, or the retry's replay duplicates the transcript.
              this.liveHistory.length = replayMark;
              this.toolCallOpen.clear();
              this.replayAssistant = "";
              this.replayThinking = "";
              await new Promise((resolve) => setTimeout(resolve, 1500));
              continue;
            }
            throw error;
          }
        }
        this.applyAcpSessionMeta(res);
        this.loading = false;
        this.flushStreamMessages();
        this.flushReplayAssistant();
        this.mergeSourceHistory(opts.sessionId);
      } else {
        const res = await this.acp.request(
          "session/new", { cwd: this.cwd || undefined, mcpServers: bridgeMcpServers() }, 60_000,
        ) as Record<string, unknown> | null;
        const sid = String((res as { sessionId?: unknown } | null)?.sessionId ?? "");
        if (sid && !this.id.includes(sid)) {
          const oldId = this.id;
          this.id = `${agentKey}:${sid}`;
          this.emit({ type: "session_backend_ready", oldId, id: this.id });
          // 状态文件跟随换绑（模型选择持久化到真实 sid 名下）
          const { stateKey } = qoderVariant(this.variant);
          renameExtModelState(stateKey, oldId, this.id).then(() => this.persistModelState());
          // 队列 sidecar 随 id 换绑（占位 id 随机，不迁移则 new 前排队的条目崩溃后不可恢复）
          migrateSidecar(oldId, this.id);
        }
        this.applyAcpSessionMeta(res);
      }
      const sid = realSidOf(this.id) ?? undefined;
      // 起步最大权限（headless 长驻会话逐条审批太吵）；运行时仍可 set_mode 切换。
      try {
        await this.acp.request("session/set_mode", { sessionId: sid, modeId: "yolo" }, 15_000);
        this.applyPermissionMode("bypassPermissions");
      } catch (e) {
        console.warn(`[aiti-qoder-agent] set_mode(yolo) failed — staying on CLI default: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (opts.seedModel) {
        try {
          await this.acp.request("session/set_model", { sessionId: sid, modelId: opts.seedModel }, 15_000);
          this.trackModel(opts.seedModel, "restore");
        } catch (e) {
          console.warn(`[aiti-qoder-agent] set_model(${opts.seedModel}) failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      this.sessionReady = true;
      for (const w of this.readyWaiters.splice(0)) w();
      // `resumed`: readiness announcement after the session/load bootstrap, NOT a run
      // start — same contract as the adopt path's endReplay emit. Unflagged, every
      // consumer counted it as a run: merely OPENING an old session lit the chat's
      // running chip with a timer that never settled (no turn follows a mere open;
      // observed 2026-12-01), because the idle reconcile is throttled while the SSE
      // heartbeats and nothing ever delivers the missing agent_end.
      this.emit({ type: "agent_start", sessionId: this.id, model: this.model, resumed: true });
      // bootstrap 期间经共享层入队的 prompt（创建即发/早到消息）在此放行（幂等，空队列无害）
      this.q.scheduleDrain();
    } catch (e) {
      this.markDead(`acp bootstrap failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * session/load's replay is a bounded tail (observed: the last ~78 updates, starting
   * mid-turn), so a non-empty replay is NOT the whole transcript. The source index
   * parsed by session-manager holds every turn; mirror adopt(): keep whichever copy is
   * longer. Seeding only when the replay was empty left the page with one user prompt
   * and dropped the earlier turns entirely.
   */
  private mergeSourceHistory(nativeSessionId?: string): void {
    const source = this.sourceHistory;
    this.sourceHistory = null;
    if (!source?.length) return;
    if (this.liveHistory.length === 0) {
      this.seedHistory(source);
      return;
    }
    const fallbackModel = nativeSessionId ? readNativeSessionUsage(nativeSessionId)?.model : undefined;
    const mapped = seedHistoryEntries(source, fallbackModel);
    if (mapped.length > this.liveHistory.length) this.restoreHistory(mapped);
  }

  /** session/new|load 响应的目录快照（权限档清单 + 模型清单）。 */
  private applyAcpSessionMeta(res: Record<string, unknown> | null): void {
    if (!res || typeof res !== "object") return;
    const modes = res.modes as { availableModes?: unknown; currentModeId?: unknown } | undefined;
    if (modes && Array.isArray(modes.availableModes)) {
      this.acpModes = {
        availableModes: (modes.availableModes as Array<Record<string, unknown>>).flatMap((m) => {
          const id = typeof m?.id === "string" ? m.id : "";
          return id ? [{ id, ...(typeof m.name === "string" ? { name: m.name } : {}), ...(typeof m.description === "string" ? { description: m.description } : {}) }] : [];
        }),
        ...(typeof modes.currentModeId === "string" ? { currentModeId: modes.currentModeId } : {}),
      };
    }
    const models = res.models as { availableModels?: unknown } | undefined;
    if (models && Array.isArray(models.availableModels)) {
      this.acpModels = (models.availableModels as Array<Record<string, unknown>>).flatMap((m) => {
        const modelId = typeof m?.modelId === "string" ? m.modelId : "";
        return modelId ? [{ modelId, ...(typeof m.name === "string" ? { name: m.name } : {}), ...(typeof m.description === "string" ? { description: m.description } : {}) }] : [];
      });
    }
  }

  /** CC 档名 → ACP modeId（session/set_mode）。plan 在 ACP 面 unavailable（返回 undefined）。 */
  private ccToModeId(mode: string): string | undefined {
    const map: Record<string, string> = {
      default: "default", acceptEdits: "acceptEdits", auto: "auto",
      dontAsk: "dontAsk", bypassPermissions: "yolo", dont_ask: "dontAsk",
    };
    return map[mode];
  }

  /** ACP modeId → CC 档名（CLI 回显 / current_mode_update）。未知原样透传。 */
  private modeIdToCc(modeId: string): string {
    const map: Record<string, string> = {
      default: "default", acceptEdits: "acceptEdits", auto: "auto",
      dontAsk: "dontAsk", yolo: "bypassPermissions", bypass_permissions: "bypassPermissions",
    };
    return map[modeId] ?? modeId;
  }

  /** CLI 回显/设置成功后的统一入口：更新快照 + 广播（幂等，宿主按值去重）。 */
  private applyPermissionMode(ccMode: string): void {
    if (!ccMode) return;
    this.permissionMode = ccMode;
    this.emit({ type: "permission_mode_changed", mode: ccMode });
    this.planActive = ccMode === "plan";
    this.noteDesiredModeDrift(ccMode);
  }

  /**
   * Ids that mean "do not ask, run it" — the same preference the shared policy uses.
   *
   * Deliberately NOT `dontAsk` (the CLI's meaning is "refuse instead of prompting", so answering
   * a request it did send would contradict the mode) and not `auto` (that one defers to the
   * CLI's safety classifier; auto-allowing would override the very check the user selected).
   */
  private static readonly TRUST_MODES = new Set<string>(["bypassPermissions", "fullAccess", "yolo"]);

  /**
   * The CLI moved its own mode (plan round-trip, replayed session/load state, a peer client).
   *
   * Plan is not drift: the CLI owns that toggle and set_mode during it would abort the plan
   * turn. Everything else that differs from the desired mode is drift, and the re-assert is
   * deferred to the turn boundary: right after ExitPlanMode the CLI is still tearing the plan
   * state down, and a set_mode written into that window gets dropped (the reason a single
   * immediate retry looked like "it just reverts again").
   */
  private noteDesiredModeDrift(actual: string): void {
    if (!this.desiredPermissionMode || actual === "plan" || this.planActive) return;
    if (actual === this.desiredPermissionMode) {
      this.reassertPending = false;
      this.reassertAttempts = 0;
      return;
    }
    if (this.reassertPending) return;
    this.reassertPending = true;
    this.reassertAttempts = 0;
    // Nothing is running → no turn boundary will come; do it now.
    if (!this.running) void this.flushDesiredMode();
  }

  /**
   * Push the desired mode back onto the CLI (bounded). Runs at the turn boundary so the CLI
   * has finished its own transition; failures are logged and the request-level fallback in
   * handlePermissionRequest still keeps the session from asking for every tool.
   */
  private async flushDesiredMode(): Promise<void> {
    if (!this.reassertPending || !this.aliveFlag) return;
    if (this.planActive) return;
    const desired = this.desiredPermissionMode;
    if (!desired || this.permissionMode === desired) {
      this.reassertPending = false;
      this.reassertAttempts = 0;
      return;
    }
    if (this.reassertAttempts >= 2) {
      console.warn(`[aiti-qoder-agent] re-assert ${desired} gave up after ${this.reassertAttempts} attempts (current ${this.permissionMode})`);
      this.reassertPending = false;
      this.reassertAttempts = 0;
      return;
    }
    // Backoff between attempts only (the first one fires immediately at the boundary).
    if (this.reassertAttempts > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        timer.unref?.();
      });
    }
    if (!this.aliveFlag || this.planActive || !this.reassertPending) return;
    this.reassertAttempts += 1;
    const ok = await this.setPermissionMode(desired).catch(() => false);
    if (ok) {
      this.reassertPending = false;
      this.reassertAttempts = 0;
      return;
    }
    // Still pending → a later boundary retries (attempt budget above stops the loop).
    console.warn(`[aiti-qoder-agent] re-assert ${desired} failed (attempt ${this.reassertAttempts})`);
  }

  async prompt(
    text: string,
    options?: {
      images?: Array<{ type: "image"; data: string; mimeType: string }>;
      files?: Array<{ data: string; mimeType: string; filename?: string }>;
      /** 运行中排队语义（core 透传）：steer=注入（探针开门 + CLI 自报 promptQueueing），followUp=本地队列。 */
      streamingBehavior?: "steer" | "followUp";
    },
  ): Promise<void> {
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    if (this.running) {
      // 运行中：分流归共享层——有 steer 钩子则注入（失败自降级），否则/明确 followUp 入本地队列。
      await this.q.routePrompt(text, {
        ...(options?.images?.length ? { images: options.images as never } : {}),
        streamingBehavior: options?.streamingBehavior,
      });
      return;
    }
    // bootstrap 未完成：挂起等 ready（事件驱动）。⚠ 不能走 routePrompt——共享层见
    // isRunning()=false 会当空闲 dispatch 回本方法，无限递归。
    await this.waitSessionReady();
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    const sid = realSidOf(this.id);
    if (!sid || !this.acp) throw new Error("[aiti-qoder-agent] session not ready");
    // ACP content blocks: text + optional images（promptCapabilities.image=true）。
    const prompt: Array<Record<string, unknown>> = [{ type: "text", text }];
    for (const img of options?.images ?? []) {
      prompt.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    const userMessage = { role: "user", content: historyUserContent(text, options?.images), timestamp: Date.now() };
    this.liveHistory.push(userMessage);
    // Echo the prompt as a live user message (pi-native backends do the same): the
    // host's run-activity tracker reads `input` from user message events, and the
    // page folds the echo into its optimistic bubble by key, so it never doubles.
    if (!this.loading) this.emit({ type: "message_end", message: userMessage });
    await this.sendPromptTurn(prompt, "primary");
  }

  /** session/prompt 应答上限：一次回合可跨数十次工具调用，按小时计；超时按传输失败收口。 */
  static PROMPT_TIMEOUT_MS = 6 * 60 * 60 * 1000;
  /**
   * Injection patience, measured from the moment the **primary** prompt settles.
   *
   * Under the CLI's NEXT queue semantics an injected `session/prompt` response is only
   * written when the turn ends (probe-measured: injected result and primary result arrive
   * in the same millisecond), so a fixed request timeout would fire in the middle of any
   * long turn and misreport a delivered message as failed. Instead the injection rides the
   * primary request (PROMPT_TIMEOUT_MS) and, once the primary settles, stragglers get this
   * grace window before silence is read as "already consumed": the mirror leaves the panel,
   * the bubble stays (the model saw it — the CLI drains it at an iteration boundary), and
   * nothing is re-queued (re-queueing would send the same text twice).
   */
  static STEER_GRACE_MS = 20_000;

  /**
   * 发一条 session/prompt 并记账（主轮与运行中注入共用）：
   *  - `promptsInFlight` 归零才算整轮收口（注入轮可能在主轮之后另起一段 loop）；
   *  - 注入请求的响应不触发 agent_settled，失败自降级回本地 followUp 队列
   *    （共享层在注入时已按 "steered" 返回，必须由 handle 自己兜住消息不丢）。
   */
  private async sendPromptTurn(
    prompt: Array<Record<string, unknown>>,
    kind: "primary" | "steer",
    steer?: {
      text: string;
      images?: Array<{ data: string; mimeType: string }>;
      mirrorId: string;
      historyEntry: unknown;
    },
    timeoutMs: number = QoderHandle.PROMPT_TIMEOUT_MS,
  ): Promise<Record<string, unknown> | null> {
    const sid = realSidOf(this.id);
    if (!sid || !this.acp) return null;
    this.promptsInFlight += 1;
    this.running = true;
    let result: Record<string, unknown> | null = null;
    let failure: string | null = null;
    const startedAt = Date.now();
    let recoveryTried = false;
    for (;;) {
      try {
        result = await this.acp.request(
          "session/prompt",
          { sessionId: sid, prompt },
          timeoutMs,
        ) as Record<string, unknown> | null;
        break;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // A detached wrapper's freshly spawned CLI answers session/prompt with
        // "Session not found" until its session/load finishes (observed 2026-12-22: a
        // server restart attached/adopted the wrapper while the 85MB session was still
        // loading → prompts were rejected and the page looked unable to send). Load the
        // session ourselves (replay discarded) once, then retry with backoff while
        // another client's load may still be in flight.
        if (QoderHandle.SESSION_NOT_FOUND_RE.test(message) && Date.now() - startedAt < 90_000) {
          if (!recoveryTried) {
            recoveryTried = true;
            try { await this.recoverSessionForPrompt(sid); } catch { /* an in-flight load may still finish; retry below */ }
          } else {
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
          if (!this.aliveFlag) { failure = "[aiti-qoder-agent] not running"; break; }
          continue;
        }
        // transport-level failure (dead pipe / timeout): let markDead settle the UI via
        // session_backend_dead; reset running below so the queue stays drainable.
        failure = message;
        break;
      }
    }
    this.settlePromptTurn(kind, result, failure, steer);
    // Settled result is handed back to the caller that needs the reply (compact);
    // a transport failure is reported as the absence of a result.
    return failure ? null : result;
  }

  /** CLI message when the ACP process has not (yet) registered this session. */
  private static SESSION_NOT_FOUND_RE = /session not found|not loaded|no such session/i;

  /**
   * Re-issue session/load for a prompt that arrived before the CLI finished loading the
   * session (wrapper adoption after a restart). The replay is discarded: liveHistory is
   * already seeded from the host index / previous client's replay.
   */
  private async recoverSessionForPrompt(sid: string): Promise<void> {
    if (!this.acp) throw new Error("[aiti-qoder-agent] session not ready");
    const wasLoading = this.loading;
    this.loading = true;
    this.replayDiscard = true;
    try {
      const res = await this.acp.request(
        "session/load",
        { sessionId: sid, cwd: this.cwd || undefined, mcpServers: bridgeMcpServers() },
        120_000,
      ) as Record<string, unknown> | null;
      this.applyAcpSessionMeta(res);
    } finally {
      this.loading = wasLoading;
      this.replayDiscard = false;
      this.replayAssistant = "";
      this.replayThinking = "";
    }
  }

  private settlePromptTurn(
    kind: "primary" | "steer",
    result: Record<string, unknown> | null,
    failure: string | null,
    steer?: { text: string; images?: Array<{ data: string; mimeType: string }>; mirrorId: string; historyEntry: unknown },
  ): void {
    // A late response for an injection the grace window already gave up on: the turn was
    // settled and promptsInFlight already credited, so touching it again would double-count.
    if (steer && this.pendingSteers.get(steer.mirrorId)?.abandoned) {
      this.pendingSteers.delete(steer.mirrorId);
      return;
    }
    this.promptsInFlight = Math.max(0, this.promptsInFlight - 1);
    if (steer) {
      this.pendingSteers.delete(steer.mirrorId);
      // No ack frame in the protocol: the response means the CLI processed it -> mirror leaves the
      // panel; a transport failure withdraws the bubble and hands the text to the local queue.
      this.q.drainSteer([steer.mirrorId]);
      if (failure) {
        const i = this.liveHistory.indexOf(steer.historyEntry);
        if (i >= 0) this.liveHistory.splice(i, 1);
        this.q.enqueueFollowUp(steer.text, steer.images as never);
      }
    }
    // 本段 loop 结束：先把流式气泡落成消息（注入轮可能在主轮后继续，各段边界都收一次）
    this.flushStreamMessages();
    if (this.promptsInFlight > 0) {
      // Primary already settled, injections still open: their responses come at turn end,
      // so start the grace window instead of waiting forever.
      if (kind === "primary") this.armSteerGrace(result);
      return; // injections still open: wait for their responses before settling
    }
    this.clearSteerGrace();
    if (failure !== null) {
      this.running = false;
      console.warn(`[aiti-qoder-agent] session/prompt failed${kind === "steer" ? " (steer)" : ""}: ${failure}`);
      if (isAuthFailure(failure)) {
        noteAuthFailure(failure);
        // 回合因认证失效收口：聊天里给出口（服务端日志之外唯一用户可见的提示）
        if (kind === "primary") this.emitAuthExpiredNotice();
      }
      // Steer-fallback turn end: the primary settled earlier with promptsInFlight>0
      // (skipping finishTurn), so the UI still reads "running" and the downgraded
      // followUp would sit idle until the next manual turn. Settle the UI now — the
      // extra frame is idempotent (same pattern as the abort path) — and drain the
      // queue so the fallback message goes out this turn.
      this.emit({ type: "agent_settled" });
      this.q.scheduleDrain();
      return;
    }
    this.finishTurn(result);
  }

  /** 认证失效收口的可见提示（live 转录一条助手消息；回放不落盘，仅引导用户去重新登录）。 */
  private emitAuthExpiredNotice(): void {
    const model = this.effectiveModel();
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "Qoder 登录已失效，请到 Agent 管理面板重新登录 Qoder 后重试。" }],
      model: model?.id ?? "",
      provider: model?.provider ?? "aiti-qoder-agent",
      timestamp: Date.now(),
    };
    this.liveHistoryPush(message);
    if (!this.loading) this.emit({ type: "message_end", message });
  }

  /**
   * 运行中注入（共享层 steer 钩子）：在途 session/prompt 旁再发一条 session/prompt。
   * CLI 侧入队 priority:"next"（工具间隙被本轮 AgentLoop 吸收；主轮无间隙时成为下一段
   * loop）。不阻塞等待应答——应答在消费该条的 loop 结束时到达。
   */
  private async injectSteer(
    text: string,
    images?: Array<{ data: string; mimeType: string }>,
  ): Promise<void> {
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    if (!this.running) throw new Error("[aiti-qoder-agent] steer requires a running turn");
    if (!this.promptQueueing) throw new Error("[aiti-qoder-agent] CLI does not advertise ACP promptQueueing");
    const sid = realSidOf(this.id);
    if (!sid || !this.acp) throw new Error("[aiti-qoder-agent] session not ready");
    // ACP content blocks: text + optional images（与 prompt() 同一构造）。
    const prompt: Array<Record<string, unknown>> = [{ type: "text", text }];
    for (const img of images ?? []) {
      prompt.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    const historyEntry = { role: "user", content: historyUserContent(text, images), timestamp: Date.now() };
    this.liveHistory.push(historyEntry);
    if (!this.loading) this.emit({ type: "message_end", message: historyEntry });
    const mirrorId = `acp-steer-${++this.steerSeq}`;
    this.q.registerSteer(mirrorId, text, images);
    this.pendingSteers.set(mirrorId, { abandoned: false });
    void this.sendPromptTurn(
      prompt,
      "steer",
      { text, images, mirrorId, historyEntry },
      QoderHandle.PROMPT_TIMEOUT_MS,
    );
  }

  /**
   * Arm the post-primary grace window for injections that have not been answered yet.
   * Expiry = silence is read as "consumed": mirror leaves the panel, bubble stays, and
   * the turn settles — no re-queue, because the CLI already drained the text mid-turn
   * (probe-measured) and re-sending it would duplicate the message.
   */
  private armSteerGrace(primaryResult: Record<string, unknown> | null): void {
    if (this.steerGraceTimer) return;
    this.steerGraceTimer = setTimeout(() => {
      this.steerGraceTimer = null;
      let abandoned = 0;
      for (const [mirrorId, rec] of this.pendingSteers) {
        if (rec.abandoned) continue;
        rec.abandoned = true;
        abandoned += 1;
        this.q.drainSteer([mirrorId]);
      }
      if (!abandoned) return;
      this.promptsInFlight = Math.max(0, this.promptsInFlight - abandoned);
      console.warn(
        `[aiti-qoder-agent] ${abandoned} steer 注入在整轮收口后 ${QoderHandle.STEER_GRACE_MS}ms 内无响应：`
        + "CLI 已在迭代边界 drain（NEXT 语义），按已消费处理，不重复入队",
      );
      if (this.promptsInFlight > 0) return;
      this.finishTurn(primaryResult);
    }, QoderHandle.STEER_GRACE_MS);
    this.steerGraceTimer.unref?.();
  }

  private clearSteerGrace(): void {
    if (!this.steerGraceTimer) return;
    clearTimeout(this.steerGraceTimer);
    this.steerGraceTimer = null;
  }

  /**
   * Turn settlement (session/prompt response): stopReason end_turn/cancelled/...
   * flushes streaming bubbles, expires pending interactions, emits agent_settled
   * (cancelled → stopReason "aborted", the host abort semantics) and drains the queue.
   */
  private finishTurn(result: Record<string, unknown> | null): void {
    this.clearSteerGrace();
    this.running = false;
    this.foreignTurn = false;
    this.flushStreamMessages();
    const stopReason = String(result?.stopReason ?? "end_turn");
    this.extractUsage(result);
    // 本轮结束 = 未决权限请求一并作废（卡片永挂会让前端误判仍在等待；CLI 侧响应 cancelled）
    for (const [, w] of [...this.permissionWaiters.entries()]) {
      try { w.resolve({ outcome: { outcome: "cancelled" } }); } catch { /* 无害 */ }
    }
    this.permissionWaiters.clear();
    this.permissionWire.clear();
    this.flushWire();
    this.interactions.failPending("turn_end");
    const aborted = stopReason === "cancelled";
    const errorText = aborted ? undefined
      : stopReason === "end_turn" ? undefined
        : `stopReason=${stopReason}`;
    this.emit({
      type: "agent_settled",
      ...(errorText ? { error: errorText } : {}),
      ...(aborted ? { stopReason: "aborted" } : {}),
    });
    // The turn boundary is the safe moment for a deferred mode re-assert: the CLI has just
    // finished its own transition (ExitPlanMode teardown), so set_mode lands instead of
    // being swallowed. Scheduled, not awaited: the settle event must go out first.
    if (this.reassertPending) void this.flushDesiredMode();
    // settle（prompt 响应）后自动续轮（共享层幂等；running 已置 false 才会放行）
    this.q.scheduleDrain();
  }

  /**
   * Model fallback: host start options often omit model (detached/restore paths) and
   * the CLI's ACP frames don't echo one either, so message headers degrade to the
   * provider string ("aiti-qoder-agent"). The native transcript's runtime-config /
   * assistant records are persistent facts — fill in from there when present, with
   * provider "qoder" from the catalog (model display-name maps key on provider:model).
   */
  private effectiveModel(): { id: string; provider: string } | undefined {
    if (this.model?.id) return this.model;
    const sid = realSidOf(this.id);
    const native = sid ? readNativeSessionUsage(sid) : undefined;
    if (native?.model) this.model = { id: native.model, provider: "qoder" };
    return this.model;
  }

  /**
   * 模型感知（后台切了我们能感知到）：init/assistant 帧模型变化时广播
   * model_select（pi 原生 ModelSelectEvent 形状）。首轮初始化不广播。
   */
  private trackModel(id: string, source: "set" | "restore"): void {
    const next = { id, provider: "qoder" };
    const prev = this.model;
    if (prev && prev.id === id) return;
    this.model = next;
    if (prev) {
      this.emit({ type: "model_select", model: next, previousModel: prev, source });
      this.persistModelState();
    }
  }

  /**
   * 机会式 usage 提取（result 帧）：qodercli 是 CC stream-json 族 fork，result
   * 帧若带 claude 形态 usage 则记账；实测部分版本不落 token（usage 恒缺/恒 0）
   * ——拿不到不编数据，getContextUsage 相应保持空轨。
   */
  private extractUsage(result: Record<string, unknown> | null): void {
    const u = (result?.usage ?? null) as Record<string, unknown> | null;
    if (!u || typeof u !== "object") return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const inputTokens = n(u.inputTokens);
    const outputTokens = n(u.outputTokens);
    if (inputTokens === undefined && outputTokens === undefined) return;
    this.lastUsage = {
      model: this.model?.id,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    };
    this.usageTotals.inputTokens += inputTokens ?? 0;
    this.usageTotals.outputTokens += outputTokens ?? 0;
    this.usageTotals.turns += 1;
  }

  /**
   * @capability contextUsage — usage_update frames first; otherwise the native
   * transcript's context_usage_ratio (a real share; when the window is unpublished
   * only the percentage is given: contextWindow 0 / tokens null). Neither source →
   * undefined (empty-track state, no invented numbers).
   */
  getContextUsage(): { percent: number | null; contextWindow: number; tokens: number | null } | undefined {
    const frame = this.lastContextUsage;
    if (frame) {
      return { percent: Math.min(100, (frame.tokens / frame.contextWindow) * 100), contextWindow: frame.contextWindow, tokens: frame.tokens };
    }
    const sid = realSidOf(this.id);
    const native = sid ? readNativeSessionUsage(sid) : undefined;
    if (native?.percent !== undefined) {
      return { percent: native.percent, contextWindow: 0, tokens: null };
    }
    const u = this.lastUsage;
    if (!u) return undefined;
    const tokens = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
    if (!(tokens > 0)) return undefined;
    const modelRef = this.effectiveModel()?.id ?? u.model;
    const configured = modelRef ? readConfiguredContextWindow(this.variant, modelRef, qoderSettingsLocation(this.launchEnv)) : undefined;
    const contextWindow = qoderContextWindow(modelRef, configured);
    if (!contextWindow) return undefined;
    return { percent: Math.min(100, (tokens / contextWindow) * 100), contextWindow, tokens };
  }

  /**
   * @capability getUsageTotals — session totals (the host get_session_stats truth).
   * Token counts: qodercli doesn't report them (native usage all zeros, stay 0);
   * credits are summed per turn from the native transcript, staying continuous
   * across restarts.
   */
  getUsageTotals() {
    const sid = realSidOf(this.id);
    const native = sid ? readNativeSessionUsage(sid) : undefined;
    // CN billing is credits-only: the ACP prompt response carries usage but its token
    // fields are 0, so an all-zero total is "not reported", never "no usage".
    const tokensReported = this.usageTotals.inputTokens + this.usageTotals.outputTokens
      + this.usageTotals.cacheReadTokens + this.usageTotals.cacheWriteTokens > 0;
    return {
      ...this.usageTotals,
      ...(native?.credits !== undefined ? { credits: native.credits } : {}),
      ...(tokensReported ? {} : { tokensUnreported: true }),
    };
  }

  /**
   * 运行时切换模型：set_model control_request → control_response
   * （qodercli 1.1.17 为 CC 族 fork，二进制取证含该分支；超时回 false，fail-loud）。
   */
  /** 运行时切换模型：session/set_model（ACP 原生；1.1.83 探针响应 {}）。 */
  async setModel(model: { id: string; provider: string }): Promise<boolean> {
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    const sid = realSidOf(this.id);
    if (!sid || !this.acp) {
      console.warn(`[aiti-qoder-agent] set_model(${model.id}) skipped — session not ready`);
      return false;
    }
    await applyConfiguredContextWindow({
      variant: this.variant,
      client: this.client,
      model,
      env: this.launchEnv,
    });
    try {
      await this.acp.request("session/set_model", { sessionId: sid, modelId: model.id }, 15_000);
    } catch (e) {
      console.warn(`[aiti-qoder-agent] set_model(${model.id}) failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    const prev = this.model;
    this.model = { id: model.id, provider: "qoder" };
    this.emit({ type: "model_select", model: this.model, ...(prev ? { previousModel: prev } : {}), source: "set" });
    this.persistModelState();
    return true;
  }

  /**
   * 整段会话 fork（ACP `session/fork`，unstable）：CLI 在同一进程内建一个子会话并复制 // cjk-ok
   * transcript，返回子会话 id。随后立即 `session/close` 子会话——close 把 transcript // cjk-ok
   * flush 进 CLI 自己的 store（不删除），之后新进程 `session/load` 即可恢复，也避免源 // cjk-ok
   * 进程与后续句柄争用同一子会话。能力位由 initialize 的 sessionCapabilities.fork 开关。 // cjk-ok
   */
  async forkSession(): Promise<{ sessionId: string }> {
    if (!this.acp) throw new Error("fork unavailable (ACP transport not established)");
    if (!this.aliveFlag) throw new Error("fork unavailable (session not running)");
    await this.waitSessionReady();
    const sid = realSidOf(this.id);
    if (!sid) throw new Error("fork unavailable (session not established)");
    const res = await this.acp.request(
      "session/fork",
      { sessionId: sid, cwd: this.cwd || undefined, mcpServers: bridgeMcpServers() },
      150_000,
    ) as Record<string, unknown> | null;
    const childSid = typeof res?.sessionId === "string" ? res.sessionId : "";
    if (!childSid) throw new Error("session/fork returned no sessionId");
    await this.acp.request("session/close", { sessionId: childSid }, 30_000).catch((e) => {
      console.warn(`[aiti-qoder-agent] session/close(${childSid}) after fork failed — transcript flush may lag: ${e instanceof Error ? e.message : String(e)}`);
    });
    const { agentKey } = qoderVariant(this.variant);
    return { sessionId: `${agentKey}:${childSid}` };
  }

  async getAvailableModels(): Promise<ExtModelEntry[]> {
    return qoderCatalog(this.client ?? (await ensureClient()), this.model, {
      variant: this.variant,
      env: this.launchEnv ?? process.env,
    });
  }

  /** 临时模型状态文件（启动/切换时写：selected + pi 目录快照，引导 spawn --model 与重开恢复）。 */
  persistModelState(): Promise<void> {
    // ⚠ 共享层字段名叫 agentKey，装的是状态文件命名空间（stateKey，如 "qoder-cn"），
    //   不是 All Sessions join key（"qodercn"）——两者混用会写花历史状态文件。
    const { stateKey } = qoderVariant(this.variant);
    const tracked = this.model;
    return (async () => {
      // 归一必须在「未置顶」目录上做：getAvailableModels 的 withCurrentFirst 会把命不中的
      // 当前模型合成成裸条目，拿它自匹配等于没归一。
      const base = await qoderCatalog(this.client ?? (await ensureClient()), undefined, {
        variant: this.variant,
        env: this.launchEnv ?? process.env,
      });
      // CLI 帧回报 display_name（"Qwen3.8-Flash"）而非目录 key（"qfmodel"）：不归一就写进
      // selected，新建页 withLastUsedFirst 命不中 → 默认落回目录首行 auto，spawn --model 也拿到废值。
      const hit = resolveCatalogEntry(base, tracked);
      if (hit && tracked && this.model === tracked) this.model = { id: hit.id, provider: tracked.provider };
      await writeExtModelState({
        agentKey: stateKey,
        sessionId: this.id,
        ...(this.model ? { selected: this.model } : {}),
        models: withCurrentFirst(base, this.model ?? undefined),
        updatedAt: "",
      });
    })().catch((e) => console.warn(
      `[aiti-qoder-agent] persistModelState 失败（不阻断会话）: ${e instanceof Error ? e.message : String(e)}`,
    ));
  }

  /** 内部历史出口（历史命名保留；seedHistory/回填路径使用）。 */
  getLiveHistory(): unknown[] {
    return this.liveHistory;
  }

  /** @capability getMessages —— 适配层 get_messages/get_entries 查此名（D2：曾错名 getLiveHistory 致功能缺失）。 */
  getMessages(): unknown[] {
    return this.getLiveHistory();
  }

  /**
   * 在途流式回复（宿主 SSE 重连快照用）：刷新页面时本段还没落 message_end， // cjk-ok
   * thinking 只存在于直播流里——不在这里交出去，F5 就丢掉了已输出的思考块。 // cjk-ok
   * 块按 contentIndex 排序（思考在前，与收口时的落盘顺序一致）。 // cjk-ok
   */
  getStreamingMessage(): unknown {
    // loading = session/load 历史回放（静默采集进 liveHistory），不是直播输出 // cjk-ok
    if (this.loading) return undefined;
    const parts = [this.thinkingAcc, this.textAcc]
      .filter((acc): acc is { contentIndex: number; text: string } => !!acc && !!acc.text)
      .sort((a, b) => a.contentIndex - b.contentIndex);
    if (parts.length === 0) return undefined;
    const model = this.effectiveModel();
    return {
      role: "assistant",
      content: parts.map((acc) => (acc === this.thinkingAcc
        ? { type: "thinking", thinking: acc.text }
        : { type: "text", text: acc.text })),
      model: model?.id ?? "",
      provider: model?.provider ?? "aiti-qoder-agent",
    };
  }

  /**
   * 历史回填（All Sessions 服务出口读取的落点）：IndexedMessage[] → liveHistory 形状。
   * 与 recordAssistant 同形状（assistant 带 model/provider）；结构化工具行（claude-like
   * adapter 的 tool 字段）→ 原生 assistant toolCall + toolResult（按 callID 配对，宿主
   * ToolCallBlock 渲成 pi 自家工具卡片）；🛠 {json} 文本行只作结构化缺席时的兜底
   * （交棒上下文语义：老索引/未知格式不丢内容）。
   */
  seedHistory(messages: SeedHistoryMessage[], fallbackModel?: string): void {
    this.liveHistory.push(...seedHistoryEntries(messages, fallbackModel ?? this.effectiveModel()?.id));
  }

  async abort(): Promise<void> {
    // ACP abort: session/cancel (acks sub-second, 2026-11-13 probe) → the in-flight
    // session/prompt responds with stopReason:"cancelled" → finishTurn settles the UI
    // with agent_settled("aborted"). Fallback: if the turn does not settle within
    // CANCEL_SETTLE_TIMEOUT_MS, hard-kill the child (exit → markDead → session_backend_dead
    // resets the UI; the host rebuilds with session/load on the next prompt).
    if (!this.running) {
      // 失步兜底（zcode 同款）：前端运行态与 handle 失步（如响应帧丢失）时静默 return
      // 会让停止按钮永久悬挂。补一帧 aborted 收口复位前端；幂等，真空闲时多一帧无害。
      this.emit({ type: "agent_end" });
      this.emit({ type: "agent_settled", stopReason: "aborted" });
      return;
    }
    const sid = realSidOf(this.id);
    const wrote = sid && this.acp ? this.acp.notify("session/cancel", { sessionId: sid }) : false;
    if (!wrote) console.warn("[aiti-qoder-agent] session/cancel not written — falling back to hard stop");
    // Two-stage fallback: if the turn is still unsettled after the grace period, kill the child.
    const timer = setTimeout(() => {
      if (!this.running) return; // settled normally via the cancelled response
      console.warn("[aiti-qoder-agent] cancel not settled in time — hard-stopping CLI (SIGTERM→SIGKILL)");
      try { this.child.kill("SIGTERM"); } catch { /* already gone */ }
      const t = setTimeout(() => { try { this.child.kill("SIGKILL"); } catch { /* already gone */ } }, QoderHandle.HARD_KILL_GRACE_MS);
      t.unref?.();
    }, QoderHandle.CANCEL_SETTLE_TIMEOUT_MS);
    timer.unref?.();
  }

  async setPermissionMode(mode: string): Promise<boolean> {
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    const supported = ["default", "acceptEdits", "dontAsk", "bypassPermissions", "auto", "plan"];
    if (!supported.includes(mode)) {
      throw new Error(`[aiti-qoder-agent] 非法权限模式 "${mode}"（可选：${supported.join("/")}）`);
    }
    // plan 档在 ACP 面不可用（availableModes 无 plan 条目，1.1.83 探针）——fail-loud，
    // 前端提示失败（stream-json 时代的 planStateManager 通道随 SDK worker 一起移除）。
    const modeId = this.ccToModeId(mode);
    if (!modeId) {
      console.warn(`[aiti-qoder-agent] permission mode "${mode}" is unavailable over ACP`);
      return false;
    }
    const sid = realSidOf(this.id);
    if (!sid || !this.acp) return false;
    try {
      await this.acp.request("session/set_mode", { sessionId: sid, modeId }, 15_000);
    } catch (e) {
      console.warn(`[aiti-qoder-agent] set_mode(${modeId}) failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    // The user's explicit choice becomes the memory that survives CLI drift (plan round-trip
    // lands on `default`). Set before the echo arrives so the echo is not read as drift.
    this.desiredPermissionMode = mode;
    this.reassertPending = false;
    this.reassertAttempts = 0;
    // The host-initiated switch is acknowledged here, not left to the CLI's echo: the real CLI
    // accepts session/set_mode without sending session/current_mode_update back (verified
    // 2026-12-10 against qodercli — the command returned success while the badge stayed on the
    // old mode and the next state read still reported it). Emitting is idempotent: a later
    // echo carrying the same value is a same-value frame the host ignores.
    this.applyPermissionMode(mode);
    return true;
  }

  getPermissionMode(): string | undefined {
    return this.permissionMode;
  }

  /**
   * The modes this CLI declares, projected onto CC-family ids (the host's vocabulary).
   * Empty until session/new|load reports `modes` — the frontend then falls back to its
   * static table instead of showing an empty menu.
   */
  getPermissionModes(): Array<{ id: string; name?: string; description?: string }> {
    const declared = this.acpModes?.availableModes ?? [];
    const out: Array<{ id: string; name?: string; description?: string }> = [];
    for (const m of declared) {
      const id = this.modeIdToCc(m.id);
      if (!id || out.some((o) => o.id === id)) continue;
      out.push({ id, ...(m.name ? { name: m.name } : {}), ...(m.description ? { description: m.description } : {}) });
    }
    return out;
  }

  /**
   * @capability respondInteraction —— 应答一个未决 interaction_request（统一契约）。
   * 账本查无此项（重复应答/已随回合作废）→ 直接 false，绝不向 CLI 写一条它对不上的帧；
   * 答案换算（answers/approved/feedback → updatedInput）在共享层做，这里只认帧写字节。
   */
  async respondInteraction(requestId: string, answer: InteractionAnswer): Promise<boolean> {
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] stdin closed");
    const ask = this.interactions.settle(requestId, answer);
    if (!ask) return false;
    const waiter = this.permissionWaiters.get(requestId);
    if (!waiter) return false;
    this.permissionWaiters.delete(requestId);
    this.permissionWire.delete(requestId);
    this.flushWire();
    // qoderclicn dialect (1.1.102 zod schema, verified in the binary — standard ACP
    // "allow_selected" appears NOWHERE in any shipped build): an answered option is
    // {outcome:"selected", optionId}; no matching option = {outcome:"cancelled"} (fail-closed).
    // Sending "allow_selected" parsed as invalid → the CLI auto-denied every ask (~60-70s
    // keep_ask timeout), which is exactly the "interaction requests cannot be confirmed" incident.
    const optionId = answer.optionId
      ?? (answer.action === "accept" ? waiter.allowOpt : waiter.denyOpt);
    const outcome: Record<string, unknown> = optionId
      ? { outcome: "selected", optionId }
      : { outcome: "cancelled" };
    try {
      // restored waiter = the original promise chain died with the old instance: answer through the
      // current transport; live waiters go through resolve (AcpRpc writes the frame).
      const frame = { jsonrpc: "2.0" as const, id: waiter.rawId, result: { outcome } };
      console.log(`[aiti-qoder-agent] perm answer ${requestId} restored=${Boolean(waiter.restored)} action=${answer.action} frame=${JSON.stringify(frame.result)}`);
      if (waiter.restored) {
        const wrote = this.acp?.respond(waiter.rawId, { outcome });
        if (!wrote) console.log(`[aiti-qoder-agent] perm answer NOT delivered (transport closed)`);
      } else {
        waiter.resolve({ outcome });
      }
      return true;
    } catch {
      return false;
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    // 未决应答单独补发给这条新订阅：前端刷新后卡片不在（内存 state 丢了）而 CLI 还在那儿等，
    // 不补发就是永久挂起。已在看卡片的旧订阅者不再收到第二帧（同 requestId 重复渲染无害但多余）。
    for (const event of this.interactions.replay()) {
      try {
        listener(event as unknown as Record<string, unknown>);
      } catch (e) {
        console.error(`[aiti-qoder-agent] replay error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    if (!this.aliveFlag) return;
    // Wrapper-hosted process: disconnect and leave it running (killing is the
    // core's decision; a restart then reattaches to the same ACP session).
    const facade = this.child as unknown as { detachable?: unknown; release?: () => void };
    if (facade.detachable === true && typeof facade.release === "function") {
      this.acp?.close();
      facade.release();
      this.markDead("detached", { preservePending: true });
      return;
    }
    this.acp?.close();
    this.child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 1000);
      this.child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.markDead("disposed");
  }

  alive(): boolean {
    return this.aliveFlag && this.child.exitCode === null;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * @capability steer —— 运行中注入（ACP 探针 pass 才开放；空闲时等同普通发送）。
   * 分流归共享层：运行中 → steer 钩子（在途 session/prompt 旁再发一条）；空闲 → dispatch；
   * 注入失败 → 自动降级入本地 followUp 队列（消息不丢、不打断原轮）。
   * 门控关时保持 fail-loud：宿主已按能力位降级成 followUp，走到这里只能是有人直连 RPC。
   */
  async steer(text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void> {
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    if (!this.capabilities.steer) {
      throw new Error(
        `Capability "steer" is not enabled for CLI "${this.cliPath || "?"}"：` +
        "ACP 注入面未通过探针（运行中输入一律走 followUp 本地队列）",
      );
    }
    await this.q.routePrompt(text, images?.length ? { images: images as never } : undefined);
  }

  /** @capability followUp —— 运行中入本地队列（result 后自动续轮，可撤回）；空闲等同普通 prompt。 */
  async followUp(text: string, images?: Array<{ data: string; mimeType: string }>): Promise<void> {
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    await this.q.routePrompt(text, { streamingBehavior: "followUp", ...(images?.length ? { images: images as never } : {}) });
  }

  /**
   * @capability compact (ON by default; the ledger can veto a refusing binary, see compact-gate.ts).
   *
   * ACP has no `session/compact`: the only channel is the CLI's own `/compact` slash
   * command, sent as an ordinary session/prompt. Two outcomes must be told apart:
   *   - the CLI runs it → one `system/compact_boundary` record lands in the native
   *     transcript (trigger:"manual", with preTokens/postTokens) and no assistant
   *     text comes back → report those numbers so the host banner shows real savings;
   *   - the CLI refuses it with its interactive-only sentence → throw with the CLI's
   *     own words; a silent success would tell the user their context was compacted
   *     when nothing happened.
   * A binary whose ACP refusal was recorded by tools/compact-probe-acp.mjs has the
   * bit switched off, so a direct RPC caller gets a fail-loud answer.
   */
  async compact(customInstructions?: string): Promise<unknown> {
    if (!this.capabilities.compact) {
      throw new Error(
        `Capability "compact" is disabled for CLI "${this.cliPath || "?"}"：` +
        "compact 账本记录了该二进制的 ACP 拒绝（node tools/compact-probe-acp.mjs --record 可复核）",
      );
    }
    await this.waitSessionReady();
    if (!this.aliveFlag) throw new Error("[aiti-qoder-agent] not running");
    const sid = realSidOf(this.id);
    if (!sid || !this.acp) throw new Error("[aiti-qoder-agent] session not ready");
    const extra = customInstructions?.trim();
    const text = extra ? `/compact ${extra}` : "/compact";
    const startedAt = Date.now();
    this.compactTurnText = "";
    let result: Record<string, unknown> | null = null;
    try {
      result = await this.sendPromptTurn([{ type: "text", text }], "primary");
      const reply = (this.compactTurnText ?? "").trim();
      this.compactTurnText = null;
      if (COMPACT_REFUSAL.test(reply)) throw new Error(reply);
      if (!result) throw new Error("[aiti-qoder-agent] /compact 未收到应答（传输中断或超时）");
      // Real numbers only: the boundary this call just produced, never a guess.
      const boundary = sessionCompactBoundaries(sid).at(-1);
      const fresh = boundary?.timestamp ? Date.parse(boundary.timestamp) >= startedAt - 10_000 : Boolean(boundary);
      if (fresh && typeof boundary?.preTokens === "number" && typeof boundary.postTokens === "number") {
        // Publish the new share now: get_state reads getContextUsage(), and a
        // /compact prompt is not a model turn, so no usage_update frame follows it.
        // A cached pre-compaction frame would otherwise stand until the next reply.
        // Without a frame the transcript scan derives the share from the boundary.
        const size = this.lastContextUsage?.contextWindow || qoderContextWindow(this.effectiveModel()?.id) || 0;
        this.lastContextUsage = size > 0 ? { tokens: boundary.postTokens, contextWindow: size } : undefined;
        return { tokensBefore: boundary.preTokens, estimatedTokensAfter: boundary.postTokens };
      }
      return result;
    } finally {
      this.compactTurnText = null;
    }
  }

  /**
   * @capability queueManage —— queue keeper 队列操作原语转发共享层。
   * followUp 组全 CRUD；steer 组只读（注入后条目在 CLI 自己的消息队列里，共享层对
   * kind==="steer" 的写操作给出说明性报错——真撤回见 control_request/cancel_async_message，
   * 协议已取证、面板接线尚未做）。
   */
  queueManage = (req: {
    action: "list" | "clear" | "move" | "convert" | "remove" | "recall" | "requeue";
    kind?: "steer" | "followUp";
    from?: number;
    to?: number;
    index?: number;
    targetKind?: "steer" | "followUp";
    text?: string;
    /** requeue only: attachments of the edited entry (the host's requeue_at forwards them). */
    images?: Array<{ type?: unknown; data: string; mimeType: string }>;
  }) => this.q.queueManage(req);

  /** @capability queueExport —— 队列原图（队列行附件查看器/导出取图）；recovery 由宿主 sidecar 负责。 // cjk-ok */
  queueExport = () => this.q.exportEntries();

  /**
   * @capability taskList —— 任务列表快照（宿主 get_state / 任务面板数据源）。
   * 内存镜像为空时回退磁盘快照：handle 由空闲 GC 重建后（同一 sid）面板不空。
   * ⚠ 应答形状 `{todos}`（宿主契约）；休眠分支的 sessionDormantState 才用 `{tasks}`。
   */
  taskList = async (): Promise<{ todos: TaskEntry[] }> => ({
    todos: this.tasks.current().length
      ? this.tasks.current().map((t) => ({ ...t }))
      : (await readTaskSnapshotTodos(this.id)) ?? [],
  });

  getModel(): { id: string; provider: string } | undefined {
    return this.effectiveModel();
  }

  getLaunchEnv(): Record<string, string | undefined> | undefined {
    return this.launchEnv;
  }

  /** 账号 credits（独立于子进程生命周期；WASM 未就绪或失败时 undefined）。 */
  async getUsage() {
    const client = this.client ?? (await ensureClient());
    if (!client) return undefined;
    try {
      return await fetchQoderUsage(client);
    } catch (e) {
      console.warn("[aiti-qoder-agent] getUsage failed:", e instanceof Error ? e.message : e);
      return undefined;
    }
  }


  /** @capability listTools —— ACP 面无工具清单帧（tool_call 卡自带工具名）→ 空态。 */
  async getAllTools(): Promise<Array<{ name: string; description: string }>> {
    return [];
  }

  /** @capability getCommands —— init 帧 slash_commands 快照（前端斜杠面板）。 */
  async getCommands(): Promise<Array<{ name: string; description?: string; source: string }>> {
    return this.commands.map((c) => ({ ...c }));
  }
}

// ============================================================================
// Extension entry
// ============================================================================

let sharedClient: QoderClient | null = null;

/**
 * WASM 客户端按需预热（2026-09-19 修正）：旧版只在模块加载尾部一次性 createClient——
 * 加载时刻早于登录（新机先部署、后人完成授权）时 sharedClient 永为 null，
 * 网关模型目录/credits 静默缺失且无从恢复。改为消费点按需单飞重试 + 失败冷却（事件驱动非轮询）。
 */
let clientPromise: Promise<QoderClient | null> | null = null;
let clientFailedAt = 0;
const CLIENT_RETRY_COOLDOWN_MS = 60_000;

async function ensureClient(): Promise<QoderClient | null> {
  if (sharedClient) return sharedClient;
  if (clientPromise) return clientPromise;
  if (Date.now() - clientFailedAt < CLIENT_RETRY_COOLDOWN_MS) return null;
  clientPromise = createClient(homedir())
    .then((c) => {
      sharedClient = c;
      console.log(`[aiti-qoder-agent] wasm client ready · region=${c.region.name} uid=${c.region.creds.uid}`);
      return c;
    })
    .catch((e) => {
      clientFailedAt = Date.now();
      console.warn(`[aiti-qoder-agent] 未找到已登录 Qoder 凭据，credits/listModels 能力不可用: ${e instanceof Error ? e.message : String(e)}` +
        "——可点 pi-web 工具条 🔑「登录 Qoder」发起受控登录（授权链接任意设备打开，凭据自动落盘；登录后首次查询即自动重试）");
      return null;
    })
    .finally(() => { clientPromise = null; });
  return clientPromise;
}

type QoderCatalogModel = {
  key?: unknown;
  display_name?: unknown;
  max_input_tokens?: unknown;
  context_config?: unknown;
  [key: string]: unknown;
};

type QoderHandleLike = {
  id: string;
  variant: QoderVariant;
  alive?: () => boolean;
  getModel?: () => { id: string; provider: string } | undefined;
  getLaunchEnv?: () => Record<string, string | undefined> | undefined;
};

function isQoderHandleLike(value: unknown): value is QoderHandleLike {
  if (!value || typeof value !== "object") return false;
  const h = value as Partial<QoderHandleLike>;
  if (h.variant !== "intl" && h.variant !== "cn") return false;
  if (typeof h.id !== "string") return false;
  return h.id.startsWith("qoder:") || h.id.startsWith("qodercn:");
}

function findLiveQoderHandle(sessionId: string): QoderHandleLike | null {
  const map = (globalThis as { __sessionHandles?: Map<string, unknown> }).__sessionHandles;
  if (!map || typeof map[Symbol.iterator] !== "function") return null;
  for (const [key, value] of map) {
    if (!isQoderHandleLike(value)) continue;
    if (key === sessionId || value.id === sessionId) return value;
  }
  const stripped = sessionId.replace(/^(?:(?:qoder|qodercn):)+/, "");
  const tail = realSidOf(sessionId) ?? (!stripped.includes(":") ? stripped : "");
  if (!tail) return null;
  for (const [key, value] of map) {
    if (!isQoderHandleLike(value)) continue;
    if (key.endsWith(`:${tail}`) || value.id.endsWith(`:${tail}`)) return value;
  }
  return null;
}

function qoderVariantForContextRequest(
  sessionId: string,
  agent?: string | null,
  providerId?: string | null,
): QoderVariantInfo | null {
  const sid = sessionId.trim().toLowerCase();
  if (sid.startsWith("qodercn:")) return qoderVariant("cn");
  if (sid.startsWith("qoder:")) return qoderVariant("intl");
  const agentRaw = typeof agent === "string" ? agent.trim().toLowerCase() : "";
  if (agentRaw === "qodercn" || agentRaw === "qoder-cn" || agentRaw.endsWith("/qoder-cn")) return qoderVariant("cn");
  if (agentRaw === "qoder" || agentRaw.endsWith("/qoder")) return qoderVariant("intl");
  const provider = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
  if (provider === "qoder-cn" || provider.endsWith("/qoder-cn")) return qoderVariant("cn");
  if (provider === "qoder" || provider.endsWith("/qoder")) return qoderVariant("intl");
  const live = sessionId ? findLiveQoderHandle(sessionId) : null;
  return live ? qoderVariant(live.variant) : null;
}

async function resolveQoderContextModel(opts: {
  sessionId: string;
  info: QoderVariantInfo;
  handle: QoderHandleLike | null;
  modelHint?: string | null;
}): Promise<string | undefined> {
  const liveModel = opts.handle?.getModel?.()?.id?.trim();
  if (liveModel) return liveModel;
  const hint = typeof opts.modelHint === "string" ? opts.modelHint.trim() : "";
  if (hint) return hint;
  const seen = new Set<string>();
  const stateIds = opts.sessionId
    ? [opts.sessionId, `${opts.info.agentKey}:${opts.sessionId}`, `${opts.info.type}:${opts.sessionId}`]
    : [];
  for (const id of stateIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    try {
      const state = await readExtModelState(opts.info.stateKey, id);
      if (state?.selected?.id) return state.selected.id;
    } catch { /* state file absent/unreadable */ }
  }
  const sid = opts.sessionId ? realSidOf(opts.sessionId) : null;
  if (sid) {
    const external = await parseExternalSession(`${opts.info.agentKey}:${sid}`);
    const raw = external?.meta?.model;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    if (raw && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      const id = obj.id ?? obj.modelId ?? obj.model;
      if (typeof id === "string" && id.trim()) return id.trim();
    }
  }
  try {
    const lastUsed = await readAgentLastUsedModel(opts.info.stateKey);
    if (lastUsed?.id) return lastUsed.id;
  } catch { /* last-used state absent */ }
  return undefined;
}

async function resolveQoderCatalog(client: QoderClient | null): Promise<{ list: QoderCatalogModel[]; available: boolean }> {
  if (!client) return { list: [], available: false };
  try {
    const raw = await client.listModels();
    return { list: Array.isArray(raw) ? raw as QoderCatalogModel[] : [], available: true };
  } catch (e) {
    console.warn(`[aiti-qoder-agent] contextWindow 目录查询失败: ${e instanceof Error ? e.message : String(e)}`);
    return { list: [], available: false };
  }
}

function resolveCatalogModel(list: QoderCatalogModel[], ref?: string): QoderCatalogModel | undefined {
  if (!ref) return undefined;
  const lower = ref.toLowerCase();
  return list.find((m) => typeof m.key === "string" && m.key === ref)
    ?? list.find((m) => typeof m.display_name === "string" && m.display_name.toLowerCase() === lower);
}

interface QoderContextTarget {
  sessionId: string;
  info: QoderVariantInfo;
  handle: QoderHandleLike | null;
  live: boolean;
  location: { configDir?: string };
  catalog: QoderCatalogModel[];
  catalogAvailable: boolean;
  modelRef?: string;
  modelKey?: string;
  modelLabel?: string;
  choices: number[];
  configured?: number;
  defaultWindow?: number;
  featureWindow?: number;
}

async function resolveQoderContextTarget(opts: {
  sessionId: string;
  agent?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  client?: QoderClient | null;
  env?: Record<string, string | undefined>;
}): Promise<QoderContextTarget | null> {
  const sessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "";
  const info = qoderVariantForContextRequest(sessionId, opts.agent, opts.providerId);
  if (!info) return null;
  const found = sessionId ? findLiveQoderHandle(sessionId) : null;
  const handle = found && found.variant === info.variant ? found : null;
  const live = Boolean(handle && (typeof handle.alive !== "function" || handle.alive()));
  const env = opts.env ?? handle?.getLaunchEnv?.() ?? process.env;
  const location = qoderSettingsLocation(env);
  const client = opts.client !== undefined ? opts.client : await ensureClient();
  const { list: catalog, available: catalogAvailable } = await resolveQoderCatalog(client);
  const modelRef = await resolveQoderContextModel({ sessionId, info, handle, modelHint: opts.modelId });
  const entry = resolveCatalogModel(catalog, modelRef);
  const modelKey = typeof entry?.key === "string" && entry.key ? entry.key : modelRef;
  const modelLabel = typeof entry?.display_name === "string" && entry.display_name ? entry.display_name : modelRef;
  const choices = contextWindowChoices(entry);
  const configured = modelKey ? readConfiguredContextWindow(info.variant, modelKey, location) : undefined;
  const defaultWindow = entry ? defaultContextWindow(entry) : undefined;
  const featureWindow = resolveContextWindowTokens(parseContextWindowSpec(contextWindowSpecString()), entry);
  return {
    sessionId, info, handle, live, location, catalog, catalogAvailable,
    ...(modelRef ? { modelRef } : {}),
    ...(modelKey ? { modelKey } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    choices,
    ...(configured !== undefined ? { configured } : {}),
    ...(defaultWindow !== undefined ? { defaultWindow } : {}),
    ...(featureWindow !== undefined ? { featureWindow } : {}),
  };
}

export interface QoderContextWindowView {
  ok: true;
  sessionId: string;
  live: boolean;
  variant: QoderVariant;
  agent: { key: string; type: string; label: string };
  model: { id: string; label: string } | null;
  choices: number[];
  configured: number | null;
  defaultWindow: number | null;
  featureWindow: number | null;
  effectiveWindow: number | null;
  catalogAvailable: boolean;
}

function contextWindowViewFromTarget(target: QoderContextTarget): QoderContextWindowView {
  const effectiveWindow = target.configured ?? target.featureWindow ?? target.defaultWindow
    ?? qoderContextWindow(target.modelKey ?? target.modelRef);
  return {
    ok: true,
    sessionId: target.sessionId,
    live: target.live,
    variant: target.info.variant,
    agent: { key: target.info.agentKey, type: target.info.type, label: target.info.label },
    model: target.modelRef ? { id: target.modelKey ?? target.modelRef, label: target.modelLabel ?? target.modelRef } : null,
    choices: target.choices,
    configured: target.configured ?? null,
    defaultWindow: target.defaultWindow ?? null,
    featureWindow: target.featureWindow ?? null,
    effectiveWindow: effectiveWindow ?? null,
    catalogAvailable: target.catalogAvailable,
  };
}

export async function getQoderContextWindowState(opts: {
  sessionId: string;
  agent?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  client?: QoderClient | null;
  env?: Record<string, string | undefined>;
}): Promise<QoderContextWindowView | null> {
  const target = await resolveQoderContextTarget(opts);
  return target ? contextWindowViewFromTarget(target) : null;
}

export type QoderContextWindowMutation =
  | { ok: true; changed: boolean; view: QoderContextWindowView }
  | { ok: false; status: number; code: string; error: string };

export async function setQoderContextWindowState(opts: {
  sessionId: string;
  agent?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  tokens: unknown;
  client?: QoderClient | null;
  env?: Record<string, string | undefined>;
}): Promise<QoderContextWindowMutation> {
  // Positive narrowing (null check first): keeps `tokens` at number|null for the rest of
  // the body — the negated guard left it `unknown`, which tsc (strict off in own-source
  // type gates) rejects at every later use.
  const rawTokens = opts.tokens;
  const tokens = rawTokens === null ? null
    : typeof rawTokens === "number" && Number.isSafeInteger(rawTokens) && rawTokens > 0 ? rawTokens : undefined;
  if (tokens === undefined) {
    return { ok: false, status: 400, code: "invalid_tokens", error: "tokens must be a positive integer or null" };
  }
  const target = await resolveQoderContextTarget(opts);
  if (!target) return { ok: false, status: 404, code: "not_qoder", error: "not a Qoder session" };
  if (!target.modelKey) return { ok: false, status: 400, code: "model_unknown", error: "cannot determine the current Qoder model" };
  if (tokens !== null) {
    if (target.choices.length === 0) {
      return { ok: false, status: 400, code: "no_context_window_options", error: "no context-window options for this model" };
    }
    if (!target.choices.includes(tokens)) {
      return {
        ok: false, status: 400, code: "invalid_context_window",
        error: `context window must be one of ${target.choices.join(", ")}`,
      };
    }
  }
  try {
    const result = writeConfiguredContextWindow(target.info.variant, target.modelKey, tokens, target.location);
    if (tokens === null) delete target.configured;
    else target.configured = tokens;
    return { ok: true, changed: result.changed, view: contextWindowViewFromTarget(target) };
  } catch (e) {
    return {
      ok: false, status: 500, code: "settings_write_failed",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** configDir 兑底（宿主 serverContext 恒带 configDir；按 demo 约定自拼，仅防御性）。 */
function extDataDir(): string {
  return join(dataRoot(), "aiti-qoder-agent", "config");
}

/**
 * recycle 的 id → 重建参数解析（占位 id 不得拿去 --resume）。⚠ 导出仅为单测可达。
 */
export function parseRecycleId(id: string): { sessionId: string; providerType: string } | null {
  const split = (sid: string, providerType: string) => ({ sessionId: isPlaceholderSid(sid) ? "" : sid, providerType });
  if (id.startsWith("qodercn:")) return split(id.slice("qodercn:".length), "aiti-qoder-agent/qoder-cn");
  if (id.startsWith("qoder:")) return split(id.slice("qoder:".length), "aiti-qoder-agent/qoder");
  return null;
}

/** 会话 recycle（D8，共享层 session-recycle.ts）：存量 QoderHandle 升级到当前扩展代码。 */
const recycleApi = createSessionRecycleApi({
  isOwn: (h) => h.id.startsWith("qoder:") || h.id.startsWith("qodercn:"),
  parseId: (id) => parseRecycleId(id),
});

/**
 * 额度归一（内联版）：qoder-core.mjs 是原生 ESM 子模块，jiti 走 native import——
 * 进程内模块缓存不随 reload 更新（新导出拿不到），故归一化内联在 index.ts。
 * 与 qoder-core.quotaFromUsage 同契约（agent-manager 显示用）。
 */
function localQuotaFromUsage(usage: {
  plan?: string;
  buckets?: Array<{ name: string; total?: number; used?: number; remaining?: number; usedPercent?: number }>;
  credits?: { remaining?: number; used?: number; usedPercent?: number; unit?: string; expiresAt?: number };
  quotaExceeded?: boolean;
}): Record<string, unknown> {
  const BUCKET_LABEL: Record<string, string> = { user_quota: "基础配额", add_on_quota: "增购包", org_resource_package: "组织包" };
  const c = usage?.credits ?? {};
  const remaining = typeof c.remaining === "number" ? c.remaining : undefined;
  const unit = c.unit ?? "credits";
  const fmt = (n: number): string => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  const packages = (usage?.buckets ?? []).map((b) => ({
    name: BUCKET_LABEL[b.name] ?? b.name,
    ...(b.remaining !== undefined ? { remaining: b.remaining } : {}),
    ...(b.total !== undefined ? { total: b.total } : {}),
    ...(b.used !== undefined ? { used: b.used } : {}),
    ...(b.usedPercent !== undefined ? { usedPercent: b.usedPercent } : {}),
  }));
  const notes: string[] = [];
  if (usage?.plan) notes.push("套餐：" + usage.plan);
  if (usage?.quotaExceeded) notes.push("配额已耗尽");
  const display = remaining !== undefined
    ? `额度 剩余 ${fmt(remaining)} ${unit}`
    : typeof c.usedPercent === "number" ? `额度 已用 ${fmt(c.usedPercent)}%` : "额度";
  return {
    available: true, display, unit,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(typeof c.used === "number" ? { used: c.used } : {}),
    ...(typeof c.usedPercent === "number" ? { usedPercent: c.usedPercent } : {}),
    ...(typeof c.expiresAt === "number" ? { expiresAt: c.expiresAt } : {}),
    ...(notes.length ? { note: notes.join("；") } : {}),
    packages,
    fetchedAt: Date.now(),
  };
}

/** 账号额度缓存（60s；force=1 绕过；失败 10s 退避，防面板轮询打爆 API）。 */
let quotaCache: { at: number; ttl: number; value: Record<string, unknown> } | null = null;
const QUOTA_TTL_MS = 60_000;
const QUOTA_ERROR_TTL_MS = 10_000;

/** GET /login/quota[?force=1] → 统一额度视图（agent-manager 显示契约；token 不出服务端）。 */
async function quotaView(force: boolean): Promise<Response> {
  if (!force && quotaCache && Date.now() - quotaCache.at < quotaCache.ttl) return Response.json(quotaCache.value);
  const client = await ensureClient();
  if (!client) {
    const v = { available: false, reason: "no-client", note: "Qoder 客户端未就绪（未登录/WASM 未加载）", fetchedAt: Date.now() };
    quotaCache = { at: Date.now(), ttl: QUOTA_ERROR_TTL_MS, value: v };
    return Response.json(v);
  }
  try {
    const v = localQuotaFromUsage(await fetchQoderUsage(client));
    clearAuthFailure(); // 额度查询成功 = 认证可用
    quotaCache = { at: Date.now(), ttl: QUOTA_TTL_MS, value: v };
    return Response.json(v);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isAuthFailure(e)) noteAuthFailure(e);
    // agent-manager 的失败 chip tooltip 读 `error`（note 保持兼容旧消费方）
    const v = { available: false, reason: "fetch-failed", error: msg, note: msg, fetchedAt: Date.now() };
    quotaCache = { at: Date.now(), ttl: QUOTA_ERROR_TTL_MS, value: v };
    return Response.json(v);
  }
}

// ── Backend scan (shared by startup + rescanBackends) ─────────────────────
// Probe + register pass for both qoder variants — unconditional registration:
// a missing CLI still registers the entry (available:false + installHint, the
// dropdown greys it out); re-running the scan flips the snapshot (POST
// /api/session-backends/rescan, host-invoked after boot).
type QoderScanSlot = {
  register(provider: {
    type: string;
    label: string;
    agentKey?: string;
    priority?: number;
    maxCapabilities: SessionCapabilitiesLike;
    available?: boolean;
    installHint?: string;
    listModels?: () => Promise<Array<{ id: string; provider: string; label?: string }>>;
    createSession(options: {
      sessionId?: string;
      cwd?: string;
      extraArgs?: string[];
      model?: { provider: string; id: string };
      agentStarter?: AgentStarterLike;
      attached?: AttachedChildOptions;
    }): Promise<QoderHandle>;
  }): string;
};

// Shown next to the greyed-out dropdown entry when the CLI is not on PATH nor
// in the known install locations.
const QODER_INSTALL_HINT = "Qoder standalone CLI (qodercli / qoderclicn — CC-protocol headless agent; `qoder` is the IDE launcher, not this CLI)";

// ── Model Gateway (docs/aiti-model-gateway-newsession-integration-plan.md) ──
// qoder/qoderclicn read custom providers from settings.json (the schema our qoderclicn
// integration already uses). QODER_CONFIG_DIR isolates that file from the user's config.

function qoderGatewayBaseUrl() {
  const port = process.env.PORT || "3000";
  const basePath = (process.env.PI_WEB_BASE_PATH || "").replace(/\/+$/, "");
  return `http://127.0.0.1:${port}${basePath}/api/extensions/aiti-model-gateway`;
}

/** Raw pi models.json (true provider/model refs; the shared reader returns picker shapes). */
let qoderRawPiCache = null as { at: number; models: unknown } | null;
async function readPiModelsRaw(): Promise<unknown> {
  if (qoderRawPiCache && Date.now() - qoderRawPiCache.at < 30_000) return qoderRawPiCache.models;
  try {
    const file = modelsJsonPath();
    if (existsSync(file)) {
      const models = JSON.parse(readFileSync(file, "utf8"));
      qoderRawPiCache = { at: Date.now(), models };
      return models;
    }
  } catch { /* fall through */ }
  return [];
}

/** Flat chat models from the pi catalog (provider/id/name + advanced config). */
function piChatModels(models: any): any[] {
  const out: any[] = [];
  const push = (provider: string, m: any) => {
    if (!m?.id) return;
    if (m.type && m.type !== "chat") return;
    const extra: any = {};
    for (const k of ["contextWindow", "maxTokens", "reasoning", "input", "cost"]) if (m[k] !== undefined) extra[k] = m[k];
    out.push({ provider, id: String(m.id), ...(m.name ? { name: String(m.name) } : {}), extra });
  };
  if (Array.isArray(models)) { for (const m of models) if (m?.provider) push(String(m.provider), m); }
  else if (models?.providers) {
    for (const [prov, cfg] of Object.entries(models.providers as any)) {
      for (const m of (((cfg as any)?.models) ?? [])) push(prov, m);
    }
  }
  return out;
}

/** Isolated QODER_CONFIG_DIR carrying a `pi-gateway` provider; null when unavailable. */
async function prepareQoderGatewayConfig(variant: string, cacheDir: string): Promise<any> {
  const base = qoderGatewayBaseUrl();
  const token = await ensureGatewayToken({
    baseUrl: base,
    cacheDir,
    name: `qoder-${variant}`,
    subject: "external", // qoder reports its own credits; token counts stay zero
  }).catch(() => null);
  if (!token) return null;
  const models = piChatModels(await readPiModelsRaw());
  if (!models.length) return null;
  const dir = join(cacheDir, "gateway-config");
  try {
    mkdirSync(dir, { recursive: true });
    const refs = models.map((m: any) => `${m.provider}/${m.id}`);
    const settings = {
      providers: {
        "pi-gateway": {
          protocol: "openai",
          authType: "bearer",
          baseUrl: `${base}/v1`,
          apiKey: token,
          model: refs[0],
          models: models.map((m: any, i: number) => ({ model: refs[i], displayName: m.name || m.id })),
        },
      },
      customModels: models.map((m: any, i: number) => ({
        provider: "pi-gateway",
        apiKey: token,
        model: refs[i],
        displayName: `pi: ${m.name || m.id}`,
      })),
    };
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings, null, 2) + "\n", "utf8");
  } catch (e) {
    console.warn("[aiti-qoder-agent] gateway config write failed:", e instanceof Error ? e.message : e);
    return null;
  }
  return { dir, token };
}

const mkQoderProvider = (v: QoderVariantInfo, bin: string | null) => ({
  type: v.type,
  label: v.label,
  agentKey: v.agentKey,
  priority: 20, // 高于通用 CC 族驱动的 10：同 agentKey 时优先由本扩展认领
  // 该二进制的实际能力表（steer 只在探针 pass 时开放；宿主按它门控按钮/降级）
  maxCapabilities: { ...qoderCapabilitiesFor(bin), gateway: "env-restart" as const },
  // Runtime gates (display/docs only, never used for decisions): the probe record decides each bit; this explains why one may be unavailable.
  capabilityGates: [
    { key: "steer", reason: "运行中注入需 ACP 实跑探针通过", probe: "steer-probe-acp" },
    { key: "compact", reason: "CLI 拒绝 /compact 时关闭", probe: "compact-probe" },
  ] as const,
  // Protocol-level surface available before the session starts: the mode dropdown reads this
  // on a cold/placeholder composite id (state route), so it exists before the first send.
  staticCapabilities: { setPermissionMode: true },
  // Availability snapshot: false = CLI missing → dropdown entry greyed out;
  // refreshed on rescan. createSession fails with an install pointer when
  // invoked without the binary.
  ...(bin ? { cli: { program: bin } } : { available: false as const, installHint: QODER_INSTALL_HINT }),
  // 静态目录（新建页选后端时给选择器供数据；无会话即可取，WASM 未就绪时仅 pi 目录）——上次使用的模型置顶
  listModels: async () => [...await qoderStaticCatalog(await ensureClient(), v.stateKey, { variant: v.variant, env: process.env }), ...gatewayModelEntries(await readPiModels())],
  // The core may host this backend's `--acp` process in a detachable wrapper; the
  // handle adopts the live process on reattach (see QoderHandle.adopt).
  detachable: true,
  // Restart clears old handles/wrappers and seeds source history on the new
  // handle (hosting switch verification).
  hostingSwitch: true,
  createSession: (options: {
    sessionId?: string;
    cwd?: string;
    extraArgs?: string[];
    model?: { provider: string; id: string };
    /** Host-injected process strategy (detachable hosting); absent = plain spawn. */
    agentStarter?: AgentStarterLike;
    /** Host recovery: adopt a live process instead of spawning. */
    attached?: AttachedChildOptions;
  }) => {
    // Model Gateway: an isolated QODER_CONFIG_DIR declares the pi-gateway provider and
    // -m picks it; the user config is untouched. Any failure keeps native behavior.
    const rawModel = String(options.model?.id ?? "");
    if (!isGatewayModel(rawModel)) return QoderHandle.start({ ...options, variant: v.variant, client: sharedClient });
    const ref = rawModel.replace(/^gateway:/, "");
    const cacheDir = process.env.AITI_QODER_CACHE_DIR || process.env.HOME + "/.cache/aiti-qoder-agent";
    return (async () => {
      const cfg = await prepareQoderGatewayConfig(v.variant, cacheDir);
      if (!cfg) {
        console.warn("[aiti-qoder-agent] gateway model selected but config unavailable — running native");
        return QoderHandle.start({ ...options, variant: v.variant, client: sharedClient });
      }
      return QoderHandle.start({
        ...options,
        model: { provider: "pi-gateway", id: ref },
        extraArgs: [...(options.extraArgs ?? []), "-m", "pi-gateway/" + ref],
        launchOverride: { ...((options as any).launchOverride ?? {}), env: { ...(((options as any).launchOverride?.env) ?? {}), QODER_CONFIG_DIR: cfg.dir } },
        variant: v.variant,
        client: sharedClient,
      } as never);
    })();
  },
});

function scanQoderBackends(
  slot: QoderScanSlot,
  provide?: <T>(key: string, impl: T) => () => void,
): { registered: string[]; unavailable: string[] } {
  const registered: string[] = [];
  const unavailable: string[] = [];
  const installedVariants = new Set<QoderVariant>();
  for (const v of QODER_VARIANTS) {
    const bin = resolveQoderCli(v.variant);
    const key = slot.register(mkQoderProvider(v, bin));
    if (bin) {
      installedVariants.add(v.variant);
      registered.push(`${key}(${bin})`);
      console.log(`[aiti-qoder-agent] ${v.agentKey}: ${describeSteerGate(steerProbeBook, bin, "acp")} · ${describeCompactGate(compactProbeBook, bin)}`);
    } else {
      unavailable.push(key); // PATH 与安装位均无 → 条目常驻但灰显（装机后 rescan 自动点亮）
    }
  }
  // P2 协议委托：launch 服务（intl 优先，未装则 cn；均未装时 agentKey 仍给 qoder——注册侧按需消费）
  // agentKey 一律是「All Sessions join key」= 复合 id 前缀（CN = qodercn），不是 provider type。
  const primary = qoderVariant(installedVariants.has("cn") && !installedVariants.has("intl") ? "cn" : "intl");
  provide?.("aiti-qoder-agent.launch", {
    agentKey: primary.agentKey,
    capabilities: qoderCapabilitiesFor(resolveQoderCli(primary.variant)),
    // name = provider type（custom-agent 存进 agents.json 的 target，勿改）
    members: QODER_VARIANTS.map((v) => ({ name: v.type, agentKey: v.agentKey, label: v.label })),
    createSessionFromLaunch: (launch: LaunchOverride, options: { sessionId?: string; cwd?: string; extraArgs?: string[]; model?: { provider: string; id: string } }) =>
      QoderHandle.start({
        ...options,
        variant: QODER_VARIANTS.find((v) => v.type === launch.target)?.variant ?? primary.variant,
        client: sharedClient,
        launchOverride: launch,
      }),
  });
  return { registered, unavailable };
}

export default {
  id: "aiti-qoder-agent",
  name: "Qoder CLI (国际/CN 独立 CLI·非 IDE)",
  icon: "icons/terminal.svg",
  client: "dist/qoder-context-window-client.mjs",

  features: [
    spawnEnvFeature("Qoder"), spawnDisplayEnvFeature("Qoder"), spawnCommandFeature("Qoder"), spawnArgsPrefixFeature("Qoder"),
    // Tool-authorization policy. Default allow = the pi stance (trust the agent, answer ordinary
    // tool asks without a card). `ask` restores per-request cards; the desired-mode memory and
    // its re-assert keep working either way.
    {
      id: "qoder.permissionPolicy",
      type: "string" as const,
      label: "工具授权策略",
      group: "Qoder",
      description: "allow（默认，信任 agent：授权档为信任档时普通工具请求直接放行，不弹卡）| ask（普通工具请求先弹卡人工审批）",
      value: "allow",
      placeholder: "allow | ask",
    },
    {
      id: "qoder.contextWindow",
      type: "string" as const,
      label: "上下文窗口",
      group: "Qoder",
      description: "auto（不改写，新建时沿用 Qoder 设置，默认 200K）| 200K | 400K | 1M | max（模型最大档）。仅在该模型无单独设置时写入；会话信息面板可按当前模型即时调整",
      value: "auto",
      placeholder: "auto | 200K | 400K | 1M | max",
    },
  ],


  ui: {
    // session-manager §4.8 slot: contribute the Qoder CN IDE history as an agent source
    provides: ["session-agent-source"],
    sessionInfoPanel: [{ id: "context-window", label: "i18n:qoderContextWindow.title" }],
    modelSelectorFooter: [{ id: "context-window", label: "i18n:qoderContextWindow.footerTitle" }],
    // English manifest-text overrides (name/description/feature labels); zh source lives in the manifest.
    i18n: {
      "zh-CN": {
        "ext.displayName": "Qoder 会话后端",
        "qoderContextWindow.title": "上下文窗口",
        "qoderContextWindow.footerTitle": "Qoder 上下文窗口",
        "qoderContextWindow.default": "默认",
        "qoderContextWindow.auto": "自动",
        "qoderContextWindow.max": "最大",
        "qoderContextWindow.applying": "正在应用…",
        "qoderContextWindow.applied": "已生效",
        "qoderContextWindow.saved": "已保存，下次启动生效",
        "qoderContextWindow.deferredRunning": "已保存；停止当前回合后重启会话生效",
        "qoderContextWindow.savedRestartLater": "已保存；重启会话后生效",
        "qoderContextWindow.saveFailed": "保存失败",
        "qoderContextWindow.loadFailed": "读取上下文窗口失败",
        "qoderContextWindow.modelUnknown": "当前模型未知",
        "qoderContextWindow.catalogUnavailable": "模型窗口列表不可用",
      },
      en: {
        ...spawnFeatureI18nEn(),
        "ext.displayName": "Qoder Session Backend",
        "qoderContextWindow.title": "Context window",
        "qoderContextWindow.footerTitle": "Qoder context window",
        "qoderContextWindow.default": "Default",
        "qoderContextWindow.auto": "Auto",
        "qoderContextWindow.max": "Max",
        "qoderContextWindow.applying": "Applying…",
        "qoderContextWindow.applied": "Applied",
        "qoderContextWindow.saved": "Saved; takes effect next start",
        "qoderContextWindow.deferredRunning": "Saved; stop the current turn, then restart the session to apply",
        "qoderContextWindow.savedRestartLater": "Saved; takes effect after restarting the session",
        "qoderContextWindow.saveFailed": "Save failed",
        "qoderContextWindow.loadFailed": "Could not read context window",
        "qoderContextWindow.modelUnknown": "Current model unknown",
        "qoderContextWindow.catalogUnavailable": "Model window options unavailable",
      },
    },
  },

  server: {
    startup(ctx: {
      /** 扩展数据目录（宿主 serverContext 恒提供；类型上按需声明）。 */
      configDir?: string;
      stateDir?: string;
      /** 跨扩展服务 slot（P2 协议委托；缺省=旧宿主降级）。 */
      services?: { provide<T>(key: string, impl: T): () => void };
      sessionProviders: {
        register(provider: {
          type: string;
          label: string;
          agentKey?: string;
          priority?: number;
          maxCapabilities: SessionCapabilitiesLike;
          createSession(options: {
            sessionId?: string;
            cwd?: string;
            extraArgs?: string[];
            model?: { provider: string; id: string };
            listModels?: () => Promise<Array<{ id: string; provider: string; label?: string }>>;
            agentStarter?: AgentStarterLike;
            attached?: AttachedChildOptions;
          }): Promise<QoderHandle>;
        }): string;
      };
    }) {
      hostSvc = (ctx as any)?.services ?? null; // DI 方案 P1
      captureSpawnEnvFeatures((ctx as any)?.features ?? null); // D1：spawn.env feature 捕获（否则 spawnEnvList 恒空）
      // Permission-policy feature (qoder.permissionPolicy): read per request, so an extman
      // edit applies without a reload.
      hostFeatures = (ctx as any)?.features ?? null;
      // 队列崩溃恢复 sidecar 根（<stateDir>/queues/<sessionId>.json，与 claude-code 后端同配方）
      // QODER_EXT_STATE_DIR pins the sidecar root for tests/seeds (see wireFile/sidecarFile).
      queueStateDir = process.env.QODER_EXT_STATE_DIR
        || ((ctx as { stateDir?: string }).stateDir
          ?? join((ctx as { configDir?: string }).configDir ?? extDataDir(), "state"));
      try { mkdirSync(join(queueStateDir, "queues"), { recursive: true }); } catch { /* exists */ }
      // 任务快照根（<stateDir>/task-lists/<sid>.json）：handle 被空闲 GC/进程重启后，
      // 打开历史会话时 core state 路由经下面的休眠兜底服务读最近一次 task_update。
      taskListDir = join(queueStateDir, "task-lists");
      try { mkdirSync(taskListDir, { recursive: true }); } catch { /* exists */ }
      // 未决应答 sidecar 根（<stateDir>/interactions/<sid>.json）：刷新/重建后重发卡片，
      // 免得 CLI 等一个没人回答的请求把回合永久钉住（2026-09-19 挂 5 小时事故）
      interactionDir = join(queueStateDir, "interactions");
      try { mkdirSync(interactionDir, { recursive: true }); } catch { /* exists */ }
      // steer 探针账本（<stateDir>/steer-probe.json，tools/steer-probe-acp.mjs --record 写入）：
      // 必须在注册会话后端之前读入——能力表与 steer 钩子都在句柄创建时同步判定。
      loadSteerProbeBook(queueStateDir);
      // Compact ledger (<stateDir>/compact-probe.json, tools/compact-probe-acp.mjs --record):
      // compact is on by default; the book only vetoes binaries whose ACP refusal was
      // recorded. Read before backend registration — capability tables are decided
      // synchronously when a handle is created.
      loadCompactProbeBook(queueStateDir);
      ctx.services?.provide?.("aiti-qoder-agent.sessionDormantState", readTaskSnapshot);
      // 受控登录（工具条 🔑）：spawn `login` + NO_BROWSER=true；variant 可由 body 指定，
      // 缺省 cn 优先（本机双 CLI 装机时与 credits 面板一致）、未装才落 intl
      const login = createControlledLogin({
        driver: qoderLoginDriver,
        configDir: (ctx as { configDir?: string }).configDir ?? extDataDir(),
        resolveRuntime: async (argv) => {
          const requested = (argv as { variant?: string } | undefined)?.variant;
          let variant: QoderVariant;
          if (requested === "intl" || requested === "cn") variant = requested;
          else variant = resolveQoderCli("cn") ? "cn" : "intl";
          const bin = resolveQoderCli(variant);
          if (!bin) {
            throw new Error(
              `未找到 Qoder CLI（变体 ${variant}：PATH 与安装位均无 "${qoderLoginBin(variant)}"）——请先安装 qodercli/qoderclicn；` +
              "或在有浏览器的机器上运行其 `login` 完成授权",
            );
          }
          return bin;
        },
        onSuccess: () => {
          clearAuthFailure();
          // 磁盘凭据已换：让下一次查询重建 WASM client（并跳过失败冷却与旧额度缓存）
          sharedClient = null;
          clientFailedAt = 0;
          quotaCache = null;
        },
        log: (m) => console.log(`[aiti-qoder-agent] ${m}`),
      });
      loginApi = mountControlledLoginApi(login);
      loginCtl = login;
      // 变体键全部来自 variants.ts（type=注册键 / agentKey=All Sessions join key=复合 id
      // 前缀 / stateKey=模型状态命名空间）——agentKey 必须等于 session-manager 适配器 id，
      // 否则 findProvidersForAgent 精确匹配落空，该变体的历史行既不能直开也不能接管。
      // 变体探测+注册+launch 服务（可重入；装机后无需重启，经 rescanBackends 重扫）
      const qoderScan = scanQoderBackends(ctx.sessionProviders, ctx.services?.provide);
      console.log(`[aiti-qoder-agent] registered: ${qoderScan.registered.join(", ") || "(no qoder CLI on PATH)"} + launch service`);
      // agent 描述符：agent 管理面（aiti-agent-manager）动态发现用——manager 不写死各家
      ctx.services?.provide?.("aiti-qoder-agent.agent", {
        agent: "qoder",
        label: "Qoder CLI",
        modes: ["url"],
        // /login/status 自报 authState（refresh 被拒 → missing + error），优于 fs 探测：
        // 凭据文件还在、expire_time 还在未来时也能显示"请重新登录"。
        extReportsAuthState: true,
        accountQuota: true, // 账号 credits 额度（GET /login/quota）
        dependencyHint: "Qoder 独立 CLI（qodercli / qoderclicn，CC 协议族 headless agent；非 IDE 启动命令 `qoder`）",
        auth: [
          { kind: "file", path: [".qoder", ".auth", "user"], label: "~/.qoder/.auth/user" },
          { kind: "file", path: [".qoder-cn", ".auth", "user"], label: "~/.qoder-cn/.auth/user" },
        ],
        accountSlots: (c: { home: string }) => [
          { key: "qoder-user", label: "凭据（国际版）", path: join(c.home, ".qoder", ".auth", "user") },
          { key: "qoder-cn-user", label: "凭据（中国版）", path: join(c.home, ".qoder-cn", ".auth", "user") },
        ],
      });
      // P2 协议委托 launch 服务已并入 scanQoderBackends（rescan 重扫时同样刷新）
    },

    /** Backend rescan (POST /api/session-backends/rescan): re-run the probe pass —
     *  CLIs installed after host boot light up without a restart; missing ones stay
     *  greyed out with the install hint. */
    rescanBackends(ctx: {
      sessionProviders: QoderScanSlot;
      services?: { provide<T>(key: string, impl: T): () => void };
    }) {
      const r = scanQoderBackends(ctx.sessionProviders, ctx.services?.provide);
      console.log(`[aiti-qoder-agent] rescan: ${r.registered.length} available / ${r.unavailable.length} not installed`);
      return r;
    },

    /** credits 也暴露为扩展级 API（无需先开会话即可查询）；受控登录 /login/* 优先（未登录时 sharedClient 为 null 也要可达）。 */
    async api(req: Request, ctx: { path: string[]; method: string; searchParams: URLSearchParams }) {
      const recycled = await recycleApi(req, ctx);
      if (recycled) return recycled;
      // session-agent-source provider: must precede ensureClient() — reading the
      // IDE db has nothing to do with CLI login/model client availability.
      const sourceRes = qoderIdeSourceApi(ctx);
      if (sourceRes) return sourceRes;
      const [action] = ctx.path;
      // 账号额度（浏览器 OAuth 档，WASM 解密凭据 → 官方 OpenAPI；未就绪也须可达）
      // 注意：必须在受控登录层之前——controlled-login 对未知 /login/* 返回 404 Response 会吞路由
      if (ctx.path[0] === "login" && ctx.path[1] === "quota" && ctx.method === "GET") {
        return quotaView(ctx.searchParams?.get("force") === "1");
      }
      // /login/status：合并认证失效态（descriptor.extReportsAuthState → agent-manager
      // 红徽章 + 错误行）。受控登录刚成功时先清除——下一次目录/额度查询会采纳新凭据。
      if (ctx.path[0] === "login" && ctx.path[1] === "status" && ctx.method === "GET") {
        const base = loginApi ? await loginApi(req, ctx) : null;
        const body = base ? await base.json().catch(() => ({} as Record<string, unknown>)) : { state: "idle" };
        if (body?.state === "success") clearAuthFailure();
        return Response.json(loginStatusPatch(body, authBroken, hasQoderCredentials()));
      }
      const loginRes = loginApi ? await loginApi(req, ctx) : null;
      if (loginRes) return loginRes;
      if (action === "context-window") {
        const q = ctx.searchParams;
        if (ctx.method === "GET") {
          const view = await getQoderContextWindowState({
            sessionId: q?.get("sessionId") ?? "",
            agent: q?.get("agent"),
            modelId: q?.get("modelId"),
            providerId: q?.get("providerId"),
          });
          if (!view) return Response.json({ ok: false, code: "not_qoder", error: "not a Qoder session" }, { status: 404 });
          return Response.json(view);
        }
        if (ctx.method === "POST") {
          const parsed = await req.json().catch(() => null);
          const body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {};
          const pick = (key: string): string => {
            const value = body[key];
            if (typeof value === "string") return value;
            return q?.get(key) ?? "";
          };
          const result = await setQoderContextWindowState({
            sessionId: pick("sessionId"),
            agent: pick("agent") || null,
            modelId: pick("modelId") || null,
            providerId: pick("providerId") || null,
            tokens: Object.prototype.hasOwnProperty.call(body, "tokens") ? body.tokens : undefined,
          });
          // Explicit discriminant check: `!result.ok` does not narrow this union when
          // tsc runs with strict off (own-source type gates), `=== false` does.
          if (result.ok === false) {
            return Response.json({ ok: false, code: result.code, error: result.error }, { status: result.status });
          }
          return Response.json({ ...result.view, changed: result.changed });
        }
        return Response.json({ ok: false, error: "method not allowed" }, { status: 405 });
      }
      const client = await ensureClient();
      if (!client) return null;
      if (action === "usage" && ctx.method === "GET") {
        try {
          return Response.json({ ok: true, region: client.region.name, usage: await fetchQoderUsage(client) });
        } catch (e) {
          return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (action === "models" && ctx.method === "GET") {
        try {
          const catalog = await client.listModels();
          return Response.json({ ok: true, models: catalog.map((m) => ({ id: m.key, label: m.display_name, reasoning: m.is_reasoning, vl: m.is_vl, priceFactor: m.price_factor })) });
        } catch (e) {
          return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return null;
    },

    /** 扩展停卸/reload：终止进行中的登录进程（状态文件留档，下次 status reconcile 为 failed）。 */
    shutdown() {
      loginCtl?.dispose();
      loginCtl = null;
      loginApi = null;
    },
  },
};

// WASM 客户端启动预热（异步不阻塞；失败不判死刑——消费点 ensureClient 带 60s 冷却自动重试，
// 「先部署后登录」时序下登录完成后首次查询即恢复）
void ensureClient();
