/**
 * pi-web-bridge — pi TUI extension: the /web command bridges this session to a browser.
 *
 * This is the TUI-side endpoint of the multi-agent frontend link (paired with
 * pi-web-ext/aiti-attach-agent on the pi-web side):
 *
 *   /web command
 *     1. Starts a Unix-socket JSONL server (protocol = what aiti-attach-agent speaks).
 *        Commands: prompt/steer/follow_up/abort/get_state/get_messages/
 *                  set_model/set_thinking_level/compact/set_session_name/get_commands/
 *                  queue_manage (list/clear/move/convert/remove/recall/requeue)
 *        get_state additionally carries steering/followUp plus steeringHasImages/
 *        followUpHasImages; queue_manage is the full queue CRUD (the TUI's live
 *        AgentSession is reached through prototype interception, see installQueueCapture).
 *        queue echo: queue_update never reaches the extension event channel (upstream pi
 *        limitation), so the bridge synthesizes and broadcasts it from the queue provider
 *        (enqueue = this bridge's prompt/steer/follow_up while busy or a terminal enqueue;
 *        dequeue = message_start(user); mutations broadcast their planned snapshot)
 *     2. Forwards all agent events (message_* / tool_* / agent_* / turn_* / model_select…)
 *     3. Detached-spawns pi-web (PI_WEB_SOCKET=sockPath); it survives pi exiting
 *        (skipped when the user picks "don't spawn" on the last page, or CLI --no-spawn —
 *        reuse an already-running instance instead)
 *     4. Tells the user the browser URL to open
 *
 * Session ownership: the pi process remains the sole writer. This extension writes the
 * session file once when it bridges an empty session pi has not persisted yet
 * (persistUnwrittenSession) and leaves every later write to pi, so no session contends.
 * pi exits → socket drops → the pi-web side shows "disconnected".
 *
 * Auto-bridge (env PI_WEB_BRIDGE_AUTO=1, runs on session_start, no /web needed):
 *   - CLI full-auto: a plain terminal pi session (no pi-web host marker) auto-attaches
 *     the bridge on startup; any pi-web instance (dev/prod) can open the session
 *     (All Sessions shows the tui-bridge tag), live view + bidirectional IO.
 *     Optional PI_WEB_BRIDGE_BASE points at a running pi-web (used for aiti_* tool
 *     routing / URL derivation; the attach itself goes through bridge-registry.json and
 *     does not depend on that address).
 *   - Subagent auto (§5.4): pi-web host spawn injection + PI_SUBAGENT_CHILD=1, same behavior.
 *   - pi-web in-process agents (PI_WEB_CHILD_MARKER): never auto-bridge / never
 *     register /web (already inside the web).
 *
 * Install: `pi install npm:@aiti-ai/pi-web-bridge` (or add the package dir to
 * settings.json `packages`). Register it through ONE channel only — a package entry
 * already loads both pi.extensions (this file + the aiti-devtools-pi.js bundle); also
 * dropping a copy into ~/.pi/agent/extensions/ makes pi load everything twice
 * ("Tool \"aiti_*\" conflicts with …", two /web bridges). aiti-attach-agent's
 * tools/deploy.mjs detects the package entry and skips the legacy dir install, and at
 * runtime registration-guard.mjs makes the non-authoritative copy stand down even when
 * both copies are already present.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { readFile } from "node:fs/promises";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { platform } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
// Shared bridge registry module (same package ../bridge-registry.ts; deployed along
// with the directory when installed as a directory extension)
import { agentDir, registerBridge, unregisterBridge, bridgeSocketName } from "./bridge-registry";
import { checkDuplicateRegistration } from "./registration-guard.mjs";
// The UI layer is shared with in-process/rpc sessions: with the channel transport it
// renders ctx.ui.custom headlessly and hands cards over pi.events, which this bridge
// relays to the attached page (and back again).
import {
  installRpcUiBridge, activate as activateUiBridge, deactivate as deactivateUiBridge,
  amendUiContextInPlace, getArgumentCompletions, terminalCustomOf, capturedSession,
  REQ_CHANNEL, RES_CHANNEL, CLOSED_CHANNEL,
} from "./rpc-ui-bridge.ts";
// Queue mirror (single source of truth for this session's steering/follow-up drafts)
import { TuiQueueProvider, type LiveSessionQueue } from "./pi-queue.ts";
// The /web setup form and running panel (plain Components, unit-tested headlessly) and
// the remembered choices they start from.
import {
  SetupPanel, RunningPanel, DEFAULT_WEB_PORT,
  type SetupValues, type SetupOutcome, type RunningAction,
} from "./pi-web-panel.ts";
import {
  readPrefs, rememberRun, saveDefaults, resetPrefs, mergedRunPrefs,
  type WebPrefs, type WebRunPrefs,
} from "./pi-web-prefs.ts";

/** Bridge info logs (forwarding traces, load notices) are silent by default:
 *  the TUI must stay clean. Set PI_WEB_BRIDGE_DEBUG=1 when diagnosing the bridge.
 *  Errors and config warnings stay visible regardless. */
const DEBUG_LOG = process.env.PI_WEB_BRIDGE_DEBUG === "1";
const logDebug = (...args: unknown[]): void => {
  if (DEBUG_LOG) console.log(...args);
};

// ── Protocol constants (aligned with aiti-attach-agent) ────────────────────────────────
const FORWARDED_EVENTS = [
  "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_execution_end",
  "agent_start", "agent_end", "agent_settled",
  "turn_start", "turn_end",
  "model_select", "thinking_level_select",
  "session_info_changed",
];

// Shared bridge registry module (same package ../bridge-registry.ts): TUI writes, Web
// reads, single owner of the format

// ── Message i18n (the pi extension layer has no i18n mechanism; minimal string table) ──
// Language: env PI_WEB_BRIDGE_LANG=zh|en explicit > LC_ALL/LANG/LANGUAGE starting with
// "zh" → Chinese; otherwise English. Fixed at process start, never switches at runtime.
type BridgeLang = "zh" | "en";
function detectBridgeLang(): BridgeLang {
  const explicit = (process.env.PI_WEB_BRIDGE_LANG || "").trim().toLowerCase();
  if (explicit === "en" || explicit === "zh") return explicit;
  const lc = process.env.LC_ALL || process.env.LANG || process.env.LANGUAGE || "";
  return /^zh/i.test(lc.trim()) ? "zh" : "en";
}
const ZH_M = {
  customArgsTitle: "自定义参数（可留空直接回车；示例：--base https://pi.example.com:8443/dev ｜ --domain pi.example.com --scheme https）",
  modeTitle: "启动方式",
  modeTakeover: "接管（不起桥：pi-web 内部跑 pi SDK 接手本会话，TUI 不再输入）",
  modeAttach: "attach（起 rpc 桥：pi-web 经 attach 连本会话，IO 转发一起工作）",
  finalTitle: "pi-web 服务（最后一步）",
  finalSpawnOpen: "启动并打开浏览器",
  finalSpawnNoOpen: "只启动，不打开浏览器",
  finalNoSpawn: "不启动（连接已在运行的 pi-web）",
  addrInput: "已有 pi-web 地址（留空回车 = 按 --port/env 推导 http://127.0.0.1:<port>）",
  stopped: "pi-web bridge stopped（pi-web 与 rpc 已关闭）",
  notRunning: "pi-web bridge not running",
  runningTitle: (u: string) => `pi-web bridge 已运行 → ${u}`,
  openBrowser: "打开浏览器",
  noOpenBrowser: "不打开浏览器",
  showInfo: "显示连接信息（URL + 执行的参数）",
  stop: "停止（关闭 pi-web 与 rpc）",
  stillRunning: (u: string) => `桥仍运行中：${u}`,
  infoMsg: (u: string, c: string) => `pi-web bridge: ${u}\n执行的参数：${c}`,
  alreadyRunning: (p: string) => `pi-web bridge already running: ${p}`,
  noSession: "no persisted session to bridge (send a message first)",
  attached: (u: string) => `pi-web attached → ${u}（IO 沿桥转发，一起工作）`,
  takeoverDone: (u: string) => `pi-web 接管 → ${u}（本会话已移交浏览器操作；TUI 请退出本会话避免双写）`,
  lastCommandLabel: "\n执行的参数：",
  idleShutdown: (min: string) => `自动桥空闲超时（${min} 分钟无活动），退出本会话——PI_WEB_IDLE_TIMEOUT_MS 可调，0 禁用`,
  savedDefault: "已保存为默认配置（~/.pi/agent/pi-web-bridge.json）",
  resetDefault: "已重置 /web 配置",
  noLastUrl: "没有可打开的 pi-web 地址（先运行 /web）",
  configTitle: "pi-web 配置",
  configKeep: "保留（关闭）",
  configReset: "重置为默认",
  disconnected: (n: number) => `已断开 ${n} 个页面的连接`,
  notRunningLine: (last: string) => `pi-web bridge not running${last ? `\n上次：${last}` : ""}`,
  installTitle: "pi-web 未安装或启动失败",
  installHint: (entry: string, err: string) => `无法启动 pi-web（${entry}）：${err}\n本机安装：${installCommand()}\n连已有实例（含远程）：/web --attach --no-spawn --base <url>\n文档：https://aiti.pw`,
  installOpen: "打开安装页面（https://aiti.pw）",
  installCopy: "把安装命令放进编辑器（可复制）",
  installContinue: "继续（桥已可用）",
  portBusy: (port: string) => `端口 ${port} 已被占用：新 pi-web 可能起不来；可改用「复用」或换端口。`,
  helpText: [
    "pi-web bridge",
    "",
    "/web                 配置器（无桥）或运行面板（有桥）",
    "/web status          同上（显式）",
    "/web open            打开当前/上次 URL",
    "/web stop | off      停止桥",
    "/web attach [flags]  直接 attach（旧参数全部可用）",
    "/web takeover        直接接管本会话",
    "/web config          查看 / 重置偏好",
    "/web --yes           用保存的默认值直接执行",
    "",
    "flags: --port N --base URL --domain HOST --scheme http|https --webport N",
    "       --open|--no-open --spawn|--no-spawn --takeover|--attach",
  ].join("\n"),
};
const EN_M: typeof ZH_M = {
  customArgsTitle: "Custom args (Enter to skip; e.g. --base https://pi.example.com:8443/dev | --domain pi.example.com --scheme https)",
  modeTitle: "Start mode",
  modeTakeover: "Takeover (no bridge: pi-web runs pi SDK in-process; TUI stops accepting input)",
  modeAttach: "Attach (rpc bridge: pi-web attaches to this session; IO forwarded, work together)",
  finalTitle: "pi-web server (final step)",
  finalSpawnOpen: "Spawn new + open browser",
  finalSpawnNoOpen: "Spawn new, don't open browser",
  finalNoSpawn: "Don't spawn (connect to an already-running pi-web)",
  addrInput: "Existing pi-web URL (empty Enter = derive from --port/env as http://127.0.0.1:<port>)",
  stopped: "pi-web bridge stopped (pi-web & rpc closed)",
  notRunning: "pi-web bridge not running",
  runningTitle: (u: string) => `pi-web bridge already running → ${u}`,
  openBrowser: "Open browser",
  noOpenBrowser: "Don't open browser",
  showInfo: "Show connection info (URL + executed args)",
  stop: "Stop (close pi-web & rpc)",
  stillRunning: (u: string) => `Bridge still running: ${u}`,
  infoMsg: (u: string, c: string) => `pi-web bridge: ${u}\nExecuted as: ${c}`,
  alreadyRunning: (p: string) => `pi-web bridge already running: ${p}`,
  noSession: "no persisted session to bridge (send a message first)",
  attached: (u: string) => `pi-web attached → ${u} (IO forwarded over the bridge, work together)`,
  takeoverDone: (u: string) => `pi-web takeover → ${u} (session handed to the browser; exit this TUI session to avoid double writes)`,
  lastCommandLabel: "\nExecuted as: ",
  idleShutdown: (min: string) => `Auto-bridge idle timeout (${min} min), exiting this session — set PI_WEB_IDLE_TIMEOUT_MS to adjust, 0 to disable`,
  savedDefault: "Saved as the default (~/.pi/agent/pi-web-bridge.json)",
  resetDefault: "Reset the /web preferences",
  noLastUrl: "No pi-web URL to open yet — run /web first",
  configTitle: "pi-web preferences",
  configKeep: "Keep (close)",
  configReset: "Reset to defaults",
  disconnected: (n: number) => `Disconnected ${n} page(s)`,
  notRunningLine: (last: string) => `pi-web bridge not running${last ? `\nLast: ${last}` : ""}`,
  installTitle: "pi-web is missing or failed to start",
  installHint: (entry: string, err: string) => `could not start pi-web (${entry}): ${err}\nInstall locally: ${installCommand()}\nUse an existing instance (incl. remote): /web --attach --no-spawn --base <url>\nDocs: https://aiti.pw`,
  installOpen: "Open the install page (https://aiti.pw)",
  installCopy: "Put the install command in the editor (to copy)",
  installContinue: "Continue (the bridge is up)",
  portBusy: (port: string) => `port ${port} is already in use: the new pi-web may fail to bind. Reuse the running one or change the port.`,
  helpText: [
    "pi-web bridge",
    "",
    "/web                 setup form (no bridge) or running panel (bridge up)",
    "/web status          same, explicitly",
    "/web open            open the current/last URL",
    "/web stop | off      stop the bridge",
    "/web attach [flags]  attach directly (every legacy flag still works)",
    "/web takeover        hand this session to the browser",
    "/web config          show / reset preferences",
    "/web --yes           run with the saved defaults",
    "",
    "flags: --port N --base URL --domain HOST --scheme http|https --webport N",
    "       --open|--no-open --spawn|--no-spawn --takeover|--attach",
  ].join("\n"),
};
const S = ({ zh: ZH_M, en: EN_M })[detectBridgeLang()];

/**
 * Options for a user message that came over the attach socket.
 *
 * A slash draft typed in the browser is a command, not prompt text: pi's TUI editor
 * dispatches it before calling sendUserMessage(), but a bridge-driven send bypasses
 * the editor. Spawned sessions go through inner.prompt(), whose expandPromptTemplates
 * default is true; sendUserMessage() defaults to false, so without this flag every
 * extension command, skill and prompt template reached the model as a literal prompt.
 * Plain prose keeps the old shape (no extra field).
 */
export function attachPromptOptions(text: string, deliverAs?: "steer" | "followUp"): {
  deliverAs?: "steer" | "followUp";
  expandPromptTemplates?: boolean;
} {
  return {
    ...(deliverAs ? { deliverAs } : {}),
    ...(text.startsWith("/") ? { expandPromptTemplates: true } : {}),
  };
}

/** Parse /web args: --port 30141 / --no-open / --open / --no-spawn / --spawn */
function parseWebArgs(raw: string): {
  hasArgs: boolean;
  open?: boolean;
  spawn?: boolean;
  port?: string;
  basePath?: string;
  base?: string;
  scheme?: string;
  domain?: string;
  webport?: string;
  takeover?: boolean;
} {
  const out: ReturnType<typeof parseWebArgs> = { hasArgs: false };
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return out;
  out.hasArgs = true;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = () => {
      const v = tokens[i + 1];
      if (v && !v.startsWith("--")) { i++; return v; }
      return undefined;
    };
    if (t === "--port") { const v = next(); if (v) out.port = v; }
    else if (t === "--base") { const v = next(); if (v) out.base = v; }
    else if (t === "--basepath" || t === "--url") { const v = next(); if (v) out.basePath = v; }
    else if (t === "--scheme") { const v = next(); if (v) out.scheme = v; }
    else if (t === "--domain" || t === "--host") { const v = next(); if (v) out.domain = v; }
    else if (t === "--webport") { const v = next(); if (v) out.webport = v; }
    else if (t === "--takeover") out.takeover = true;
    else if (t === "--attach") out.takeover = false;
    else if (t === "--no-open") out.open = false;
    else if (t === "--open") out.open = true;
    else if (t === "--no-spawn") out.spawn = false;
    else if (t === "--spawn") out.spawn = true;
    // Unknown tokens are ignored (lenient: never blow up on user input)
  }
  return out;
}

/**
 * pi-web's own default port (bin/pi-web-options.js: --port > PORT > 30141). /web derives
 * its fallback the same way, so the port it shows, previews and spawns with always
 * matches what a manually started pi-web on this machine would bind.
 * PI_WEB_BRIDGE_PORT stays the bridge-specific override, above PORT.
 */
export function defaultWebPort(): string {
  return process.env.PI_WEB_BRIDGE_PORT?.trim() || process.env.PORT?.trim() || DEFAULT_WEB_PORT;
}

/** How to install pi-web locally, following the current runtime (bun → bun, else npm). */
export function installCommand(): string {
  return `${process.versions.bun ? "bun" : "npm"} install -g @aiti-ai/pi-web`;
}

/**
 * Strips trailing slashes in linear time. `/\/+$/` backtracks over every run of
 * slashes at every start position, which is quadratic on long runs (CodeQL
 * js/polynomial-redos); these addresses come from config files and the setup form.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* "/" */) end -= 1;
  return value.slice(0, end);
}

/**
 * Resolve the public URL prefix. Priority:
 *   1) --base / --url / a --basepath containing "://" / env PI_WEB_BASE_PATH (whole prefix)
 *   2) --domain (+ --scheme / --webport / --basepath path) combination
 *   3) empty → caller falls back to local http://127.0.0.1:<port>/
 */
function resolveBridgeBase(flags: { base?: string; url?: string; basePath?: string; scheme?: string; domain?: string; webport?: string }): string {
  const whole = flags.base || flags.url
    || (flags.basePath && flags.basePath.includes("://") ? flags.basePath : undefined)
    || process.env.PI_WEB_BASE_PATH;
  if (whole) return stripTrailingSlashes(whole);
  const scheme = flags.scheme || "http";
  if (flags.domain) {
    const host = flags.domain.includes(":") ? flags.domain : flags.domain + (flags.webport ? `:${flags.webport}` : "");
    const path = flags.basePath ? "/" + flags.basePath.replace(/^\/+|\/+$/g, "") : "";
    return `${scheme}://${host}${path}`;
  }
  return "";
}

/**
 * Write the session file pi has not written yet, then reattach the manager to it.
 *
 * pi creates a session file only once the session holds a user or assistant message
 * (setup entries stay in memory until then), so an empty session handed to pi-web
 * resolves to nothing: the page finds sessions by scanning those files, and the
 * bridge registry is keyed by the file path. The header and the entries so far are
 * written here, then the file is reloaded into the manager (`setSessionFile` marks it
 * flushed), so pi appends to this file afterwards instead of creating it again with
 * "wx" at the first message. Same shape as the host's persistBashOnlySession().
 *
 * Returns the session file: unchanged when it already exists, undefined without a
 * header or a manager that cannot reload it.
 */
export function persistUnwrittenSession(manager: {
  getSessionFile(): string | undefined;
  getHeader(): unknown;
  getEntries(): unknown[];
  setSessionFile?(sessionFile: string): void;
}): string | undefined {
  const file = manager.getSessionFile();
  if (!file || existsSync(file)) return file;
  if (typeof manager.setSessionFile !== "function") return undefined;
  const header = manager.getHeader();
  if (!header) return undefined;
  const content = [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  // pi creates the session folder only with its first write; this one comes first.
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    // Lost a race with pi's own first flush: the file is there now, use it.
    if ((e as { code?: string }).code !== "EEXIST") throw e;
    return file;
  }
  manager.setSessionFile(file);
  return file;
}

/**
 * Plumb the URL-prefix config into the spawned pi-web process:
 *   - PI_WEB_BASE_DOMAIN / PI_WEB_ALLOWED_HOSTS ← public domain (guards against DNS
 *     rebinding 403s)
 *   - PI_WEB_BASE_PATH ← subpath (effective for next dev / built via PI_WEB_BUILD_BASEPATH)
 * Configuring the URL text alone does not take effect — without this layer the browser
 * reaches pi-web through a reverse proxy and gets rejected.
 */
function applyBridgeDomainEnv(flags: { base?: string; url?: string; basePath?: string; domain?: string }, env: Record<string, string>): void {
  try {
    const whole = flags.base || flags.url
      || (flags.basePath && flags.basePath.includes("://") ? flags.basePath : undefined);
    const u = whole ? new URL(whole) : flags.domain ? new URL(`http://${flags.domain}`) : null;
    if (u) {
      const host = u.host;
      const hostOnly = host.split(":")[0];
      env.PI_WEB_BASE_DOMAIN = host;
      // The proxied Host header may or may not carry a port — allow both (avoid DNS
      // rebinding false kills)
      env.PI_WEB_ALLOWED_HOSTS = host === hostOnly ? host : `${host},${hostOnly}`;
      if (u.pathname && u.pathname !== "/") env.PI_WEB_BASE_PATH = stripTrailingSlashes(u.pathname);
    }
  } catch {
    /* Parse failure ignored: URL text still goes through the resolveBridgeBase fallback */
  }
}

function openBrowser(url: string): void {
  const [cmd, args] = platform() === "win32"
    ? ["cmd", ["/c", "start", "", url]] as const
    : platform() === "darwin"
      ? ["open", [url]] as const
      : ["xdg-open", [url]] as const;
  const child = spawn(cmd, [...args], { windowsHide: true, detached: true, stdio: "ignore" });
  // A headless host has no opener at all: spawn emits 'error' on the child, and an
  // unhandled one would take the whole pi process down. The URL is printed anyway.
  child.on("error", () => { /* no browser available */ });
  child.unref();
}

/**
 * Terminal enqueue projection: pi's `input` event (source === "interactive") tells us the
 * text AND its images, and `streamingBehavior` says it will be queued rather than run.
 * The bridge mirrors that as a queue row; dropping `images` here made a steer/follow-up
 * typed in the TUI (image pasted into the prompt) show up without its attachment, and any
 * later convert/edit of that row lost the payload for good.
 */
export function tuiInputEnqueue(raw: unknown): {
  kind: "steering" | "followUp";
  text: string;
  images: Array<{ type: "image"; data: string; mimeType: string }>;
} | null {
  const ev = raw as { source?: unknown; text?: unknown; streamingBehavior?: unknown; images?: unknown } | undefined;
  if (!ev || ev.source !== "interactive") return null;
  if (ev.streamingBehavior !== "steer" && ev.streamingBehavior !== "followUp") return null;
  const text = String(ev.text ?? "");
  if (!text) return null;
  return {
    kind: ev.streamingBehavior === "followUp" ? "followUp" : "steering",
    text,
    images: parseImageList(ev.images),
  };
}

/** Validated image attachments (same shape the bridge commands accept). */
function parseImageList(raw: unknown): Array<{ type: "image"; data: string; mimeType: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const im of raw) {
    if (typeof im !== "object" || im === null) continue;
    const o = im as Record<string, unknown>;
    if (o.type !== "image" || typeof o.data !== "string" || typeof o.mimeType !== "string") continue;
    out.push({ type: "image", data: o.data, mimeType: o.mimeType });
  }
  return out;
}

/**
 * Shared reply path for the web-card frame answers that come back over the attach
 * socket. Top-level on purpose: a nested `export` is a module parse error and would
 * take the whole pi CLI down at extension load time.
 */
export async function answerUiCommand(
  cmd: Record<string, unknown>,
  emit: (payload: Record<string, unknown>) => void,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const id = String(cmd.requestId ?? cmd.id ?? "");
  switch (cmd.type ?? "") {
    case "custom_ui_result":
      emit({ id, kind: "result", value: cmd.value });
      return { ok: true };
    case "custom_ui_message":
      emit({ id, kind: "message", message: cmd.message });
      return { ok: true };
    case "extension_ui_input":
      emit({ id, kind: "input", data: String(cmd.data ?? "") });
      return { ok: true };
    case "ui_rpc_request": {
      if (cmd.method === "get_argument_completions") {
        const items = await getArgumentCompletions(String(cmd.name ?? ""), String(cmd.prefix ?? ""));
        return { ok: true, data: items ?? null };
      }
      return { ok: false, error: `unsupported ui_rpc_request: ${String(cmd.method ?? "")}` };
    }
    default:
      return { ok: false, error: `unsupported command: ${String(cmd.type ?? "")}` };
  }
}

/**
 * One-shot reachability probe for candidate pi-web base URLs: GET <base>/api/ping with a
 * hard timeout, all candidates in parallel, first one that answers wins. No timers, no
 * retries, no polling — this runs once per /web invocation.
 *
 * Exported for the unit test; `fetchImpl` is injectable so no test ever touches the network.
 */
export async function probePiWeb(
  candidates: string[],
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ reachable?: string; checked: string[] }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2000;
  const checked = [...new Set(
    candidates.map((c) => stripTrailingSlashes(c.trim())).filter(Boolean),
  )];
  if (checked.length === 0) return { checked };
  const results = await Promise.allSettled(checked.map(async (base) => {
    const res = await fetchImpl(`${base}/api/ping`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`ping ${res.status}`);
    return base;
  }));
  const hit = results.find((r): r is PromiseFulfilledResult<string> => r.status === "fulfilled");
  return { ...(hit ? { reachable: hit.value } : {}), checked };
}

/**
 * A live instance beats a stale remembered address. The form starts from the last run
 * / saved defaults, and those can outlive the thing they point at — classically an
 * address remembered under an older default port (e.g. :3000) while the probe just
 * found the real instance alive on the new one. When the form's address is one the
 * probe checked and it is NOT the one that answered, start from the one that answered
 * instead. Addresses the probe never checked (candidates always include the form's
 * own address, so absence means custom-URL plumbing elsewhere) are left untouched.
 */
export function reconcileAddressWithProbe(address: string, probe: { reachable?: string; checked: string[] }): string {
  if (!probe.reachable) return address;
  const trimmed = stripTrailingSlashes(address.trim());
  if (!trimmed || !probe.checked.includes(trimmed)) return address;
  return probe.reachable;
}

/**
 * One-shot TCP probe: resolves true when something already listens on host:port.
 * A single connect attempt with one timeout — no retries, no polling.
 */
export function portInUse(port: number, host = "127.0.0.1", timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * Degraded-capture report (the pattern pi-omp-feel uses): when the queue capture cannot
 * bind, write one markdown entry with what was checked so the failure is diagnosable
 * offline instead of living only in a status string. Best effort — a report that cannot
 * be written must never disturb the session.
 *
 * Path: `<agent dir>/pi-web-bridge-degraded.md` (PI_CODING_AGENT_DIR aware; overridable
 * with PI_WEB_BRIDGE_DEGRADED_REPORT). Appended, capped at 256 KB (oldest entry dropped
 * by truncation once the cap is hit).
 */
export function degradedReportText(entry: {
  at: string;
  state: string;
  piVersion?: string;
  checks: Record<string, string | boolean | number | undefined>;
  error?: string;
}): string {
  const checks = Object.entries(entry.checks)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `- ${key}: ${String(value)}`)
    .join("\n");
  return [
    `## ${entry.at} — queue capture ${entry.state}`,
    "",
    `- pi: ${entry.piVersion ?? "unknown"}`,
    `- node: ${process.version} (${process.platform})`,
    "",
    "Checks:",
    checks,
    "",
    "Assumptions this capture makes (all private to pi):",
    "- `InteractiveMode` is exported by @earendil-works/pi-coding-agent (or lives in dist/bundle/chunks)",
    "- the instance carries `session`",
    "- `session` has getSteeringMessages / getFollowUpMessages / clearQueue",
    "- `InteractiveMode.prototype.getAllQueuedMessages` / `updatePendingMessagesDisplay` are writable methods",
    "",
    entry.error ? `Error: ${entry.error}` : "No error was thrown.",
    "",
    "The queue panel on pi-web is list-only while this lasts; pi itself is unaffected.",
    "",
  ].join("\n");
}

function degradedReportPath(): string {
  const configured = process.env.PI_WEB_BRIDGE_DEGRADED_REPORT;
  return configured && configured.trim() ? configured : join(agentDir(), "pi-web-bridge-degraded.md");
}

const DEGRADED_REPORT_CAP = 256 * 1024;

export function writeDegradedReport(text: string): void {
  try {
    const path = degradedReportPath();
    mkdirSync(dirname(path), { recursive: true });
    let tooBig = false;
    try { tooBig = statSync(path).size > DEGRADED_REPORT_CAP; } catch { /* new file */ }
    if (tooBig) writeFileSync(path, `# pi-web-bridge degraded capture (older entries dropped at ${new Date().toISOString()})\n\n`);
    appendFileSync(path, text);
    console.log(`[pi-web-bridge] queue capture degraded — report: ${path}`);
  } catch { /* reporting is best effort */ }
}

/**
 * Capture the live pi `AgentSession` of the running TUI.
 *
 * pi's extension API exposes only `ctx.hasPendingMessages()`; the queue itself
 * (clearQueue / getSteeringMessages / getFollowUpMessages) lives on AgentSession and
 * is not reachable from an ExtensionContext. The TUI's `InteractiveMode` instance owns
 * that session, and pi's CLI is a bundle of ESM chunks — importing the very same chunk
 * URLs from inside an extension yields the same module instances the CLI is running, so
 * patching `InteractiveMode.prototype` intercepts the live instance.
 *
 * The intercepted method only records `this.session` (a reference compare per call); it
 * never changes behaviour. `getAllQueuedMessages` is called on every pending-message
 * repaint, so the very first queue change already captures. If pi is running in a mode
 * without InteractiveMode (RPC / in-process pi-web agent), nothing is patched and the
 * provider silently degrades to its mirror-only mode (list works, mutations fail loud).
 */
/**
 * Wrap the two InteractiveMode methods that repaint the pending-message list, purely to
 * remember the live instance (its `session` is the AgentSession the extension API does
 * not hand out).
 *
 * Safety rules, because this is the one place that touches pi's own class:
 *   - the wrapped body NEVER throws into pi: the capture runs in its own try/catch and
 *     the original method is always called with the original receiver and arguments;
 *   - the original return value/throw is passed through untouched;
 *   - a non-writable / accessor-only method is left alone (degrade to list-only);
 *   - the instance is remembered on every call, so /new and /resume (same InteractiveMode,
 *     new session) are followed instead of pinning a dead session.
 * Exported for the unit test; `installQueueCapture` is its only real caller.
 */
export function patchQueueCaptureMethods(
  proto: Record<string, unknown>,
  hooks: {
    onInstance(instance: { session?: unknown }): void;
    onState(state: string): void;
    log?(message: string): void;
  },
  names: string[] = ["getAllQueuedMessages", "updatePendingMessagesDisplay"],
): { patched: string[]; skipped: string[] } {
  const patched: string[] = [];
  const skipped: string[] = [];
  let latched = false;
  const MARK = "__aitiQueueCapture";
  if (proto[MARK]) return { patched, skipped: names }; // another load already wrapped
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    const orig = proto[name];
    if (typeof orig !== "function" || (descriptor && descriptor.writable === false)) {
      skipped.push(name);
      continue;
    }
    proto[name] = function patchedQueueCapture(this: { session?: unknown }, ...args: unknown[]) {
      if (!latched) {
        try {
          if (this && this.session) hooks.onInstance(this as { session?: unknown });
        } catch {
          // Fail once and stop trying (the omp-feel pattern): a pathological session
          // getter must not run on every repaint, and pi's method keeps working.
          latched = true;
          try { hooks.onState("capture-error"); } catch { /* ignore */ }
        }
      }
      return (orig as (...a: unknown[]) => unknown).apply(this, args);
    };
    patched.push(name);
  }
  if (patched.length > 0) proto[MARK] = true;
  return { patched, skipped };
}

function installQueueCapture(provider: {
  setSessionGetter(fn: () => unknown): void;
  setCaptureState(state: string): void;
}): { ensure(): Promise<void> } {
  const captured: { instance: { session?: unknown } | null } = { instance: null };
  provider.setSessionGetter(() => {
    const inst = captured.instance as { session?: unknown } | null;
    if (inst?.session) return inst.session as never;
    // RPC/headless sessions (spawned workers, `--mode rpc`) never build an
    // InteractiveMode, so the TUI repaint capture above can never fire. The ui
    // layer's bindExtensions patch already holds the live AgentSession there —
    // same class, same queue surface — so bind through it instead. captureStatus()
    // answers "bound" as soon as this getter returns non-null (live() reads it).
    const rpc = capturedSession() as LiveSessionQueue | null;
    return (rpc ?? null) as never;
  });

  /** Candidate dirs holding the CLI bundle (the chunks are imported from there). */
  const candidateDirs = (): string[] => {
    const seeds: string[] = [];
    try { seeds.push(dirname(realpathSync(process.argv[1] ?? ""))); } catch { /* argv[1] absent (shebang/SEA) */ }
    try { seeds.push(dirname(realpathSync(process.execPath))); } catch { /* execPath unreadable */ }
    const dirs: string[] = [];
    for (const seed of seeds) {
      // Walk up: the bundle sits at <pkg>/dist/bundle in the npm layout, but a wrapper,
      // a worktree checkout or a SEA build can put it a few levels down.
      let dir = seed;
      for (let i = 0; i < 6 && dir && dir !== dirname(dir); i += 1) {
        dirs.push(dir, join(dir, "bundle"), join(dir, "dist", "bundle"));
        dir = dirname(dir);
      }
    }
    return [...new Set(dirs)];
  };

  const findBundleDir = (): string | null => {
    for (const dir of candidateDirs()) {
      try {
        if (existsSync(join(dir, "cli-runtime.js")) || existsSync(join(dir, "chunks"))) return dir;
      } catch { /* unreadable */ }
    }
    return null;
  };

  /** Remember the live instance (its `session` is what the extension API withholds). */
  let markState: ((state: string) => void) | null = null;
  const captureInstance = (instance: { session?: unknown }): void => {
    const changed = (captured.instance as unknown) !== (instance as never);
    captured.instance = instance as never;
    if (!changed) return;
    const s = instance.session as Record<string, unknown>;
    const ok = typeof s.getSteeringMessages === "function" && typeof s.clearQueue === "function";
    if (markState) markState(ok ? "bound" : "api-missing");
    else provider.setCaptureState(ok ? "bound" : "api-missing");
    logDebug(`[pi-web-bridge] queue capture: live session bound (queue API ${ok ? "available" : "missing"})`);
  };

  let run: Promise<void> | null = null;
  const ensure = (): Promise<void> => {
    if (run) return run;
    run = (async () => {
      // Report every degraded state once (retries must not append the same entry).
      // Declared before try{} so the catch handler can mark("failed") too.
      const checks: Record<string, string | boolean | number | undefined> = {};
      let piVersion: string | undefined;
      const reported = new Set<string>();
      const mark = (state: string, extra?: string): void => {
        provider.setCaptureState(state);
        if (state === "patched" || state === "bound" || state === "pending" || state === "disabled") return;
        if (reported.has(state)) return;
        reported.add(state);
        writeDegradedReport(degradedReportText({
          at: new Date().toISOString(),
          state,
          piVersion,
          checks,
          ...(extra ? { error: extra } : {}),
        }));
      };
      try {
        markState = (state) => mark(state);
        // pi's extension loader aliases "@earendil-works/pi-coding-agent" to the very
        // module instance the CLI runs (the same trick pi-omp-feel documents), so the
        // class we import IS the live one — no bundle archaeology needed. The chunk scan
        // below stays as a fallback for loaders that do not alias.
        let modeFromPackage: { prototype: Record<string, unknown> } | null = null;
        try {
          const pkg = (await import("@earendil-works/pi-coding-agent")) as Record<string, unknown>;
          const candidate = pkg.InteractiveMode;
          if (typeof pkg.VERSION === "string") piVersion = pkg.VERSION;
          checks["package import (aliased)"] = true;
          checks["InteractiveMode exported by the package"] = typeof candidate === "function";
          if (typeof candidate === "function") modeFromPackage = candidate as { prototype: Record<string, unknown> };
        } catch (e) {
          checks["package import (aliased)"] = `failed: ${e instanceof Error ? e.message : String(e)}`;
        }
        if (modeFromPackage) {
          const result = patchQueueCaptureMethods(modeFromPackage.prototype, {
            onInstance: captureInstance,
            onState: (state) => mark(state),
          });
          checks["patched methods"] = result.patched.join(", ") || "none";
          checks["skipped methods"] = result.skipped.join(", ") || "none";
          mark(result.patched.length > 0 ? "patched" : "no-methods");
          if (result.patched.length === 0) logDebug("[pi-web-bridge] queue capture: package class has no queue methods");
          return;
        }
        const bundleDir = findBundleDir();
        checks["bundle dir"] = bundleDir ?? "not found";
        if (!bundleDir) {
          mark("no-bundle");
          logDebug("[pi-web-bridge] queue capture: pi bundle dir not found — queue mutations unavailable (list only)");
          return;
        }
        const chunksDir = join(bundleDir, "chunks");
        let files: string[] = [];
        try {
          const runtime = await readFile(join(bundleDir, "cli-runtime.js"), "utf8");
          files = [...runtime.matchAll(/\.\/chunks\/([A-Za-z0-9_.-]+\.js)/g)].map((m) => m[1]);
        } catch { /* fall through to the directory listing */ }
        if (files.length === 0) files = readdirSync(chunksDir).filter((f) => f.endsWith(".js"));

        let mode: { prototype: Record<string, unknown> } | null = null;
        // Pick the chunk by CONTENT first: importing an arbitrary chunk can execute its
        // side effects (some carry provider setup with top-level awaits), which has been
        // observed to leave the capture stuck before it ever reached the right module.
        // The chunk that defines InteractiveMode was already loaded by the CLI, so its
        // import is a cache hit.
        const pickByContent = (): string | null => {
          for (const f of files) {
            try {
              const text = readFileSync(join(chunksDir, f), "utf8");
              if (text.includes("getAllQueuedMessages") && text.includes("InteractiveMode")) return f;
            } catch { /* unreadable chunk */ }
          }
          return null;
        };
        // Only files whose source mentions the class: importing an arbitrary chunk runs
        // its module side effects (provider setup, watchers), which we must not trigger.
        const mentionsMode = (f: string): boolean => {
          try { return readFileSync(join(chunksDir, f), "utf8").includes("InteractiveMode"); } catch { return false; }
        };
        const ordered = [pickByContent(), ...files.filter(mentionsMode)].filter((f): f is string => Boolean(f));
        for (const f of [...new Set(ordered)]) {
          try {
            const mod = await import(pathToFileURL(join(chunksDir, f)).href);
            const candidate = (mod as Record<string, unknown>).InteractiveMode;
            if (typeof candidate === "function") { mode = candidate as { prototype: Record<string, unknown> }; break; }
          } catch { /* chunk not importable standalone */ }
        }
        if (!mode) {
          mark("no-mode");
          logDebug("[pi-web-bridge] queue capture: InteractiveMode not found in bundle — queue mutations unavailable (list only)");
          return;
        }
        const proto = mode.prototype;
        const result = patchQueueCaptureMethods(proto, {
          onInstance: captureInstance,
          onState: (state) => mark(state),
        });
        if (result.patched.length === 0) {
          mark("no-methods");
          logDebug("[pi-web-bridge] queue capture: pi's queue methods are not wrappable — list only");
          return;
        }
        checks["patched methods"] = result.patched.join(", ");
        mark("patched");
        if (result.skipped.length > 0) logDebug(`[pi-web-bridge] queue capture: skipped ${result.skipped.join(", ")}`);
      } catch (e) {
        mark("failed", e instanceof Error ? e.message : String(e));
        logDebug(`[pi-web-bridge] queue capture failed (list only): ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return run;
  };
  void ensure();
  return { ensure };
}

export default function (pi: ExtensionAPI) {
  // ── Duplicate-load guard (load-time safe, no pi API) ──────────────────────────────
  // pi can load this plugin twice (settings `packages` + the legacy extensions dir).
  // The guard picks the authoritative copy from settings/fs, so the other copy — no
  // matter which one pi loaded first — registers nothing here (no second /web command,
  // no second auto-bridge socket). See registration-guard.mjs.
  const duplicate = checkDuplicateRegistration({ selfUrl: import.meta.url });
  if (duplicate.standDown) {
    logDebug("[pi-web-bridge] skipping duplicate load (" + duplicate.reason + ")");
    return;
  }

  // ── Auto-bridge mode (aiti fork, §5.4 + CLI full-auto) ────────────────────────────────
  // Switch = PI_WEB_BRIDGE_AUTO=1; two kinds of automation depending on process identity:
  // ① HEADLESS_AUTO (subagents): injected by the pi-web host (instrumentation.ts, spawn
  //    env passthrough) + PI_SUBAGENT_CHILD=1 (the upstream pi-args marker stamped on
  //    every child agent process).
  //    Must bypass the host guard — subagent spawn env carries PI_WEB_SOCKET and other
  //    host markers.
  // ② CLI_AUTO (CLI full-auto): the user's shell profile exports PI_WEB_BRIDGE_AUTO=1;
  //    a plain terminal pi session (including -c/--resume) starts the bridge on boot.
  //    The key discriminator = PI_WEB_CHILD_MARKER (stamped by pi-web instrumentation on
  //    itself and all child processes): CLI sessions never carry it, pi-web in-process /
  //    its children always do.
  // Auto behavior = equivalent to "/web --attach --no-spawn --no-open": no wizard, no
  // browser; start bridge + write bridge-registry → opening the session in pi-web
  // attaches to it (non-exclusive, bidirectional IO).
  const AUTO_ENV = process.env.PI_WEB_BRIDGE_AUTO === "1";
  const SUBAGENT_CHILD = process.env.PI_SUBAGENT_CHILD === "1";
  const IN_PI_WEB_HOST = process.env.PI_WEB_CHILD_MARKER !== undefined;
  const HEADLESS_AUTO = AUTO_ENV && SUBAGENT_CHILD;                    // ① subagent
  const CLI_AUTO = AUTO_ENV && !SUBAGENT_CHILD && !IN_PI_WEB_HOST;     // ② CLI full-auto
  const AUTO_BRIDGE = HEADLESS_AUTO || CLI_AUTO;
  // Install the shared UI layer before bindExtensions runs: its bind patch is what
  // captures this session's command runner (argument completions need it). It stays
  // inert until the socket exists — no page means custom() falls back to the TUI.
  if (AUTO_BRIDGE) {
    installRpcUiBridge(pi);
    activateUiBridge("channel");
  }
  // pi-web in-process agents (plan M / spawn backend) also load this extension from
  // ~/.pi/agent/extensions — but there is no TUI there, and /web would leak into the
  // pi-web AI page command list (verified on dev/prod). Host detection = PI_WEB_CHILD_MARKER
  // or any other PI_WEB_* env. ⚠ PI_WEB_BRIDGE_* and PI_WEB_IDLE_TIMEOUT_MS are this
  // extension's user-config namespace (legitimately exported in the shell) and do NOT
  // count as host markers — otherwise CLI_AUTO would self-exclude (PI_WEB_IDLE_TIMEOUT_MS
  // bit us in production: with it set, the auto bridge never registered).
  const HOST_ENV = Object.keys(process.env).some(
    (k) => k.startsWith("PI_WEB_")
      && k !== "PI_WEB_BRIDGE_AUTO" && k !== "PI_WEB_BRIDGE_BASE"
      && k !== "PI_WEB_BRIDGE_PORT" && k !== "PI_WEB_BRIDGE_LANG"
      && k !== "PI_WEB_IDLE_TIMEOUT_MS" && k !== "PI_WEB_BRIDGE_DEBUG",
  );
  if (!HEADLESS_AUTO && (IN_PI_WEB_HOST || HOST_ENV)) {
    logDebug("[pi-web-bridge] skipping /web registration (in-process pi-web agent — this extension only registers in TUI sessions)");
    return;
  }
  let server: Server | null = null;
  let child: ChildProcess | null = null;
  let sockPath: string | null = null;
  let bridgeUrl: string | null = null;   // remembered bridge URL (idempotent display; cleared by /web off)
  let registeredFile: string | null = null; // current registry key (follows in-process /new, /resume switches)
  let lastCommand: string | null = null;  // remembered "executed args" (next /web <args> skips the wizard)
  let lastTools: Array<{ name: string; description: string; active: boolean; parameters?: Record<string, unknown> }> = [];  // tools snapshot from the model request (get_tools data source)
  const clients = new Set<Socket>();
  // Page registry (merged single data stream): each attach connection pushes the set of
  // pageIds served by its own bridge; forwarding routes by args.pageId to the rpc that
  // registered it. Older instances that never push (e.g. production) simply never
  // participate.
  const relayPages = new Map<Socket, Set<string>>();
  let latestCtx: import("@earendil-works/pi-coding-agent").ExtensionContext | null = null;
  let uiRelayUnsubs: Array<() => void> = [];
  let uiRelayActive = false;
  // The terminal's own custom(), captured before startUiRelay amends the live ui
  // context. /web panels must always appear in the terminal: when a page accepts the
  // frame the relay owns the panel and the TUI looks like the command did nothing.
  type CustomFn = import("@earendil-works/pi-coding-agent").ExtensionContext["ui"]["custom"];
  let terminalUiCustom: CustomFn | null = null;
  // Reverse-RPC facade (published to globalThis.__aitiTuiRelay when /web is active, so
  // the connector bundle can handshake across modules)
  let installTuiRelay: { active(): boolean; call(tool: string, args: Record<string, unknown>): Promise<unknown> } | null = null;

  // ── Auto-bridge idle timeout exit (CLI_AUTO only) ─────────────────────────────────────
  // Time control mirrors pi-web inprocess (rpc sessions) idle close: same env
  // PI_WEB_IDLE_TIMEOUT_MS (default 10 min, 0 = disabled, invalid falls back to default
  // with a warning; parse rules aligned with pi-web lib/rpc-manager.ts).
  // Purpose: when a TUI left running by the shell-profile full-auto bridge
  // (PI_WEB_BRIDGE_AUTO=1) sits unused for a long time, don't leave residue
  // (process + bridge socket + the connector's persistent registration retries).
  // Still active at expiry (pi working / a page attached) → re-arm; only truly idle
  // → ctx.shutdown() (Interactive mode already defers to idle when busy).
  // Manual /web (explicit user action) and HEADLESS_AUTO (subagents managed by their
  // parent flow) never auto-exit.
  const IDLE_TIMEOUT_MS = (() => {
    const raw = process.env.PI_WEB_IDLE_TIMEOUT_MS;
    if (raw !== undefined && String(raw).trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
      console.warn(`[pi-web-bridge] invalid PI_WEB_IDLE_TIMEOUT_MS "${raw}", falling back to 10 minutes`);
    }
    return 10 * 60 * 1000;
  })();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  // Wall-clock deadline of the armed idle timer, for the running panel's countdown
  // (the timer itself stays the only authority; this is display data).
  let idleDeadline: number | null = null;
  function onIdleTimeout(): void {
    idleTimer = null;
    idleDeadline = null;
    // Soft check at expiry (rpc-manager-style re-arm semantics): a page attached / pi
    // busy → re-arm instead of closing
    if (clients.size > 0) return idleArm();
    if (latestCtx && !latestCtx.isIdle()) return idleArm();
    try { latestCtx?.ui.notify(S.idleShutdown(String(Math.round(IDLE_TIMEOUT_MS / 60000))), "info"); } catch { /* notify unavailable: don't block */ }
    try { latestCtx?.shutdown(); } catch { /* shutdown failure: cleaned up on next start */ }
  }
  const idleArm = () => {
    if (!CLI_AUTO || IDLE_TIMEOUT_MS === 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleDeadline = Date.now() + IDLE_TIMEOUT_MS;
    idleTimer = setTimeout(onIdleTimeout, IDLE_TIMEOUT_MS);
  };
  const idlePoke = () => { if (CLI_AUTO && IDLE_TIMEOUT_MS !== 0) idleArm(); };

  // ── Queue keeper (synthesized queue_update echo + real queue CRUD) ────────────────────
  // pi's queue_update never reaches the extension event channel (upstream
  // _emitExtensionEvent only forwards 8 event types, so pi.on("queue_update") never
  // fires) — queued steering/follow-up messages are invisible to pi-web unless the
  // bridge reports them. TuiQueueProvider is the single source of truth:
  //   - authoritative reads/writes go through the live AgentSession captured from the
  //     running InteractiveMode prototype (getSteeringMessages / getFollowUpMessages /
  //     clearQueue — same API pi-web core uses in-process);
  //   - the mirror keeps entries (and image hints) for enqueues that pi itself queued;
  //   - every mutation → queue_update broadcast (pi's native payload shape).
  // queue_manage implements the full CRUD family the in-process backend offers:
  // list / clear / move / convert / remove / recall / requeue (each mutation =
  // clearQueue + re-inject survivors, identical to _shared/pi-fork-rpc/remote-queue).
  let tuiQueueDepsCtx: { isIdle(): boolean } | null = null;
  const tuiQueue = new TuiQueueProvider({
    isStreaming: () => Boolean(tuiQueueDepsCtx && !tuiQueueDepsCtx.isIdle()),
    injector: {
      // Re-injection deliberately skips attachPromptOptions: the text was already
      // accepted by pi's queue (slash drafts reach the model as plain text when they
      // are queued with deliverAs), so expanding templates again would turn a queued
      // "/cmd" into a command on the way back in.
      enqueue: (text, deliverAs, images) => {
        const content = images?.length ? [{ type: "text" as const, text }, ...images] : text;
        pi.sendUserMessage(content, { deliverAs });
      },
    },
  });
  // Kill switch: PI_WEB_QUEUE_CAPTURE=0 keeps the bridge off pi's internals entirely
  // (queue panel then stays list-only). Default on.
  const queueCaptureEnabled = process.env.PI_WEB_QUEUE_CAPTURE !== "0";
  if (queueCaptureEnabled) {
    const queueCapture = installQueueCapture(tuiQueue);
    tuiQueue.setCaptureRetry(() => queueCapture.ensure());
  } else {
    tuiQueue.setCaptureState("disabled");
    console.log("[pi-web-bridge] queue capture disabled (PI_WEB_QUEUE_CAPTURE=0) — queue panel is list-only");
  }
  // Calls still running in the TUI (fork): maintained from the already-forwarded
  // tool_execution_start/end events and reported via get_state.runningTools, so a
  // page (re)opening a bridged session restores the running-tools phase without
  // waiting for the next tool event. Module-level would also do; the bridge object
  // lives for the host process either way. Nested calls (parentToolCallId) are
  // excluded, same criteria as the wrapper/adapter trackers; agent_end/settled drop
  // whatever an aborted call left behind.
  const activeToolCalls = new Map<string, { name: string; startedAt: number }>();
  // Every mutation (enqueue / delivered / clear / reorder / self-heal) notifies here →
  // synthesized queue_update broadcast from the authoritative snapshot.
  const broadcastQueueUpdate = (snap: { steering: string[]; followUp: string[] } = tuiQueue.broadcastSnapshot()) => {
    // Attachment flags ride along, like the in-process wrapper's projection: without them
    // the page can only align the previous flags, so a freshly queued image row shows no
    // marker until the next get_state (the reported "needs a manual refresh").
    const flags = tuiQueue.imageFlagsFor(snap);
    broadcast({
      type: "queue_update",
      steering: snap.steering,
      followUp: snap.followUp,
      steeringHasImages: flags.steering,
      followUpHasImages: flags.followUp,
      // The host keys its queue sidecar (restart recovery) by this path; carrying it on
      // every frame keeps recovery working without a state round-trip.
      sessionFile: latestCtx?.sessionManager.getSessionFile?.() ?? "",
    });
  };
  tuiQueue.onChange(broadcastQueueUpdate);
  const queueMirrorPush = (kind: "steering" | "followUp", text: string, images?: Array<{ type: "image"; data: string; mimeType: string }>) => {
    tuiQueue.noteEnqueued(kind, text, images);
  };
  const queueMirrorPopDelivered = (message: unknown): void => {
    const msg = message as { role?: unknown; content?: unknown } | undefined;
    if (!msg || msg.role !== "user") return;
    // Text extraction matches pi's contentText(content, ""): concat type==="text" blocks
    const text = Array.isArray(msg.content)
      ? (msg.content as Array<{ type?: unknown; text?: unknown }>)
          .filter((c) => c && c.type === "text")
          .map((c) => String(c.text ?? ""))
          .join("")
      : "";
    if (!text) return;
    tuiQueue.noteDelivered(text); // no-op (and no broadcast) when the entry is unknown
  };
  const queueMirrorHeal = (ctx: NonNullable<typeof latestCtx>): void => {
    tuiQueue.selfHeal(ctx);
  };
  // Image attachments sent from pi-web (same shape as validateAgentImages:
  // {type:"image",data,mimeType}) — strictly validated per item, then passed through to
  // sendUserMessage (previously dropped silently: queued/steered messages with images
  // lost their attachments). The mirror still records text only (queue_update payload
  // is text-only by design).
  // Shared with the terminal-enqueue projection (tuiInputEnqueue) so both paths validate
  // attachments the same way.
  const parseImages = parseImageList;

  const broadcast = (event: Record<string, unknown>) => {
    // Slimming (O(n²) serialization-storm fix): message_update carries the message
  // field plus assistantMessageEvent.partial (both the ever-growing full message
  // text); streaming fires message_update on every chunk — without stripping, every
  // broadcast re-stringifies the accumulated full text → O(n²) storm (measured 40-90%
  // CPU; long replies blocked >3s, looked like a hang). Consumers (pi-web
  // agent-event-wire.toClientAgentEvent / handle-adapter) only consume deltas and the
  // official implementation strips partial too; the full message arrives via the
  // low-frequency message_end, so broadcasting deltas only loses nothing.
  // Short-circuit: when /web was never run (clients empty) skip even stringify — this
  // extension is unconditionally loaded by pi-web in-process agents which register
  // event listeners; stringify-per-event just to write to 0 clients burns CPU on air
  // (measured 40-90% of the main thread).
    if (clients.size === 0) return;
    if (event.type === "message_update") {
      const ae = event.assistantMessageEvent as Record<string, unknown> | undefined;
      if (typeof ae === "object" && ae !== null && !Array.isArray(ae)) {
        const { partial: _partial, ...delta } = ae;
        void _partial;
        let next: Record<string, unknown> = delta;
        // Matches the official toJsonAssistantMessageEvent: toolcall_start's
        // id/toolName live only in partial.content[contentIndex] — extract them before
        // stripping partial, otherwise the consumer's streaming reducer drops
        // toolcall_start for missing toolName and the tool block only renders at
        // toolcall_end.
        if (ae.type === "toolcall_start") {
          const p = (ae as { partial?: unknown }).partial;
          const content = (typeof p === "object" && p !== null ? (p as { content?: unknown }).content : undefined);
          const idx = typeof ae.contentIndex === "number" ? ae.contentIndex : -1;
          const block = (Array.isArray(content) ? content[idx] : undefined) as Record<string, unknown> | undefined;
          if (block && block.type === "toolCall") {
            next = { ...delta, id: block.id, toolName: block.name };
          }
        }
        event = { type: "message_update", assistantMessageEvent: next };
      }
    }
    const data = JSON.stringify(event) + "\n";
    for (const c of clients) { try { c.write(data); } catch { clients.delete(c); } } // EPIPE: evict the client, never crash the process
  };

  // ── ctx capture (needed by abort/state) + event forwarding ──
  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    // Forward ctx.ui.notify (extension command output, e.g. /vault help) to attached
    // pages so command output pops up in the browser instead of staying TUI-only.
    // Matches pi's internal frame shape: {type:"extension_ui_request",id,method:"notify",message,notifyType}.
    const origNotify = ctx.ui.notify;
    ctx.ui.notify = (message: string, type?: "info" | "warning" | "error") => {
      broadcast({ type: "extension_ui_request", id: randomUUID(), method: "notify", message, notifyType: type });
      origNotify(message, type);
    };
    // Auto-start the bridge (headless subagent / CLI full-auto): equivalent to
    // /web --attach --no-spawn --no-open
    // (idempotent: skips when the server is already running; after /web off, a new
    // in-process session re-auto-bridges — off only affects the current state)
    if (AUTO_BRIDGE && !server) {
      try {
        const base = process.env.PI_WEB_BRIDGE_BASE || "";
        await runWeb(`--attach --no-spawn --no-open${base ? ` --base ${base}` : ""}`, ctx);
        logDebug(`[pi-web-bridge] auto-bridge started (${HEADLESS_AUTO ? "headless subagent" : "CLI"} mode, registered in registry)`);
        idleArm(); // idle clock starts once the bridge is up (CLI_AUTO only; 0 disables / no-op otherwise)
      } catch (e) {
        console.error("[pi-web-bridge] auto-bridge failed:", e instanceof Error ? e.message : String(e));
      }
      return;
    }
    // In-process session switch (/new, /resume → session_start reason=new|resume):
    // re-register the registry against the current session file (socket reuse — event
    // broadcast is process-level anyway). Without re-registering, the registry still
    // points at the old file and opening the new session in the web takes the local
    // open path = double-writer risk (the registry exists precisely to prevent it).
    if (AUTO_BRIDGE && server) {
      try {
        const file = ctx.sessionManager.getSessionFile() ?? "";
        if (file && file !== registeredFile) {
          if (registeredFile) await unregisterBridge(registeredFile);
          await registerBridge(file);
          registeredFile = file;
          logDebug("[pi-web-bridge] session switched → registry re-registered (socket reused)");
        }
        idlePoke(); // session switch (/new, /resume) = activity signal
      } catch (e) {
        console.error("[pi-web-bridge] registry re-register on session switch failed:", e instanceof Error ? e.message : String(e));
      }
    }
  });
  // Event-forwarding listeners are no longer registered unconditionally at the top
  // level (pi.on cannot be unsubscribed and lives for the host process):
  // pi-web in-process agents also load this extension, and registering before /web
  // means every streaming event calls broadcast pointlessly (even short-circuited,
  // that's an extra dispatch). Register only when /web activates (see
  // registerEventListeners); unbridged events never reach this extension at all.
  let eventsRegistered = false;
  const registerEventListeners = () => {
    if (eventsRegistered) return;
    for (const evt of FORWARDED_EVENTS) {
      // Event payloads differ in shape but are all spread and forwarded; route through
      // unknown to avoid per-event overloads
      const handler = (event: unknown) => {
        // Queue dequeue: a user message starting delivery = pi already removed it from
        // its own queue (same ordering as _handleAgentEvent; queue_update reaches the
        // consumer before message_start)
        if (evt === "message_start") queueMirrorPopDelivered((event as { message?: unknown }).message);
        // Fork: track the calls still running for get_state.runningTools (the page's
        // state-read repair path on reopen). Same event the socket already carries.
        if (evt === "tool_execution_start" || evt === "tool_execution_end") {
          const toolCallId = (event as { toolCallId?: unknown }).toolCallId;
          if (evt === "tool_execution_start") {
            if (typeof toolCallId === "string" && typeof (event as { parentToolCallId?: unknown }).parentToolCallId !== "string") {
              const toolName = (event as { toolName?: unknown }).toolName;
              activeToolCalls.set(toolCallId, { name: typeof toolName === "string" && toolName ? toolName : "tool", startedAt: Date.now() });
            }
          } else if (typeof toolCallId === "string") {
            activeToolCalls.delete(toolCallId);
          }
        } else if (evt === "agent_settled" || evt === "agent_end") {
          if (activeToolCalls.size > 0) activeToolCalls.clear();
        }
        broadcast({ type: evt, ...(event as Record<string, unknown>) }); idlePoke();
      };
      (pi.on as (e: string, h: (x: unknown) => void) => void)(evt, handler);
    }
    // Terminal enqueue awareness (blind-spot fix 2026-10-17): while the TUI streams,
    // Enter = prompt({streamingBehavior: "steer"}), Alt+Enter = "followUp"; pi fires
    // the input extension event before its queueing decision (a separate direct
    // channel that bypasses the _emitExtensionEvent whitelist, so pi.on("input")
    // receives it) with payload {text, source, streamingBehavior} — non-empty means it
    // will be queued. Only source==="interactive" counts (bridge-driven commands have
    // source==="extension" and were already pushed at the command entry; no double
    // count). undefined = idle submit (runs immediately; the bubble arrives via
    // message_end and never enters the mirror). If a push ends up not actually queued
    // (race: the run finishes inside the emitInput await gap), the text is popped
    // normally when the first user message of the new run arrives via
    // message_start/end — the mirror stays consistent.
    (pi.on as (e: string, h: (x: unknown) => void) => void)("input", (raw: unknown) => {
      const queued = tuiInputEnqueue(raw);
      if (!queued) return;
      queueMirrorPush(queued.kind, queued.text, queued.images.length ? queued.images : undefined);
    });
    // Tools snapshot: before_provider_request's payload = the model request body
    // (including the tools array) — the real data source for get_tools (the extension
    // API has no tools read; without this listener there is no way to get it).
    (pi.on as (e: string, h: (x: unknown) => void) => void)("before_provider_request", (raw: unknown) => {
      idlePoke(); // a model request going out = activity signal
      const payload = (raw as { payload?: { tools?: unknown } } | undefined)?.payload;
      const list = payload?.tools;
      if (!Array.isArray(list)) return;
      lastTools = (list as Array<Record<string, unknown>>).map((t) => {
        const fn = (typeof t.function === "object" && t.function !== null ? t.function : t) as {
          name?: unknown; description?: unknown; parameters?: Record<string, unknown>;
        };
        return {
          name: String(fn.name ?? t.name ?? ""),
          description: String(fn.description ?? t.description ?? ""),
          active: true,
          ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
        };
      });
    });
    eventsRegistered = true;
  };

  const reply = (socket: Socket, id: string, success: boolean, data?: unknown, error?: string) => {
    // EPIPE (peer already gone) must never become an uncaught exception — that would
    // kill the whole TUI process (confirmed in the field, 06:58:38)
    try {
      socket.write(JSON.stringify({ id, type: "response", success, ...(success ? { data } : { error }) }) + "\n");
    } catch { try { clients.delete(socket); } catch { /* ignore */ } }
  };

  /** Write one UI frame to every attached page; returns the number of live takers. */
  const writeUiFrame = (frame: Record<string, unknown>): number => {
    const line = JSON.stringify(frame) + "\n";
    let takers = 0;
    for (const c of clients) {
      try { c.write(line); takers++; } catch { clients.delete(c); }
    }
    return takers;
  };

  /** Bridge the shared UI layer's pi.events channel onto the attach socket.
   *  The layer is installed at factory time (before bindExtensions), so the live
   *  session's command runner is already captured for argument completions.
   *  pageless sessions answer "declined" and fall back to the terminal UI. */
  const startUiRelay = (): void => {
    if (uiRelayActive) return;
    uiRelayActive = true;
    installRpcUiBridge(pi);
    activateUiBridge("channel");
    // A manual /web binds its session before the extension factory can patch it:
    // splice the delegate onto the live ui context as well. Idempotent.
    if (latestCtx) {
      const ui = latestCtx.ui;
      if (!terminalUiCustom && typeof ui.custom === "function") terminalUiCustom = ui.custom.bind(ui) as CustomFn;
      amendUiContextInPlace(ui as unknown as Record<string, unknown>, "channel");
    }
    uiRelayUnsubs.push(pi.events.on(REQ_CHANNEL, (raw: unknown) => {
      const frame = (raw as { frame?: unknown } | undefined)?.frame;
      if (!frame || typeof frame !== "object") return;
      const takers = writeUiFrame(frame as Record<string, unknown>);
      pi.events.emit(RES_CHANNEL, { id: (frame as { id?: unknown }).id, kind: takers ? "accepted" : "declined" });
    }));
    uiRelayUnsubs.push(pi.events.on(CLOSED_CHANNEL, (raw: unknown) => {
      const id = (raw as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string") return;
      writeUiFrame({ type: "extension_ui_request", id, method: "custom", lines: [], closed: true });
    }));
  };

  const stopUiRelay = (): void => {
    for (const off of uiRelayUnsubs.splice(0)) { try { off(); } catch { /* already gone */ } }
    deactivateUiBridge();
    uiRelayActive = false;
  };

  const handleCommand = async (socket: Socket, cmd: Record<string, unknown>) => {
    const id = String(cmd.id ?? "");
    const type = String(cmd.type ?? "");
    const ctx = latestCtx;
    tuiQueueDepsCtx = ctx; // the provider's streaming gate follows the live ctx
    try {
      switch (type) {
        case "prompt": {
          const text = String(cmd.text ?? "");
          const images = parseImages(cmd.images);
          const content = images.length ? [{ type: "text" as const, text }, ...images] : text;
          const busy = Boolean(ctx && !ctx.isIdle());
          // A page that believes the session is idle sends no streamingBehavior; when the
          // TUI is actually busy, pi rejects such a send ("Agent is already processing") —
          // so default to queueing it as a follow-up, exactly like the in-process
          // backend parks a prompt that arrives mid-run (and ack `queued` so the page
          // drops its optimistic bubble).
          const behavior = cmd.streamingBehavior === "followUp" ? "followUp"
            : cmd.streamingBehavior === "steer" ? "steer"
              : busy ? "followUp" : undefined;
          // Mirror every send, not only the ones we believe will queue: pi decides for
          // itself (a run may start meanwhile), and a row that pi did queue must carry its
          // attachments. A message that starts a turn instead pops its own mirror entry on
          // message_start (noteDelivered), so the mirror cannot go stale.
          queueMirrorPush(behavior === "steer" ? "steering" : "followUp", text, images);
          pi.sendUserMessage(content, attachPromptOptions(text, behavior));
          idlePoke(); // page-driven interaction = activity signal
          return reply(socket, id, true, { queued: busy });
        }
        case "steer": {
          const text = String(cmd.text ?? "");
          const images = parseImages(cmd.images);
          queueMirrorPush("steering", text, images);
          pi.sendUserMessage(images.length ? [{ type: "text" as const, text }, ...images] : text, attachPromptOptions(text, "steer"));
          idlePoke();
          return reply(socket, id, true);
        }
        case "follow_up": {
          const text = String(cmd.text ?? "");
          const images = parseImages(cmd.images);
          queueMirrorPush("followUp", text, images);
          pi.sendUserMessage(images.length ? [{ type: "text" as const, text }, ...images] : text, attachPromptOptions(text, "followUp"));
          idlePoke();
          return reply(socket, id, true);
        }
        case "abort":
          if (!ctx) throw new Error("no active context");
          ctx.abort();
          return reply(socket, id, true);
        case "get_state": {
          if (!ctx) throw new Error("no active context");
          queueMirrorHeal(ctx); // self-heal after TUI-local queue clears (pendingMessageCount=0 with non-empty mirror → clear + rebroadcast)
          // Authoritative queue (live AgentSession) — the same data the in-process
          // backend serves; the mirror is only the fallback before the capture lands.
          const queueText = tuiQueue.broadcastSnapshot();
          const queueFlags = tuiQueue.imageFlagsFor(queueText);
          return reply(socket, id, true, {
            sessionId: ctx.sessionManager.getSessionId?.() ?? "",
            // The host keys the queue sidecar (crash/restart recovery) by this path.
            sessionFile: ctx.sessionManager.getSessionFile?.() ?? "",
            isStreaming: !ctx.isIdle(),
            model: ctx.model ? { id: ctx.model.id, provider: ctx.model.provider } : undefined,
            thinkingLevel: ctx.thinkingLevel,
            pendingMessageCount: ctx.hasPendingMessages() ? 1 : 0,
            // Queued text: data source for the pi-web attach backend's
            // queueManage(list) — the queue panel restores from it after page
            // refresh/reconnect (previously omitted → refresh lost the display)
            steering: queueText.steering,
            followUp: queueText.followUp,
            // "bound" = live AgentSession attached (full CRUD); anything else means the
            // queue panel is list-only in this pi build/mode (see installQueueCapture).
            queueCapture: tuiQueue.captureStatus(),
            // Parallel attachment flags for the queue rows' image icons.
            steeringHasImages: queueFlags.steering,
            followUpHasImages: queueFlags.followUp,
            // Calls still running in the TUI (fork): a page (re)opening the bridged
            // session restores the running-tools phase from this snapshot.
            runningTools: [...activeToolCalls].map(([id, entry]) => ({
              id,
              name: entry.name || "tool",
              elapsedMs: Math.max(0, Date.now() - entry.startedAt),
            })),
          });
        }
        case "queue_export": {
          // Entries with their attachment payloads (SessionHandle.queueExport): the
          // queue panel's attachment viewer and the edit dialog read images from here,
          // so editing/converting a queued image keeps them.
          return reply(socket, id, true, tuiQueue.exportEntries());
        }
        case "queue_manage": {
          // Full queue CRUD, same contract as SessionHandle.queueManage (in-process
          // backend): list / clear / move / convert / remove / recall / requeue.
          // Mutations read the live session queue, clearQueue() it, and re-inject the
          // survivors — identical semantics to the remote-queue layer.
          const req = (cmd.req ?? cmd) as Parameters<typeof tuiQueue.manage>[0];
          if (!ctx) throw new Error("no active context");
          queueMirrorHeal(ctx);
          const result = await tuiQueue.manage(req);
          // Flags must match the text the reply carries: after a re-injection the live
          // session still lags, so align against the reply's own snapshot, not a read-back.
          const flags = tuiQueue.imageFlagsFor({ steering: result.steering, followUp: result.followUp });
          return reply(socket, id, true, {
            ...result,
            steeringHasImages: flags.steering,
            followUpHasImages: flags.followUp,
          });
        }
        case "get_messages": {
          // Flatten to AgentMessage shape (entries are {type,message,...} wrappers)
          const entries = (ctx as NonNullable<typeof ctx>).sessionManager.getEntries() as unknown as Array<Record<string, unknown>>;
          const messages = entries
            .filter((e) => e.type === "message")
            .map((e) => (e.message ?? e) as Record<string, unknown>);
          return reply(socket, id, true, { messages });
        }
        case "get_commands": {
          const commands = pi.getCommands().map((c) => ({ name: c.name, description: c.description, source: c.source }));
          return reply(socket, id, true, { commands });
        }
        case "set_model": {
          if (!ctx) throw new Error("no active context");
          const registry = ctx.modelRegistry as unknown as {
            getAvailableSnapshot?: () => Array<{ provider: string; id: string }>;
            getAvailable?: () => Array<{ provider: string; id: string }>;
          };
          const list = registry.getAvailableSnapshot?.() ?? registry.getAvailable?.() ?? [];
          const found = list.find((m) => m.provider === cmd.provider && m.id === cmd.modelId);
          if (!found) throw new Error(`model not found: ${cmd.provider}/${cmd.modelId}`);
          const ok = await pi.setModel(found as never);
          return ok ? reply(socket, id, true) : reply(socket, id, false, undefined, "no api key");
        }
        case "set_thinking_level":
          pi.setThinkingLevel((cmd.level ?? "off") as never);
          return reply(socket, id, true);
        case "compact":
          if (!ctx) throw new Error("no active context");
          ctx.compact({ customInstructions: typeof cmd.customInstructions === "string" ? cmd.customInstructions : undefined });
          return reply(socket, id, true);
        case "set_session_name":
          pi.setSessionName(String(cmd.name ?? ""));
          return reply(socket, id, true);
        case "get_tools": {
          // Data source = the tools snapshot captured from before_provider_request
          // (the real tool list); an empty array until first captured (frontend shows
          // its normal empty state).
          return reply(socket, id, true, lastTools);
        }
        case "custom_ui_result":
        case "custom_ui_message":
        case "extension_ui_input":
        case "ui_rpc_request": {
          const result = await answerUiCommand(cmd, (payload) => pi.events.emit(RES_CHANNEL, payload));
          return reply(socket, id, result.ok, result.data, result.error);
        }
        default:
          return reply(socket, id, false, undefined, `unsupported command: ${type}`);
      }
    } catch (e) {
      return reply(socket, id, false, undefined, e instanceof Error ? e.message : String(e));
    }
  };

  // Stop the bridge: drop clients + close server + clear URL/executed-args + release the
  // registry entry + kill the spawned pi-web (manual /web off or the management menu's
  // "Stop" = close everything; session_shutdown does NOT kill the child — detached,
  // left to the user)
  const stopBridge = (ctx: { ui: { notify: (m: string, k?: "info" | "error") => void } }) => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; idleDeadline = null; } // after a manual stop, never auto-exit (the user took over)
    for (const c of clients) c.destroy();
    clients.clear();
    server?.close();
    server = null;
    bridgeUrl = null;
    stopUiRelay();
    (globalThis as Record<string, unknown>).__aitiTuiRelay = null; // /web off → reverse RPC offline; connector falls back to direct bridge
    lastCommand = null;
    if (child) {
      // The pi-web launcher often exits after starting next-server, so exitCode is
      // NOT a liveness test: the server keeps the launcher's process group. Kill the
      // group whenever the pid is known, then the child itself as a fallback.
      const pid = child.pid;
      if (pid !== undefined && platform() !== "win32") {
        try { process.kill(-pid, "SIGTERM"); } catch { /* group already gone */ }
      }
      try { child.kill(); } catch { /* already exited */ }
    }
    child = null;
    if (latestCtx) void unregisterBridge(registeredFile ?? latestCtx.sessionManager.getSessionFile() ?? "");
    registeredFile = null;
    // runWeb's notifySafe helper is scoped to the command body — calling it here threw
    // ReferenceError on every /web off (after the cleanup, so the stop silently worked
    // and the notice never showed). Notify through the ctx this helper already carries.
    try { ctx.ui.notify(S.stopped, "info"); } catch { /* headless ctx */ }
  };

  /** Build the "executed args" string: assemble this run's choices into a reusable /web command line (skips the TUI wizard). */
  function buildCommandArgs(flags: { port?: string; takeover?: boolean; base?: string; url?: string; basePath?: string; scheme?: string; domain?: string; webport?: string }, o: { open: boolean; spawn: boolean }): string {
    const parts: string[] = [flags.takeover ? "--takeover" : "--attach"];
    if (flags.port) parts.push(`--port ${flags.port}`);
    const base = resolveBridgeBase(flags);
    if (base) parts.push(`--base ${base}`);
    parts.push(o.open ? "--open" : "--no-open");
    if (!o.spawn) parts.push("--no-spawn");
    return `/web ${parts.join(" ")}`;
  }

  // ── /web interaction: setup form, running panel, remembered choices ─────────────────
  const notifyBridge = (ctx: import("@earendil-works/pi-coding-agent").ExtensionContext, msg: string, level: "info" | "warning" | "error"): void => {
    if (AUTO_BRIDGE) {
      // Auto-bridge runs unattended: keep the terminal quiet (errors stay visible,
      // everything else requires PI_WEB_BRIDGE_DEBUG=1).
      if (level === "error" || process.env.PI_WEB_BRIDGE_DEBUG === "1") {
        console.log(`[pi-web-bridge] ${msg}`);
      }
      return;
    }
    try { ctx.ui.notify(msg, level); } catch { /* headless ctx fallback */ }
  };

  /** Pages attached right now (page-registry sum, connection count as the fallback). */
  const runningPages = (): number => {
    let n = 0;
    for (const ids of relayPages.values()) n += ids.size;
    return n || clients.size;
  };

  /** Idle countdown as display text (the armed timer stays the only authority). */
  const idleRemainingText = (): string => {
    if (!CLI_AUTO || IDLE_TIMEOUT_MS === 0) return "off";
    if (!idleDeadline) return "not armed";
    const left = Math.max(0, idleDeadline - Date.now());
    const minutes = Math.floor(left / 60_000);
    const seconds = Math.floor((left % 60_000) / 1000);
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  };

  /** Terminal-first custom(): /web panels never get silently handed to a page. */
  const customUi = (ctx: import("@earendil-works/pi-coding-agent").ExtensionContext): CustomFn => {
    // terminalCustomOf() is authoritative: ui.custom may already be the page-first
    // delegate (the ui layer wraps it at bind time). The captured copy covers hosts
    // where the layer was installed after the context was amended.
    const raw = terminalCustomOf(ctx.ui) ?? terminalUiCustom;
    return typeof raw === "function"
      ? (raw as CustomFn).bind(ctx.ui)
      : (ctx.ui.custom.bind(ctx.ui) as CustomFn);
  };

  const flagsFromValues = (v: SetupValues): ReturnType<typeof parseWebArgs> => {
    const out: ReturnType<typeof parseWebArgs> = {
      hasArgs: true,
      takeover: v.mode === "takeover",
      ...(v.address.trim() ? { base: v.address.trim() } : {}),
      ...(v.port.trim() ? { port: v.port.trim() } : {}),
      ...(v.domain.trim() ? { domain: v.domain.trim(), scheme: v.scheme } : {}),
      spawn: v.target === "spawn",
      open: v.open,
    };
    // Extra args win over the form fields (the preview uses the same merge, so what
    // is shown is exactly what runs).
    const extra = parseWebArgs(v.extra);
    for (const key of Object.keys(extra) as Array<keyof typeof extra>) {
      if (key === "hasArgs") continue;
      if (extra[key] !== undefined) (out as Record<string, unknown>)[key] = extra[key];
    }
    return out;
  };

  const runPrefsFromValues = (v: SetupValues): WebRunPrefs => ({
    mode: v.mode,
    target: v.target,
    ...(v.address.trim() ? { address: v.address.trim() } : {}),
    ...(v.port.trim() ? { port: v.port.trim() } : {}),
    ...(v.domain.trim() ? { domain: v.domain.trim(), scheme: v.scheme } : {}),
    open: v.open,
    ...(v.extra.trim() ? { extra: v.extra.trim() } : {}),
  });

  const setupValuesFromPrefs = (prefs: WebPrefs, fallbackAddress: string): SetupValues => {
    const merged = mergedRunPrefs(prefs);
    return {
      mode: merged.mode === "takeover" ? "takeover" : "attach",
      // No remembered choice → the caller decides from the probe (openSetupPanel);
      // "spawn" is the safe fallback so a dead address never looks like a live target.
      target: merged.target === "reuse" ? "reuse" : merged.target === "spawn" ? "spawn" : "spawn",
      address: merged.address ?? fallbackAddress,
      port: merged.port ?? "",
      domain: merged.domain ?? "",
      scheme: merged.scheme === "https" ? "https" : "http",
      open: merged.open ?? true,
      extra: merged.extra ?? "",
    };
  };

  const previewFor = (v: SetupValues): string => {
    const f = flagsFromValues(v);
    const parts = [f.takeover ? "--takeover" : "--attach"];
    if (f.spawn === false) parts.push("--no-spawn");
    parts.push(f.open === false ? "--no-open" : "--open");
    const base = resolveBridgeBase(f);
    if (base) parts.push(`--base ${base}`);
    else parts.push(`--port ${f.port || defaultWebPort()}`);
    if (f.domain) parts.push(`--domain ${f.domain}`, `--scheme ${f.scheme}`);
    if (v.extra.trim()) parts.push(v.extra.trim());
    return `/web ${parts.join(" ")}`;
  };

  const completionsFor = (
    field: "address" | "port" | "domain" | "extra",
    prefix: string,
    prefs: WebPrefs,
    candidates: string[],
  ): string[] => {
    const bases = [...new Set([
      ...candidates,
      ...prefs.recentBases,
      `http://127.0.0.1:${defaultWebPort()}`,
    ])];
    const parse = (text: string): URL | null => { try { return new URL(text); } catch { return null; } };
    // pi-web's own default first, then the well-known instance ports, then everything
    // seen in the remembered bases.
    const ports = [...new Set([defaultWebPort(), "3000", "30142", "20341", ...bases.map((b) => parse(b)?.port ?? "").filter(Boolean)])];
    const hosts = [...new Set(bases.map((b) => parse(b)?.hostname ?? "").filter(Boolean))];
    if (field === "address") return bases.filter((item) => item.startsWith(prefix));
    if (field === "port") return ports.filter((item) => item.startsWith(prefix));
    if (field === "domain") return hosts.filter((item) => item.startsWith(prefix));
    // Extra args: complete the value of the flag just typed, otherwise the flag itself.
    const tokens = prefix.split(/\s+/);
    const last = tokens[tokens.length - 1] ?? "";
    const head = prefix.slice(0, prefix.length - last.length);
    const flag = tokens.length >= 2 ? tokens[tokens.length - 2] : "";
    const withHead = (items: string[]): string[] => items.filter((item) => item.startsWith(last)).map((item) => head + item);
    if (flag === "--port") return withHead(ports);
    if (flag === "--base") return withHead(bases);
    if (flag === "--scheme") return withHead(["http", "https"]);
    if (flag === "--domain") return withHead(hosts);
    const flags = [
      "--port ", "--base ", "--domain ", "--scheme ", "--webport ",
      "--open", "--no-open", "--spawn", "--no-spawn", "--takeover", "--attach",
    ];
    return flags.filter((item) => item.startsWith(prefix));
  };

  /** The single-screen setup form; null when the component closed without an outcome. */
  const openSetupPanel = async (ctx: import("@earendil-works/pi-coding-agent").ExtensionContext): Promise<SetupOutcome | null> => {
    // The form is a TUI component; rpc/headless hosts have no terminal to drive it.
    if ((ctx as { mode?: string }).mode && (ctx as { mode?: string }).mode !== "tui") {
      notifyBridge(ctx, "no interactive terminal for the /web form — use /web --attach --base <url> (see /web help)", "error");
      return null;
    }
    const dir = agentDir();
    const prefs = readPrefs(dir);
    const port = defaultWebPort();
    const fallbackAddress = process.env.PI_WEB_BRIDGE_BASE || `http://127.0.0.1:${port}`;
    const initial = setupValuesFromPrefs(prefs, fallbackAddress);
    if (!initial.address) initial.address = `http://127.0.0.1:${port}`;
    if (!initial.port) initial.port = port;
    const candidates = [...new Set([
      initial.address,
      process.env.PI_WEB_BRIDGE_BASE ?? "",
      prefs.last.address ?? "",
      ...prefs.recentBases,
      `http://127.0.0.1:${port}`,
    ].map((item) => stripTrailingSlashes(item.trim())).filter(Boolean))].slice(0, 6);
    // One probe per invocation, never a loop: a reachable instance only reorders the
    // defaults (reuse first) and fills an empty address.
    const probe = await probePiWeb(candidates);
    if (probe.reachable && !initial.address) initial.address = probe.reachable;
    // A remembered address that no longer answers loses to the instance the probe
    // just found alive (e.g. an address saved under an older default port).
    initial.address = reconcileAddressWithProbe(initial.address, probe);
    // Only a fresh start follows the probe: an explicit earlier choice (last/defaults)
    // stays the default. Nothing reachable → spawn, so Enter does something useful.
    const rememberedTarget = prefs.last.target ?? prefs.defaults.target;
    if (rememberedTarget === undefined) initial.target = probe.reachable ? "reuse" : "spawn";
    const outcome = await customUi(ctx)<SetupOutcome>((_tui, theme, _keybindings, done) => new SetupPanel(theme, {
      initial,
      lang: detectBridgeLang(),
      probe,
      installCmd: installCommand(),
      sessionLabel: ctx.sessionManager.getSessionId?.()?.slice(0, 8) ?? "?",
      buildPreview: previewFor,
      completions: (field, prefix) => completionsFor(field, prefix, prefs, candidates),
    }, done));
    return outcome ?? null;
  };

  /** Status + actions for the bridge that is already running. */
  const openRunningPanel = async (ctx: import("@earendil-works/pi-coding-agent").ExtensionContext): Promise<void> => {
    if (!server) return;
    // No terminal for the panel: print the same information instead.
    if ((ctx as { mode?: string }).mode && (ctx as { mode?: string }).mode !== "tui") {
      notifyBridge(ctx, S.infoMsg(bridgeUrl ?? "", lastCommand ?? "") + `\nsocket: ${sockPath ?? "-"}\npages: ${runningPages()}`, "info");
      return;
    }
    const snap = tuiQueue.broadcastSnapshot();
    const action = await customUi(ctx)<RunningAction>((_tui, theme, _keybindings, done) => new RunningPanel(theme, {
      info: {
        url: bridgeUrl ?? "",
        socket: sockPath ?? "",
        pages: runningPages(),
        queue: `${tuiQueue.captureStatus()} · steer ${snap.steering.length} · follow-up ${snap.followUp.length}`,
        idle: idleRemainingText(),
      },
      lang: detectBridgeLang(),
    }, done));
    switch (action) {
      case "open":
        if (bridgeUrl) openBrowser(bridgeUrl);
        break;
      case "show-url":
        if (bridgeUrl) {
          try { ctx.ui.setEditorText(bridgeUrl); } catch { /* editor unavailable */ }
          notifyBridge(ctx, bridgeUrl, "info");
        }
        break;
      case "details":
        notifyBridge(ctx, `${S.infoMsg(bridgeUrl ?? "", lastCommand ?? "")}\nsocket: ${sockPath ?? "-"}\npages: ${runningPages()}\nqueue: ${tuiQueue.captureStatus()}`, "info");
        break;
      case "disconnect": {
        const n = clients.size;
        for (const c of clients) c.destroy();
        clients.clear();
        relayPages.clear();
        notifyBridge(ctx, S.disconnected(n), "info");
        break;
      }
      case "stop":
        stopBridge(ctx);
        break;
      default:
        break;
    }
  };

  const openConfigPanel = async (ctx: import("@earendil-works/pi-coding-agent").ExtensionContext): Promise<void> => {
    const dir = agentDir();
    const prefs = readPrefs(dir);
    notifyBridge(ctx, [
      `defaults: ${JSON.stringify(prefs.defaults)}`,
      `last:     ${JSON.stringify(prefs.last)}`,
      `recent:   ${prefs.recentBases.join(", ") || "(none)"}`,
    ].join("\n"), "info");
    const choice = await ctx.ui.select(S.configTitle, [S.configKeep, S.configReset]);
    if (choice && choice.startsWith(S.configReset)) {
      resetPrefs(dir);
      notifyBridge(ctx, S.resetDefault, "info");
    }
  };

  // Command body (shared by TUI /web and the auto-bridge): empty rawArgs opens the
  // interactive wizard (TUI only); args go direct. Under AUTO_BRIDGE everything logs to
  // console to keep the UI noise-free — callers guarantee direct args + base ready
  // (env PI_WEB_BRIDGE_BASE); the interactive branch guards itself.
  const runWeb = async (rawArgs: string, ctx: import("@earendil-works/pi-coding-agent").ExtensionContext): Promise<void> => {
    const notifySafe = (msg: string, level: "info" | "warning" | "error") => notifyBridge(ctx, msg, level);
      // /web off: stop the bridge (server + clients + registry; event listeners can't be
      // unsubscribed since pi.on is one-way, but broadcast short-circuits on empty
      // clients → zero cost; the next /web restores forwarding)
      const arg = typeof rawArgs === "string" ? rawArgs.trim().toLowerCase() : "";
      // Parse args up front: the management branch (server already running) also reads
      // flags.takeover etc., avoiding TDZ
      const flags = parseWebArgs(typeof rawArgs === "string" ? rawArgs : String(rawArgs ?? ""));
      if (arg === "off" || arg === "stop" || arg === "close" || arg === "--off") {
        if (!server) {
          notifySafe("pi-web bridge not running", "info");
          return;
        }
        stopBridge(ctx);
        return;
      }
      const first = arg.split(/\s+/)[0] ?? "";
      if (first === "help" || first === "--help" || first === "-h") {
        notifySafe(S.helpText, "info");
        return;
      }
      if (first === "status" || first === "info") {
        if (server) await openRunningPanel(ctx);
        else {
          const prefs = readPrefs(agentDir());
          notifySafe(S.notRunningLine(lastCommand ?? prefs.last.url ?? prefs.last.address ?? ""), "info");
        }
        return;
      }
      if (first === "config") {
        await openConfigPanel(ctx);
        return;
      }
      if (first === "open") {
        const url = bridgeUrl ?? readPrefs(agentDir()).last.url;
        if (!url) { notifySafe(S.noLastUrl, "info"); return; }
        openBrowser(url);
        return;
      }
      if (server) {
        // Idempotent: the bridge already runs → status + actions panel (headless
        // subagents have no TUI: just log and keep going).
        if (HEADLESS_AUTO) { logDebug(`[pi-web-bridge] already running: ${bridgeUrl ?? sockPath ?? ""}`); return; }
        await openRunningPanel(ctx);
        return;
      }
      const sessionFile = ctx.sessionManager.getSessionFile();
      // Empty session (file not lazily persisted yet) may still bridge: the registry
      // lookup by id and the socket attach need no file, only a session id (the file is
      // history replay), and step 3 writes the file when there is one to write.
      if (!sessionFile && !ctx.sessionManager.getSessionId()) throw new Error(S.noSession);

      // ── Mode decision: flags go direct; no args opens the single-screen form ──
      let openBrowser_ = true;
      let doSpawn = true;
      let panelExtra = "";
      if (arg === "--yes" || arg === "-y") {
        // Re-run the remembered choices without the form (scripts, muscle memory).
        const values = setupValuesFromPrefs(readPrefs(agentDir()), "");
        Object.assign(flags, flagsFromValues(values));
        openBrowser_ = flags.open ?? values.open;
        doSpawn = flags.spawn ?? (values.target === "spawn");
      } else if (!flags.hasArgs || first === "panel" || first === "edit") {
        if (HEADLESS_AUTO) {
          notifySafe("headless: use /web --attach --no-spawn --base <url>", "error");
          return;
        }
        const outcome = await openSetupPanel(ctx);
        if (!outcome || outcome.action === "cancel") return;
        if (outcome.action === "save") {
          saveDefaults(agentDir(), runPrefsFromValues(outcome.values));
          notifySafe(S.savedDefault, "info");
          return;
        }
        if (outcome.action === "reset") {
          resetPrefs(agentDir());
          notifySafe(S.resetDefault, "info");
          return;
        }
        Object.assign(flags, flagsFromValues(outcome.values));
        panelExtra = outcome.values.extra;
        openBrowser_ = flags.open ?? outcome.values.open;
        doSpawn = flags.spawn ?? (outcome.values.target === "spawn");
      } else {
        // Direct flags (legacy path, unchanged semantics); attach/takeover are also
        // accepted as the first word.
        if (first === "takeover") flags.takeover = true;
        if (first === "attach") flags.takeover = false;
        if (flags.open !== undefined) openBrowser_ = flags.open;
        if (flags.spawn !== undefined) doSpawn = flags.spawn;
      }

      const port = flags.port || defaultWebPort();

      // 1. Socket server (attach mode only: rpc interface + event broadcast; takeover
      //    starts no bridge)
      const takeover = flags.takeover === true;
      if (!takeover) {
      sockPath = bridgeSocketName(process.pid);
      // Reverse-RPC response routing: aiti_* tools are forwarded over this socket into
      // the in-process pi-web bridge (merged single stream: no HTTP/auth/port reachability
      // needed — reuses the existing attach connection; frame protocol see
      // aiti-attach-agent/index.ts handleAitiBridgeReq). Response frame ids get the "rr"
      // prefix.
      let relaySeq = 0;
      const relayPending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
      installTuiRelay = {
        active: () => {
          if (server === null) return false;
          // Any peer that pushed a registration frame (even with pages=0 at the time —
          // page claims may arrive after attach) is a forwardable peer
          return relayPages.size > 0;
        },
        call: (tool: string, args: Record<string, unknown>): Promise<unknown> =>
          new Promise((_resolve, reject) => {
            const pid = typeof args.pageId === "string" ? args.pageId : null;
            // Self-healing routing: peers holding the pageId go first, tried one by one
            // (20s each); silent peers are evicted; only total failure throws → the
            // connector falls back to the direct bridge. Zombie connections no longer
            // block for 120s.
            const matched: Array<{ sock: Socket; ids: Set<string> }> = [];
            const others: Array<{ sock: Socket; ids: Set<string> }> = [];
            for (const [c, ids] of relayPages) {
              if (pid && ids.has(pid)) matched.push({ sock: c, ids });
              else others.push({ sock: c, ids });
            }
            const candidates = [...matched, ...others];
            logDebug(`[pi-web-bridge] relay → ${tool} | clients=${clients.size} candidates=matched${matched.length}+other${others.length} | pageId=${pid ?? "-"}`);
            if (candidates.length === 0) return reject(new Error("relay: no rpc peer has registered pages"));
            const attempt = (idx: number): Promise<unknown> => {
              if (idx >= candidates.length) return Promise.reject(new Error("relay: all candidate peers failed to answer"));
              const { sock } = candidates[idx];
              const id = "rr" + ++relaySeq;
              return new Promise((resolve2, reject2) => {
                const timer = setTimeout(() => {
                  if (relayPending.delete(id)) {
                    relayPages.delete(sock); // evict silent peer (half-open/zombie connection)
                    reject2(new Error(`relay timeout (20s): ${tool} @peer${idx}`));
                  }
                }, 20_000);
                relayPending.set(id, { resolve: resolve2, reject: reject2, timer });
                try {
                  sock.write(JSON.stringify({ id, type: "aiti_bridge_req", tool, args }) + "\n");
                } catch (e) {
                  clearTimeout(timer);
                  relayPending.delete(id);
                  relayPages.delete(sock);
                  reject2(new Error("relay write EPIPE: " + (e instanceof Error ? e.message : String(e))));
                }
              });
            };
            return attempt(0).catch(() => attempt(1).catch(() => (candidates.length > 2 ? attempt(2) : Promise.reject(new Error("relay: all peers failed")))));
          }),
      };
      (globalThis as Record<string, unknown>).__aitiTuiRelay = installTuiRelay;
      await new Promise<void>(async (resolve, reject) => {
        server = createServer((socket) => {
          clients.add(socket);
          idlePoke(); // a page attach connection = activity signal (resets the idle clock)
          // Write errors like EPIPE/ECONNRESET must never become uncaught exceptions
          // that kill the whole TUI process
          // (field-confirmed: reply() writing to a closed client → EPIPE → process exit
          // → relay/registration all lost)
          socket.on("error", () => { try { clients.delete(socket); relayPages.delete(socket); } catch { /* ignore */ } });
          let buf: Buffer = Buffer.alloc(0);
          socket.on("data", (chunk: Buffer | string) => {
            // Accumulate bytes, split on \n as Buffer, then decode each line as utf8
            // (hardening A1 style) — per-chunk toString() can split multi-byte
            // characters across chunks, JSON.parse fails → the frame is silently lost
            // (relay fake timeouts)
            const c = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            buf = buf.length === 0 ? c : Buffer.concat([buf, c]);
            let i: number;
            while ((i = buf.indexOf(0x0a)) !== -1) {
              const line = buf.subarray(0, i).toString("utf8");
              buf = buf.subarray(i + 1);
              try {
                const cmd = JSON.parse(line) as Record<string, unknown>;
                // ① Page registry push (pi-web → pi): update this connection's routable
                //    pageId set; older instances that never pushed (e.g. production)
                //    never become forwarding targets
                if (cmd.type === "aiti_pages") {
                  const pages = Array.isArray(cmd.pages) ? cmd.pages : [];
                  relayPages.set(socket, new Set(pages.map((p) => String((p as { pageId?: unknown }).pageId ?? "")).filter(Boolean)));
                  logDebug(`[pi-web-bridge] aiti_pages ← via=${String(cmd.via ?? "?")} pages=${pages.length}`);
                  continue;
                }
                // ② Reverse-RPC responses (id=rr*) → route to relayPending; everything
                //    else is a forward command frame
                if (cmd.type === "response" && typeof cmd.id === "string" && cmd.id.startsWith("rr")) {
                  const p = relayPending.get(cmd.id);
                  if (!p) continue;
                  clearTimeout(p.timer);
                  relayPending.delete(cmd.id);
                  if (cmd.success === true) {
                    // Consume the piggybacked page-registry refresh (the peer syncs the
                    // latest pageId set on every forwarded response, covering the lag of
                    // "registered only once at connect": new/closed pages take effect on
                    // the next hop)
                    const d = cmd.data as { __pages?: { pages?: Array<{ pageId?: unknown }> } } | undefined;
                    if (d && d.__pages && Array.isArray(d.__pages.pages)) {
                      relayPages.set(socket, new Set(d.__pages.pages.map((q) => String((q as { pageId?: unknown }).pageId ?? "")).filter(Boolean)));
                    }
                    p.resolve(cmd.data);
                  } else p.reject(new Error(String(cmd.error ?? "relay failed")));
                } else {
                  void handleCommand(socket, cmd);
                }
              } catch { /* ignore */ }
            }
          });
          socket.on("close", () => { clients.delete(socket); relayPages.delete(socket); });
        });
        server.once("error", (err: Error) => { server = null; reject(err); });
        if (platform() !== "win32") {
          // Clean up stale socket files left by crashes (Windows named pipes manage
          // themselves; no such step needed). ⚠ The await must complete BEFORE listen:
          // otherwise the async import may run unlinkSync after listen already resolved,
          // deleting the just-created socket file (hit in E2E).
          await import("node:fs").then((fs) => { try { if (sockPath) fs.unlinkSync(sockPath); } catch { /* not there */ } });
        }
        // Socket permissions tightened to owner-only (default 0775 would let any other
        // local user connect and drive the session). Windows named-pipe ACLs isolate by
        // default; no such step needed.
        server.listen(sockPath, () => {
          if (platform() !== "win32" && sockPath) {
            void import("node:fs").then((fs) => { try { fs.chmodSync(sockPath!, 0o600); } catch { /* ignore */ } });
          }
          resolve();
        });
      });

      // 1.5 Register event forwarding only after the bridge is active (zero listeners,
      // zero dispatches before /web)
      registerEventListeners();
      startUiRelay(); // component UI / web cards now have an attached page to answer them
      }

      // 2. Detached-spawn pi-web (socket injected via env; survives pi exiting)
      //    Skipped in attach-only mode (doSpawn=false) — the user already has a pi-web
      if (doSpawn) {
        // One-shot port check (no polling): a listener already there means the new
        // pi-web may fail to bind. Warn only, never block: it may be the very instance
        // the user wants to reuse, and the bridge itself is already up.
        const portNum = Number(port);
        if (Number.isInteger(portNum) && portNum > 0 && await portInUse(portNum)) {
          notifySafe(S.portBusy(port), "warning");
        }
        const entry = process.env.PI_WEB_BRIDGE_ENTRY || "pi-web";
        const childEnv: Record<string, string> = {
          ...process.env,
          PI_WEB_ATTACH_CWD: ctx.cwd,
          PORT: port,
        };
        if (!takeover) childEnv.PI_WEB_SOCKET = sockPath ?? "";
        applyBridgeDomainEnv(flags, childEnv);
        child = spawn(entry, [], {
          windowsHide: true,
          detached: true,
          stdio: "ignore",
          env: childEnv,
        });
        // A missing entry (no pi-web on this machine) emits 'error' on the child; an
        // unhandled one would take the whole pi process down. The bridge itself is
        // already up, so report, offer the install page, and keep going.
        child.on("error", (err: Error) => {
          child = null;
          notifySafe(S.installHint(entry, err.message), "error");
          if (!AUTO_BRIDGE) {
            // The URL as a keypress: a link in a TUI notice is not clickable.
            void ctx.ui.select(S.installTitle, [S.installOpen, S.installCopy, S.installContinue]).then((choice) => {
              if (choice && choice.startsWith(S.installOpen)) openBrowser("https://aiti.pw/");
              else if (choice && choice.startsWith(S.installCopy)) {
                // setEditorText = the same copy trick as "Show URL": the command lands
                // in the editor where the user can copy or adjust it.
                try { ctx.ui.setEditorText(installCommand()); } catch { /* editor unavailable: the notice above carries the command */ }
              }
            }).catch(() => { /* dialog unavailable: the printed URL stays */ });
          }
        });
        child.unref();
      }

      // 3. Persist an empty session, then register it (attach mode only: pi-web
      //    recognizes the ownership and attaches when opening the file). pi writes the
      //    file only with the first user/assistant message while pi-web finds the
      //    session by that file (the registry is keyed by its path), so an empty one
      //    opens nowhere until it is on disk. Takeover opens the same ?session= URL and
      //    needs the file just as much.
      const bridgedFile = persistUnwrittenSession(ctx.sessionManager);
      if (!takeover && bridgedFile) {
        await registerBridge(bridgedFile);
        registeredFile = bridgedFile;
      }

      const basePath = resolveBridgeBase(flags);
      // session param uses the session id (uuid), not the path — AppShell
      // getInitialNavigation matches sessions by id (?session= and ?cwd= are mutually
      // exclusive, cwd wins)
      const sessionParam = ctx.sessionManager.getSessionId() || bridgedFile;
      const url = basePath
        ? `${basePath}/?session=${encodeURIComponent(sessionParam)}`
        : `http://127.0.0.1:${port}/?session=${encodeURIComponent(sessionParam)}`;
      bridgeUrl = url;

      // Merged bridge (two-in-one): if this session has the aiti_* connector installed,
      // its tools should reach the same bridge as the pi-web page being opened (the page
      // launcher connects same-origin to <web>/api/extensions/aiti-devtools/mcp).
      // ⚠ Only merge when there is a real base (the user explicitly pointed at some
      // pi-web) — with CLI full-auto and no PI_WEB_BRIDGE_BASE set, the address derived
      // from the default port is a guess; writing it would only mislead the connector's
      // probing/retries (connecting to a port that does not exist); in that case keep
      // the connector's own bootstrap (standalone bridge).
      if (!process.env.AITI_BRIDGE_URL && basePath) {
        const webBase = stripTrailingSlashes(basePath || `http://127.0.0.1:${port}`);
        process.env.AITI_BRIDGE_URL = webBase + "/api/extensions/aiti-devtools/mcp";
      }

      // 4. Browser open, gated by mode
      if (openBrowser_) openBrowser(url);

      lastCommand = buildCommandArgs(flags, { open: openBrowser_, spawn: doSpawn });
      // Remember what worked: the next /web starts from these values (the panel's
      // own extra args are kept too, so a hand-typed --domain survives).
      rememberRun(agentDir(), {
        mode: takeover ? "takeover" : "attach",
        target: doSpawn ? "spawn" : "reuse",
        address: resolveBridgeBase(flags) || (doSpawn ? `http://127.0.0.1:${port}` : ""),
        ...(flags.port ? { port: flags.port } : {}),
        ...(flags.domain ? { domain: flags.domain } : {}),
        ...(flags.scheme === "http" || flags.scheme === "https" ? { scheme: flags.scheme } : {}),
        open: openBrowser_,
        ...(panelExtra.trim() ? { extra: panelExtra.trim() } : {}),
        url,
      });
      notifySafe(
        (takeover ? S.takeoverDone(url) : S.attached(url)) + S.lastCommandLabel + lastCommand,
        "info",
      );
  };

  const webCommand = {
    description: "Bridge this session to the browser (pi-web)",
    // Discoverable arguments: subcommands first, then every legacy flag.
    getArgumentCompletions: (prefix: string) => {
      const items: Array<{ label: string; value: string; description?: string }> = [
        { label: "status", value: "status", description: "Show the bridge status / running panel" },
        { label: "open", value: "open", description: "Open the current/last pi-web URL" },
        { label: "stop", value: "stop", description: "Stop the bridge" },
        { label: "attach", value: "attach", description: "Attach directly (skip the form)" },
        { label: "takeover", value: "takeover", description: "Hand this session to the browser" },
        { label: "config", value: "config", description: "Show / reset preferences" },
        { label: "help", value: "help", description: "Usage" },
        { label: "--yes", value: "--yes", description: "Run with the saved defaults" },
        { label: "--port ", value: "--port ", description: "pi-web port when spawning" },
        { label: "--base ", value: "--base ", description: "Existing pi-web base URL" },
        { label: "--domain ", value: "--domain ", description: "Public domain" },
        { label: "--scheme ", value: "--scheme ", description: "http or https" },
        { label: "--webport ", value: "--webport ", description: "Port for --domain" },
        { label: "--open", value: "--open" },
        { label: "--no-open", value: "--no-open" },
        { label: "--spawn", value: "--spawn" },
        { label: "--no-spawn", value: "--no-spawn" },
        { label: "--takeover", value: "--takeover" },
        { label: "--attach", value: "--attach" },
      ];
      return items.filter((item) => item.label.startsWith(prefix));
    },
    handler: (rawArgs: string, ctx: import("@earendil-works/pi-coding-agent").ExtensionCommandContext) => runWeb(typeof rawArgs === "string" ? rawArgs : String(rawArgs ?? ""), ctx),
  };
  pi.registerCommand("web", webCommand);

  pi.on("session_shutdown", () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; idleDeadline = null; }
    for (const c of clients) c.destroy();
    clients.clear();
    server?.close();
    server = null;
    bridgeUrl = null;
    stopUiRelay();
    installTuiRelay = null;
    (globalThis as Record<string, unknown>).__aitiTuiRelay = null;
    if (latestCtx) void unregisterBridge(registeredFile ?? latestCtx.sessionManager.getSessionFile() ?? "");
    registeredFile = null;
    if (child && child.exitCode === null) {
      // Bridge down is enough — pi-web keeps running (detached), the user decides
      child.unref();
    }
  });
}
