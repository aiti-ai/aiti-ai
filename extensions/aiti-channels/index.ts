/**
 * aiti-channels · IM channel access + cc-connect big-frontend shell (dual engines side by side)
 *
 * Scope (docs/aiti-channels-extension-plan.md §3.5):
 *   - Hosts cc-connect (process lifecycle owned by aiti, no systemd): install detection / start / stop / restart / health probes
 *   - Panel (big frontend): overview / projects / channels / sessions / config + a 🖥️ admin Tab embedding cc-connect's native Web UI
 *   - Embedding: standalone-subdomain iframe `https://cc.pi.example.com:8443/?token=...`
 *       (the Authelia session cookie domain = example.com wildcard → pi-web's login works on cc.pi.example.com directly;
 *         cc-connect Login supports ?token= auto-login → zero second login, kept for the whole ecosystem)
 *   - Outbound channel: cc-connect Unix socket API (POST /send for text/files, GET /sessions) — verified in practice
 *
 * The server side depends only on Node built-ins; hosting / probing / the socket client live in lib/manager.ts.
 */
import * as manager from "./lib/manager.js";
import * as installer from "./lib/installer.js";
import { collectDiagnostics } from "./lib/diagnostics.js";
import { renderConfig } from "./lib/config-gen.js";
import * as botchannels from "./lib/botchannels.js";
import { readConfigFile } from "./lib/config.js";
import { platformSchema } from "./lib/platform-schema.js";
import { readCardModes, setCardMode } from "./lib/bot-edit.js";
import { deriveAdminUrl } from "./lib/admin-url.js";
import * as chatRelay from "./lib/chat-relay.js";
import * as acp from "./lib/acp-server.js";
import * as procRunner from "./lib/proc-runner.js";
import { execFile } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

// ---- management API proxy helper (v2 full-capability surface) ----
// Root-path allowlist: anything else must NOT leak through to the cc-connect port.
const MGMT_ALLOW = ["status", "restart", "reload", "config", "settings", "agents", "projects", "providers", "cron", "skills", "bridge", "setup"];

function mgmtBase(mOpts: { config?: string }): { port: number; token: string } | null {
  const cfg = readConfigFile(mOpts.config || manager.DEFAULTS.config);
  const mgmt = cfg?.management;
  if (!mgmt?.port) return null;
  return { port: Number(mgmt.port) || 9820, token: String(mgmt.token || "") };
}

/** Proxy one call to the instance management API (Bearer injected server-side;
 *  the client never sees the token). Returns parsed body + HTTP status. */
async function mgmtApi(mOpts: { config?: string }, method: string, apiPath: string, body?: unknown, timeoutMs = 30000): Promise<{ status: number; data: any; error?: string }> {
  const base = mgmtBase(mOpts);
  if (!base) return { status: 0, data: null, error: "instance config has no [management] section (port unknown)" };
  try {
    const r = await fetch(`http://127.0.0.1:${base.port}/api/v1/${apiPath}`, {
      method,
      headers: { "content-type": "application/json", ...(base.token ? { authorization: `Bearer ${base.token}` } : {}) },
      // string bodies arrive as raw JSON text from the mgmt proxy (req.text()) —
      // pass them through verbatim; JSON.stringify-ing them again would wrap
      // the payload in quotes and cc-connect would 400 on every proxied
      // PATCH/POST with a body
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* keep raw (GET /config is TOML text) */ }
    return { status: r.status, data };
  } catch (e: any) {
    console.error("[aiti-channels] instance management unreachable:", e);
    return { status: 0, data: null, error: "instance management unreachable (not running?)" };
  }
}

function parseBody(req: Request): Promise<Record<string, any>> {
  return req.json().catch(() => ({}));
}

/**
 * Strict line-level structural check for config.toml (the bundled reader in
 * lib/config.ts is a permissive extractor, so a mangled file can still "parse"
 * there). Rejects the damage class the surgical editors can introduce: two
 * TOML statements glued on one line, a section marker that is not at line
 * start, unbalanced quotes, and a dangling trailing key without a value.
 * Returns null when the text looks well-formed, else an error string.
 */
function validateTomlStructure(text: string): string | null {
  const lines = text.split(/\r?\n/);
  let inMultiline = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (inMultiline) { if (trimmed.endsWith('"""')) inMultiline = false; continue; }
    if (!trimmed || trimmed.startsWith("#")) continue;
    // a section marker must be the whole statement at line start
    const sect = trimmed.match(/^\[\[?[^\]]+\]\]?$/);
    if (sect) continue;
    if (trimmed.includes("[[") || trimmed.includes("]]")) {
      return `line ${i + 1}: section marker not at line start (glued statements): ${trimmed.slice(0, 80)}`;
    }
    // key = value
    if (!/^[A-Za-z0-9_.\-"]+\s*=/.test(trimmed)) {
      return `line ${i + 1}: not a key = value statement: ${trimmed.slice(0, 80)}`;
    }
    // quote balance (only counts unescaped quotes outside the key part)
    const eq = trimmed.indexOf("=");
    const val = trimmed.slice(eq + 1);
    if (val.includes('"""')) { if (!/"""[\s\S]*"""$/.test(val)) inMultiline = !val.split('"""').length || val.split('"""').length % 2 === 0; continue; }
    let q = 0;
    for (let k = 0; k < val.length; k++) {
      if (val[k] === '"' && val[k - 1] !== "\\") q++;
    }
    if (q % 2 !== 0) return `line ${i + 1}: unbalanced quotes: ${trimmed.slice(0, 80)}`;
  }
  return null;
}

/** Build the [[projects]] TOML block the surgical create appends. Pure —
 *  shared by bot-create-token and the bot-preview-toml preview endpoint. */
function buildCreateBlock(b: Record<string, any>, instId: string): string {
  const project = String(b.project || "").trim();
  const type = String(b.type || "").trim();
  const pureProject = !type;
  const agentType = String(b.agent_type || "piweb");
  const piwebCreate = agentType === "piweb";
  const cliModelSet = agentType !== "piweb" && typeof b.model === "string" && b.model.trim();
  const piModelSet = agentType === "pi" && typeof b.model === "string" && b.model.trim();
  const esc = (v: string) => JSON.stringify(v);
  const agentOptions: string[] = [];
  if (b.work_dir) agentOptions.push(`      work_dir = ${esc(String(b.work_dir))}`);
  if (piwebCreate) {
    agentOptions.push(`      socket = ${esc(acp.acpSocketPath(instId))}`);
    if (!pureProject) agentOptions.push(`      display_name = "AITI Agent"`);
  } else {
    if (cliModelSet || piModelSet) agentOptions.push(`      model = ${esc(String(b.model).trim())}`);
    if (piModelSet && typeof b.thinking === "string" && b.thinking.trim()) agentOptions.push(`      thinking = ${esc(b.thinking.trim())}`);
  }
  const platformLines = pureProject ? [] : [
    "",
    "  [[projects.platforms]]",
    `    type = ${esc(type)}`,
    "    [projects.platforms.options]",
    ...Object.entries((b.options && typeof b.options === "object" ? b.options : {}) as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
      .map(([k, v]) => `      ${k} = ${esc(String(v))}`),
  ];
  return [
    "",
    "[[projects]]",
    `  name = ${esc(project)}`,
    "  [projects.agent]",
    `    type = ${esc(agentType)}`,
    "    [projects.agent.options]",
    ...agentOptions,
    ...platformLines,
    "",
  ].join("\n");
}

// Cross-reload singleton: managed state (dataDir) lives on globalThis. The key includes LIB_VERSION — a reload ships a new module version and thus a fresh instance.
function mgr(): typeof manager {
  const g = globalThis as Record<string, any>;
  const key = `__aitiChannels_${(manager as any).LIB_VERSION || "dev"}`;
  if (!g[key]) g[key] = manager;
  return g[key] as typeof manager;
}

function settingsFile(): string {
  // getManager() = the globalThis-cached singleton the load hook configured —
  // the bare module import can be a fresh evaluation after hot reload with an
  // empty _dataDir (the same module-split pitfall acp-server.ts guards against)
  return path.join(mgr().getDataDir(), "settings.json");
}
function readSettings(): Record<string, any> {
  try { return JSON.parse(fs.readFileSync(settingsFile(), "utf8")) || {}; } catch { return {}; }
}
function writeSettings(patch: Record<string, any>): void {
  const next = { ...readSettings(), ...patch };
  fs.mkdirSync(mgr().getDataDir(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2));
}

function pageOrigin(req: Request): string {
  try {
    const proto = req.headers.get("x-forwarded-proto") || "http";
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || "";
    return host ? `${proto}://${host}` : "";
  } catch { return ""; }
}

/** journald tail for a systemd-run unit (async spawn — no event-loop blocking).
 *  Runs with the user-manager env from probeRunner so --user units resolve. */
async function journalTail(unit: string, n: number): Promise<string[]> {
  return new Promise((resolve) => {
    procRunner.probeRunner().then((probe) => {
      execFile("journalctl", ["--user", "-u", unit, "-n", String(n), "--no-pager", "-o", "cat"],
        {
 windowsHide: true, timeout: 5000, env: { ...process.env, ...probe.env }, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => resolve(err ? [] : String(stdout).split(/\r?\n/).filter(Boolean)));
    }).catch(() => resolve([]));
  });
}

export default {
  id: "aiti-channels",
  name: "IM 渠道（cc-connect 大前端）",
  icon: "icon.svg",
  client: "dist/aiti-channels-client.mjs",

  ai: {
    manage: true,
    intro: "AI 能帮我管理 IM 渠道（cc-connect）：发钉钉/飞书消息、查渠道状态/会话/消息日志、启停实例",
    skills: "skills",
  },

  features: [
    { id: "behavior.proxy-bridge", label: "cc-connect 托管", group: "进程行为", default: true,
      description: "接管 cc-connect 进程生命周期（start/stop/restart/探活，不做 systemd）" },
    { id: "behavior.embed-ui", label: "管理台嵌入", group: "进程行为", default: true,
      description: "面板 🖥️ 管理台 Tab 内嵌 cc-connect 原生 Web UI（独立子域 iframe）" },
    { id: "tool.aiti-im-list", label: "aiti-im-list · 渠道/项目/会话清单", group: "agent 工具", default: true,
      description: "列出 IM 渠道/项目/活跃会话（cc-connect）：进程状态、项目清单、活跃会话；发消息前先拿 session_key" },
    { id: "tool.aiti-im-send", label: "aiti-im-send · 发渠道消息", group: "agent 工具", default: true,
      description: "经 cc-connect socket API 向钉钉/飞书/微信等 IM 渠道发文本/文件" },
    { id: "agentTools.enabled", type: "boolean", label: "AI 工具（IM 渠道）", group: "AI", default: false,
      description: "会话内注入 aiti-im-* 工具（默认关；需要时经 aiti-helper 帮助点（🤖）临时启用，或扩展管理器开启）" },
  ],

  ui: {
    clientImmediately: false, // [lazy-load v2] synced to production in M1; lazy loading re-enables it
    // id aligned with the client registration (aiti-channels-open — "channels" was a historical mismatch, found in the M1 audit)
    toolbar: [{ id: "aiti-channels-open", label: "i18n:channels.open", title: "i18n:channels.app.title", icon: "icons/message-circle.svg" }],
    dialogs: [
      { id: "aiti-channels-panel", label: "i18n:it.aiti-channels-panel.label" },
    ],
    i18n: {
      en: {
      "随 pi-web 启动（服务启动时自动拉起本实例；pi-web 停止/重启实例继续运行）": "Start with pi-web (auto-start this instance when the server boots; the instance keeps running across pi-web stops/restarts)",
      "已开启：pi-web 启动时自动拉起本实例": "On: this instance auto-starts when pi-web boots",
      "已关闭": "Off",
      "iframe 空白或报错？先在「Open on phone → Service entry」为 cc 管理台配置服务 vhost（admin 子域），或直接用新窗打开。": "Blank iframe or an error? Expose the cc admin vhost first (Open on phone → Service entry, admin subdomain), or just open it in a new window.",
         "(no bridge adapters connected)": "(no bridge adapters connected)",
      "(no installed skills)": "(no installed skills)",
      "(no project providers)": "(no project providers)",
      "(not set; instance default applies)": "(not set; instance default applies)",
      "Activate": "Activate",
      "Activated": "Activated",
      "Agent": "Agent",
      "Authorized — saving credentials and creating the project…": "Authorized — saving credentials and creating the project…",
      "Backend": "Backend",
      "Bind": "Bind",
      "Bot name (= cc-connect project name)": "Bot name (= cc-connect project name)",
      "Bots": "Bots",
      "Bound": "Bound",
      "Bridge adapters (/bridge/adapters)": "Bridge adapters (/bridge/adapters)",
      "Bridge connected": "Bridge connected",
      "Bridge not connected": "Bridge not connected",
      "Cannot scan? Open the link on your phone": "Cannot scan? Open the link on your phone",
      "Chat": "Chat",
      "Collapse": "Collapse",
      "Confirm bot deletion": "Confirm bot deletion",
      "Confirm project deletion": "Confirm project deletion",
      "Create": "Create",
      "Create (applies after restart)": "Create (applies after restart)",
      "Create global provider": "Create global provider",
      "Created": "Created",
      "Cron jobs": "Cron jobs",
      "Danger zone": "Danger zone",
      "Default model": "Default model",
      "Del": "Del",
      "Delete bot": "Delete bot",
      "Delete global provider": "Delete global provider",
      "Delete project": "Delete project",
      "Delete the project (all platforms and session mappings)": "Delete the project (all platforms and session mappings)",
      "Delete this cron job?": "Delete this cron job?",
      "Deleted": "Deleted",
      "Deleted (applies after instance restart)": "Deleted (applies after instance restart)",
      "Edit": "Edit",
      "Enabled": "Enabled",
      "Expr": "Expr",
      "Expression updated": "Expression updated",
      "Failed: ": "Failed: ",
      "Featured": "Featured",
      "Feishu/Lark official device flow — rescan to switch apps.": "Feishu/Lark official device flow — rescan to switch apps.",
      "Feishu/Lark supports streaming cards (Card JSON 2.0); tool calls show as collapsed summaries.": "Feishu/Lark supports streaming cards (Card JSON 2.0); tool calls show as collapsed summaries.",
      "Fetching QR code…": "Fetching QR code…",
      "Global": "Global",
      "Global settings (/settings)": "Global settings (/settings)",
      "Heartbeat": "Heartbeat",
      "Heartbeat interval (min)": "Heartbeat interval (min)",
      "Interval": "Interval",
      "Interval updated": "Interval updated",
      "Link bot": "Link bot",
      "Loading history…": "Loading history…",
      "Model": "Model",
      "Model providers": "Model providers",
      "Name (e.g. deepseek)": "Name (e.g. deepseek)",
      "New": "New",
      "New global": "New global",
      "No bots yet — click “New bot” to start": "No bots yet — click “New bot” to start",
      "No cron jobs (cc-connect /cron)": "No cron jobs (cc-connect /cron)",
      "No projects yet (create one in Bots/Config first)": "No projects yet (create one in Bots/Config first)",
      "No sessions — sending a message creates one (bridge:web-admin mode)": "No sessions — sending a message creates one (bridge:web-admin mode)",
      "Not configured": "Not configured",
      "Paused": "Paused",
      "Per-project": "Per-project",
      "Pick a session on the left, or just type below (defaults to the web-admin session)": "Pick a session on the left, or just type below (defaults to the web-admin session)",
      "Prefill from preset:": "Prefill from preset:",
      "Prefilled from preset": "Prefilled from preset",
      "Project access scope": "Project access scope",
      "Project detail": "Project detail",
      "Project name": "Project name",
      "Refresh": "Refresh",
      "Remove project provider": "Remove project provider",
      "Remove this bot (DELETE project; applies after instance restart).": "Remove this bot (DELETE project; applies after instance restart).",
      "Removed": "Removed",
      "Reply granularity": "Reply granularity",
      "Rescan": "Rescan",
      "Resumed": "Resumed",
      "Save changes": "Save changes",
      "Scan & create": "Scan & create",
      "Scan with": "Scan with",
      "Search skills & presets…": "Search skills & presets…",
      "Send": "Send",
      "Send to": "Send to",
      "Sending…": "Sending…",
      "Sessions": "Sessions",
      "Settings saved": "Settings saved",
      "Skill catalog presets (/skills/presets)": "Skill catalog presets (/skills/presets)",
      "Skills": "Skills",
      "Standard": "Standard",
      "Streaming card": "Streaming card",
      "Thinking": "Thinking",
      "This platform only supports standard replies (card_mode=legacy).": "This platform only supports standard replies (card_mode=legacy).",
      "Triggered": "Triggered",
      "Unbind": "Unbind",
      "Unbound": "Unbound",
      "Waiting for scan confirmation…": "Waiting for scan confirmation…",
      "WeChat scan signs in via the ilink gateway (OpenClaw wording on the confirm page is expected) — rescan to switch accounts.": "WeChat scan signs in via the ilink gateway (OpenClaw wording on the confirm page is expected) — rescan to switch accounts.",
      "Web-admin session (bridge:web-admin)": "Web-admin session (bridge:web-admin)",
      "Workspace bindings (/workspaces)": "Workspace bindings (/workspaces)",
      "Workspaces": "Workspaces",
      "active": "active",
      "and confirm": "and confirm",
      "api_key must be filled in": "api_key must be filled in",
      "channels.title": "channels.title",
      "connected": "connected",
      "cron expression (current ": "cron expression (current ",
      "degraded": "degraded",
      "installed": "installed",
      "name required": "name required",
      "not running": "not running",
      "pause": "pause",
      "paused": "paused",
      "preset catalog": "preset catalog",
      "presets": "presets",
      "project + cron + prompt required": "project + cron + prompt required",
      "prompt (sent to the agent on schedule)": "prompt (sent to the agent on schedule)",
      "resume": "resume",
      "run": "run",
      "running": "running",
      "typing…": "typing…",
      "unknown": "unknown",
      "work_dir (bot ↔ project 1:1)": "work_dir (bot ↔ project 1:1)",
      "work_dir (defaults to the current workspace)": "work_dir (defaults to the current workspace)",
      "已写回 config.toml，点 💾reload 热应用运行时参数（项目/平台增删改需重启）": "已写回 config.toml，点 💾reload 热应用运行时参数（项目/平台增删改需重启）",
      "运行时参数用 💾reload 热应用；项目/平台增删改需重启实例。": "运行时参数用 💾reload 热应用；项目/平台增删改需重启实例。",
   "配置文件已存在。整份重新生成会覆盖现有文件（服务端已自动备份）。确认覆盖？": "The config file already exists. Full regeneration overwrites it (the server keeps an automatic backup). Overwrite?",
      "整份写回 config.toml？服务端会先自动备份当前文件。": "Write back the whole config.toml? The server backs up the current file first.",
      "config.toml 原文编辑": "config.toml raw editor",
      "保存（自动备份）": "Save (auto-backup)",
      "会话工作台": "Session workbench",
      "IM 广播与日志": "IM broadcast & log",
      "新建什么？": "What do you want to create?",
      "机器人（项目+IM 平台）": "Bot (project + IM platform)",
      "纯项目（稍后接平台）": "Pure project (connect a platform later)",
      "机器人向导五步全程不换 tab；纯项目创建后可在机器人 tab 随时接平台。": "The bot wizard runs five steps in place; pure projects can connect a platform later in the Bots tab.",
      "新建": "New",
      "换 bin 重启": "Reload binary",
      "热应用": "Hot reload",
      "换 bin 重启会中断运行中的会话并加载已安装的新版本。继续？": "Reloading the binary interrupts running sessions and loads the installed version. Continue?",
      "原版管理台 ↗": "Native admin UI ↗",
      "原版管理台": "Native admin UI",
      "待重启": "Pending restart",
      "已写入 config，重启实例后生效": "Written to the config; applies after the instance restarts",
      "已保存 allow_from": "Saved allow_from",
      "活跃会话": "Active sessions",
      "无活跃会话（IM 里给机器人发消息激活）": "No active sessions (message the bot in IM to activate)",
      "消息记录": "Message log",
      "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 实时读取，出站发消息走 socket API，接入细节见原版管理台。": "Channel integrations (DingTalk/Feishu/WeChat...) are defined under [projects] platforms in the cc-connect config (app_id/secret/bot etc.). Outbound messages go through the socket API; see the original admin console for details.",
      "上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect 官方 API 增量写入并热应用，不覆盖整份配置。": "The form above is for FULL config.toml regeneration (bulk setup). For single-project edits use the Projects tab (create/detail) or the Bots tab (scan/token) - they incrementally patch via the cc-connect official API and hot-reload, never overwriting the whole config.",
      "Bots（平台绑定）": "Bots (platform binding)",
      "Pi 内置（默认）": "Pi built-in (default)",
      "TOML 预览 — 已编辑，创建时以此为准（须含 projects 段且项目名一致）": "TOML preview — edited; this is what will be written (must contain a projects section with the same project name)",
      "Token 表单平台": "Token-form platforms",
      "cc-connect 尚未安装——装好后才能托管 IM 渠道。": "cc-connect is not installed yet - install it to host IM channels.",
      "config 当前实际项目": "projects actually in the config",
      "work_dir（工作目录，可后补）": "work_dir (working directory, can be added later)",
      "上一步": "Back",
      "下一步": "Next",
      "下一步：选平台": "Next: pick a platform",
      "下一步：验证": "Next: verify",
      "二维码生成中…": "Generating QR…",
      "会话已删除": "Session deleted",
      "你好，这是一条链路测试消息。": "Hello - this is a link test message.",
      "使用流程：新建项目 → 接平台（机器人 tab 扫码/Token）→ 聊天/会话交互": "Flow: create a project → connect a platform (scan/token in Bots) → chat/sessions",
      "保存 Bot": "Save bot",
      "保存失败": "Save failed",
      "保存失败：": "Save failed: ",
      "停止失败：": "Stop failed: ",
      "全就绪": "All set",
      "凭据": "Credentials",
      "凭据已保存——需要重启实例让平台连上（restart_required）。": "Credentials saved - restart the instance so the platform connects (restart_required).",
      "创建后可回跳": "you can jump back after creation",
      "创建第一个机器人": "Create your first bot",
      "创建纯项目": "Create pure project",
      "创建项目（add-platform + reload 热应用）": "Create project (add-platform + hot reload)",
      "删": "Del",
      "删除会话": "Delete session",
      "删除失败": "Delete failed",
      "删除失败：": "Delete failed: ",
      "删除机器人": "Delete bot",
      "去对话 tab 实时看": "Watch it live in the Chat tab",
      "去配置": "Go to config",
      "去项目 tab 管理单个项目 →": "Manage individual projects in the Projects tab →",
      "发测试消息": "Send a test message",
      "向导五步：命名 → 选平台 → 凭据 → 生效 → 验证，全程不换 tab。": "Five wizard steps: name → platform → credentials → apply → verify, all in place.",
      "启动实例": "Start instance",
      "回复": "Reply",
      "基础": "Basics",
      "外部进程（手工 systemd unit / nohup），面板不管理其生命周期": "External process (manual systemd unit / nohup) — the panel does not manage its lifecycle",
      "安装实例": "Install instance",
      "实例已安装但未运行——启动后 IM 渠道才会连上。": "Instance installed but not running - start it so IM channels connect.",
      "实例操作": "Instance actions",
      "对话": "Chat",
      "工作台首页": "Home",
      "已保存 allow_from（": "Saved allow_from (",
      "已接管（面板托管 systemd 单元）。": "Adopted (panel-managed systemd unit).",
      "已生效。": "Applied.",
      "已连平台": "Platforms connected",
      "当前": "current",
      "必填字段未填：": "Missing required fields: ",
      "或直接输入路径": "or type a path directly",
      "手机扫码远程控制，或直接进对话。": "Scan with your phone for remote control, or jump into the chat.",
      "手机接入": "Phone access",
      "打开向导": "Open the wizard",
      "打开手机访问卡（service-tunnels）": "Open the phone access card (service-tunnels)",
      "扫码或在手机上打开链接，远程控制此工作台。": "Scan or open the link on your phone to control this workspace remotely.",
      "扫码或复制链接": "Scan or copy the link",
      "扫码接入更顺：到 机器人 tab 新建机器人": "Scanning is smoother: create a bot in the Bots tab",
      "扫码直建（确认页显示 OpenClaw 字样属预期）": "Scan to create (OpenClaw wording on the confirm page is expected)",
      "扫码连接": "Scan to connect",
      "批量生成工具：整份重写 config.toml，会覆盖手工/向导做的修改。日常加机器人用机器人 tab 的向导；这里只用于多实例批量装机。": "Batch tool: rewrites the WHOLE config.toml, overwriting manual/wizard edits. For daily bots use the Bots-tab wizard; this page is for multi-instance bulk provisioning.",
      "接管中…": "Adopting…",
      "接管会把当前外部进程停止，再由面板托管启动（短暂断线）。继续？": "Adopting stops the external process and restarts it under panel hosting (brief disconnect). Continue?",
      "接管到面板托管": "Adopt to panel hosting",
      "携带当前会话": "Carry the current session",
      "收起": "Collapse",
      "收起管理": "Collapse management",
      "新建机器人": "New bot",
      "新建项目": "New project",
      "新项目还没有活跃会话：先在 IM 里给这个机器人发一条消息，会话激活后回来再发测试。": "No active session yet: message the bot in IM first, then come back to send the test.",
      "无法扫码？打开授权页": "Cannot scan? Open the auth page",
      "暂无项目 — 点右上「新建项目」，或到 机器人 tab 扫码直建": "No projects yet - click “New project”, or scan-to-create in the Bots tab",
      "最新": "latest",
      "本地版本更新": "Local build update",
      "机器人": "Bots",
      "机器人名 = cc-connect 项目名（1:1）。work_dir 留空 = 当前工作区。": "Bot name = cc-connect project name (1:1). Leave work_dir empty for the current workspace.",
      "机器人向导": "Bot wizard",
      "机器人已建但还没有平台连上（绑定为 0）——去机器人 tab 完成扫码/绑定。": "Bot created but no platform connected (0 bindings) - scan/bind in the Bots tab.",
      "机器人管理": "Bot management",
      "机器人诊断": "Bot diagnostics",
      "此项目还没有 Bot": "No bot in this project yet",
      "测试消息已发出（mgmt send）——去 IM 确认收到。": "Test message sent (mgmt send) - confirm receipt in IM.",
      "添加 Bot": "Add bot",
      "热应用 reload": "Hot reload",
      "生效": "Apply",
      "用手机相机扫码，在移动端打开此工作台（登录后接管当前会话）。": "Scan with your phone camera to open this workspace on mobile (sign in to take over the session).",
      "白名单 allow_from": "allowlist allow_from",
      "白名单：不限": "allowlist: everyone",
      "确认删除该会话？": "Delete this session?",
      "移动端远程控制": "Mobile remote control",
      "移除 Bot": "Remove bot",
      "稍后手动生效": "Apply manually later",
      "空=不限，逗号分隔": "empty = everyone, comma-separated",
      "管理": "Manage",
      "系统": "System",
      "纯项目创建：项目写入 config 后需一次 reload 热应用。": "Pure project: after the config write one hot reload applies it.",
      "自动化": "Automate",
      "跟随 pi CLI 默认": "Follow the pi CLI default",
      "跟随 pi-web 默认": "Follow the pi-web default",
      "跳过（纯项目创建）": "Skip (pure project)",
      "运行时长": "Uptime",
      "进程托管": "Process hosting",
      "连接一个聊天机器人，适合长时移动接入。": "Connect a chat bot - good for long-running mobile access.",
      "连接平台": "Connect a platform",
      "选择工作目录…": "Pick a workspace directory…",
      "通道来源：所有渠道经 cc-connect 走官方平台 API；微信扫码页出现 OpenClaw 字样 = 与 OpenClaw 插件共用的 ilink 网关——属预期行为。": "All channels go through cc-connect official platform APIs; the OpenClaw wording on the WeChat scan page = the shared ilink gateway with the OpenClaw plugin — expected.",
      "配置机器人通道 →": "Configure a bot channel →",
      "重启实例（restart-cc）": "Restart the instance (restart-cc)",
      "需要项目名": "Project name is required",
      "面板托管（systemd transient unit，cgroup 树杀）": "Panel-managed (systemd transient unit, cgroup tree-kill)",
      "项目已创建——reload 即可热应用。": "Project created - reload applies it live.",
      "项目已创建（reload 热应用）": "Project created (hot reload)",
      "首个平台（可选——之后也可在机器人 tab 扫码/填 token 接入）": "First platform (optional — you can also scan/fill a token later in the Bots tab)",
      "验证": "Verify",
      "默认": "Default",
      "回到基础": "Back to basics",
      "最近会话": "Recent sessions",
      "添加新 Bot：关闭此面板，从项目列表上方的入口进入向导并选平台（本项目名自动带入）": "To add a bot: close this panel, open the wizard from above the project list and pick a platform (this project's name carries over)",
      "用机器人通道": "Use a bot channel",
      "纯项目": "Pure project",
      "聊天": "Chat",
      "配置生成": "Config generation",
      "项目设置": "Project settings",
      "验证步：向新项目发一条测试消息（mgmt send；新项目需先在 IM 里激活一次会话）。": "Verify: send a test message to the new project (mgmt send; a fresh project needs its first IM message to open a session).",
      "（实例未运行，无健康数据）": "(instance not running - no health data)",
      "上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect": "The form above is for FULL config.toml regeneration (bulk setup). For single-project edits use the Projects tab (create/detail) or the Bots tab (scan/token) - they go through cc-connect",
      "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 查询。": "Channel integrations (DingTalk/Feishu/WeChat...) are defined under [projects] platforms in the cc-connect config (app_id/secret/bot etc.). Health/allowlist go through the management API.",
      "自重启": "Auto-restart",
      "版本": "Version",
      "有新版本": "update available",
      "去安装": "Go install",
      "快捷操作": "Quick actions",
      "配置摘要": "Config summary",
      "cc-connect 安装 / 更新（justget 多源竞速 + gitee 镜像）": "cc-connect install / update (justget multi-source racing + gitee mirror)",
      "检测版本": "Check version",
      "当前安装": "Current install",
      "最新发布": "latest release",
      "下载方式": "Download method",
      "主源 GitHub：": "Primary source (GitHub): ",
      "镜像 Gitee（国内快，谁快用谁）：": "Gitee mirror (fast in China, whichever is faster): ",
      "已是最新": "Already latest",
      "诊断": "Diagnostics",
      "错误": "errors",
      "提示": "warnings",
      "缺少必填项：": "Missing required option: ",
      "占位值：": "Placeholder value: ",
      "端口超出范围：": "Port out of range: ",
      "该项目没有配置任何渠道": "This project has no platform configured",
      "项目名重复": "Duplicate project name",
      "钉钉鉴权失败": "DingTalk authentication failed",
      " 次": " time(s)",
      "最近": "last",
      "端口监听失败": "Listener failed to bind",
      "日志出现 panic": "Panic in the log: ",
      "日志出现不支持 agent 类型的提示": "Unsupported agent type reported: ",
      "日志错误": "Log errors: ",
      " 条": " line(s)",
      "版本自动取最新发布版（无需手动输入）；下载较大（约 50MB 二进制），耗时取决于网络；进度看服务端日志。": "Version auto-fills from the latest release (no manual input); the download is large (~50MB binary) and depends on your network; progress is in the server log.",
      "说明：安装后当前运行进程不受影响；下次重启（♻自重启/restart-cc）会用新版本。安装源是我们的 fork 构建（含上游尚未发布的本地定制），升级前请注意。": "Note: installing does not affect the running process; the new version applies on next restart (♻ auto-restart / restart-cc). Installs come from our fork build (it carries local patches not yet released upstream) — check before upgrading.",
      "实例": "Instances",
      "刷新": "Refresh",
      "添加配置（多 workspace × 多 IM，一键建）": "Add config (multiple workspaces × multiple IMs, one click)",
      "自动创建（id/dataDir/端口全自动）": "Auto-create (id/dataDir/port all automatic)",
      "取消": "Cancel",
      "创建后默认带一个 piweb（pi-web 会话）项目 + 钉钉 IM 壳，填路径和凭证即可用": "After creation it comes with a piweb (pi-web session) project + a DingTalk IM shell — fill paths and credentials to use",
      "全局（management / bridge / log）": "Global (management / bridge / log)",
      "添加项目": "Add project",
      "agent 类型": "Agent type",
      "piweb：IM 消息会进": "piweb: IM messages go into",
      "下的 pi-web 会话（带完整工具能力），会话可在 All Sessions 里打开查看/继续互动；图片附件落在该目录 .cc-connect/attachments/。": "pi-web session under that directory (full tool capabilities); the session can be opened/viewed/continued in All Sessions; image attachments land in that directory's .cc-connect/attachments/.",
      "原生直连（type=piweb，无连接器进程；需新版 cc-connect）": "Native direct connection (type=piweb, no connector process; requires a recent cc-connect)",
      "平台类型": "Platform type",
      "该类型未收录参数表——生成后到 config.toml 手填 options": "No parameter table for this type — fill options manually in config.toml after generating",
      "官网入口：": "Official site: ",
      "扫码授权（自动获取 AppID/Secret）": "Scan-to-authorize (AppID/Secret fetched automatically)",
      "打开授权页并扫码确认": "Open the auth page and scan to confirm",
      "等待授权中…完成后凭证自动填入": "Waiting for authorization… credentials fill in automatically when done",
      "授权成功，凭证已自动填入上方字段": "Authorized — credentials filled into the fields above automatically",
      "添加平台": "Add platform",
      "生成并启动（配置写入 + 拉起实例）": "Generate & Start (writes config + launches the instance)",
      "仅生成配置": "Generate config only",
      "查看日志": "View logs",
      "表单化配置：填好项目/平台/凭据 → 生成 config.toml（自动备份）→ 启动实例。每个实例独立 config/dataDir/socket/端口，互不影响。钉钉接入需在钉钉开放平台建应用（Stream 模式，AppKey/AppSecret/AgentId）。": "Form-based config: fill in projects/platforms/credentials → generate config.toml (auto backup) → start instances. Each instance has its own config/dataDir/socket/port, fully isolated. DingTalk requires creating an app on the DingTalk open platform (Stream mode: AppKey/AppSecret/AgentId).",
      "无项目 — 到 配置 添加 [[projects]]": "No projects — add [[projects]] in Config",
      "(无平台)": "(no platform)",
      "未配置平台 — 到 配置 在 [[projects.platforms]] 添加": "No platforms configured — add them in Config under [[projects.platforms]]",
      "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。出站发消息走 socket API，接入细节见原版管理台。": "Channel integrations (DingTalk/Feishu/WeChat…) are defined under [projects] platforms in cc-connect config (app_id/secret/bot etc.). Outbound messages go through the socket API; see the original admin console for integration details.",
      "发消息（socket API → IM）": "Send message (socket API → IM)",
      "发送": "Send",
      "无活跃会话（IM 里给机器人发消息激活）": "No active sessions (message the bot in IM to activate)",
      "活跃": "active",
      "⟳ 刷新": "⟳ Refresh",
      "暂无消息记录 — 经本面板/aiti-im-send 发出的消息都会记录": "No message records yet — messages sent via this panel / aiti-im-send are logged",
      "cc-connect 运行日志": "cc-connect run logs",
      "cc-connect 原生管理台（独立子域 iframe，共享登录态，含实时聊天）": "cc-connect native admin UI (standalone-subdomain iframe, shared login, live chat)",
      "↗ 新窗打开": "↗ Open in new window",
      "管理台地址未就绪（需 cc-connect 启用 [management]）": "Admin UI address not ready (requires cc-connect to enable [management])",
      "IM 渠道 & cc-connect": "IM Channels & cc-connect",
      " · 可更新": " · update available",
      " · 已是最新": " · already latest",
      " 下载器：justget（多源竞速分块下载） — ": " downloader: justget (multi-source racing chunked download) — ",
      " 安装位置：": " install location: ",
      " 平台 ": " platform ",
      " 项目（": " project (",
      " 项目：": " project: ",
      "(无日志)": "(no logs)",
      "(空消息)": "(empty message)",
      "begin 失败（实例未运行？）": "begin failed (instance not running?)",
      "bridge 端口": "bridge port",
      "cc-connect 未运行": "cc-connect not running",
      "cc-connect 管理台": "cc-connect admin UI",
      "cc-connect 运行中": "cc-connect running",
      "management token（Web UI 登录）": "management token (Web UI login)",
      "management 端口": "management port",
      "piweb（pi-web 会话）": "piweb (pi-web session)",
      "reload 已触发": "reload triggered",
      "session_key（点下方会话填充）": "session_key (fill from the sessions below)",
      "○ 未运行": "○ not running",
      "」是 piweb（pi-web 会话），需要填 work_dir": "\" is piweb (a pi-web session) — work_dir is required",
      "下载中…": "Downloading…",
      "会话": "Sessions",
      "停止": "Stop",
      "先填配置名（如 my-im）": "Fill in a config name first (e.g. my-im)",
      "关": "off",
      "分配失败：": "Allocation failed: ",
      "创建失败：": "Create failed: ",
      "删除": "Delete",
      "继续": "Continue",
      "确定": "OK",
      "原版": "Original admin",
      "发消息": "Send message",
      "发送失败：": "Send failed: ",
      "启动": "Start",
      "启动失败：": "Start failed: ",
      "失败": "failed",
      "失败：": "failed: ",
      "如 /home/.../atest": "e.g. /home/.../atest",
      "如 9810": "e.g. 9810",
      "如 9820": "e.g. 9820",
      "如 atest": "e.g. atest",
      "安装": "Install",
      "设置": "Settings",
      "View list": "View the list",
      "已保存——agent/白名单变更需重启实例生效": "Saved — agent/allow-list changes need an instance restart to apply",
      "白名单": "Allow list",
      "未配置平台": "No platforms configured",
      "平台": "Platforms",
      "工作目录": "Working directory",
      "Agent 类型": "Agent type",
      "回复脚注": "Reply footer",
      "回复语言": "Reply language",
      "工作区基目录": "Workspace base directory",
      "工作区模式": "Workspace mode",
      "平台访问控制（allow_from，空 = 不限）": "Platform access control (allow_from; empty = unrestricted)",
      "显示上下文指示器": "Show context indicator",
      "显示目录指示器": "Show working-directory indicator",
      "权限模式": "Permission mode",
      "概览": "Overview",
      "此项目未启用多工作区模式": "Multi-workspace mode is not enabled for this project",
      "注入发送者": "Inject sender",
      "禁用命令（逗号分隔）": "Disabled commands (comma separated)",
      "管理员身份": "Admin identities",
      "预览 TOML": "Preview TOML",
      "还原生成内容": "Reset to generated",
      "TOML 预览 — 可直接编辑，创建时以此为准": "TOML preview — edit freely; the create writes exactly this",
      "TOML 预览 — 已编辑，创建时以此为准（须含 [[projects]] 且项目名一致）": "TOML preview — edited; the create writes exactly this (must keep [[projects]] and the project name)",
      "Loading…": "Loading…",
      "Bot 会话": "Bot sessions",
      "模型名以 CLI 自身的命名为准": "Model names follow the CLI's own naming",
      "安装 / 更新": "Install / update",
      "安装失败：": "Install failed: ",
      "安装状态拉取失败：": "Install status fetch failed: ",
      "完成": "done",
      "实例已创建，填写下方表单生成配置": "Instance created — fill the form below to generate the config",
      "工作目录 work_dir": "working directory work_dir",
      "已启动": "started",
      "已是最新版本": "Already the latest version",
      "已热应用配置 → 项目：": "Config hot-applied → project: ",
      "开": "on",
      "总览": "Overview",
      "打开管理台": "Open admin UI",
      "执行安装 / 更新": "Run install / update",
      "授权失败：": "Authorization failed: ",
      "无": "none",
      "日志": "Logs",
      "未命名": "Unnamed",
      "未安装": "not installed",
      "未知": "unknown",
      "未运行": "not running",
      "活跃会话（": "active sessions (",
      "消息": "Messages",
      "消息内容…": "Message content…",
      "消息已发送并记录日志": "Message sent and logged",
      "消息日志": "Message log",
      "消息日志（": "message logs (",
      "消息记录": "Message log",
      "添加配置失败：": "Add config failed: ",
      "渠道": "Channels",
      "渠道（": "channels (",
      "源：": "source: ",
      "热应用 config.toml": "Hot-apply config.toml",
      "热应用 config.toml（POST /api/v1/reload）": "Hot-apply config.toml (POST /api/v1/reload)",
      "版本检测告警：": "Version check warning: ",
      "版本：": "Version: ",
      "状态拉取失败：": "Status fetch failed: ",
      "端口": "Port",
      "编辑配置": "Edit config",
      "自动生成/留空": "auto-generated / leave empty",
      "自动获取最新": "auto-fetch latest",
      "自动重启（保留 pid）": "Auto-restart (keep pid)",
      "自动重启（进程替换保留 pid）": "Auto-restart (process replacement keeps pid)",
      "运行中": "running",
      "配置": "Config",
      "配置「": "config \"",
      "配置名（如 my-im、atest）": "Config name (e.g. my-im, atest)",
      "配置已生成": "Config generated",
      "配置拉取失败：": "Config fetch failed: ",
      "配置生成失败：": "Config generation failed: ",
      "重启": "Restart",
      "需要实例 id + dataDir（cc-connect 数据目录）": "Needs instance id + dataDir (the cc-connect data directory)",
      "需要项目名 + 消息内容": "Needs project name + message content",
      "项目": "Projects",
      "项目「": "project \"",
      "项目名": "Project name",
      "项目名（如 autoai）": "Project name (e.g. autoai)",
      "（免 sudo；sudo 可用时同步 /usr/local/bin/cc-connect）": "(no sudo; synced to /usr/local/bin/cc-connect when sudo is available)",
      "（可手填凭证）": "(credentials can be filled manually)",
      "）到托管目录，sudo 可用时已同步系统 bin": ") to the managed dir; synced to system bin when sudo is available",
        "feat.behavior.proxy-bridge.desc": "Manages the cc-connect process lifecycle (start/stop/restart/health checks; no systemd)",
        "feat.behavior.embed-ui.desc": "Embeds cc-connect's native Web UI (standalone-subdomain iframe) in a 🖥️ admin Tab of the panel",
        "feat.tool.aiti-im-list.desc": "Lists IM channels/projects/active sessions (cc-connect): process status, project list, active sessions; grab channel state, project list and active sessions before sending",
        "feat.tool.aiti-im-send.desc": "Sends text/files to IM channels like DingTalk/Feishu/WeCom via the cc-connect socket API",
        "feat.agentTools.enabled.desc": "Injects aiti-im-* tools into sessions (off by default; enable temporarily via the AI helper 🤖 or the extension manager)",
        "it.aiti-channels-panel.label": "IM channels & cc-connect manager",
        "it.aiti-channels-remote.label": "Mobile remote control",
        "it.aiti-channels-bots.label": "Bot management",
        "ext.displayName": "IM Channels",
        "feat.behavior.proxy-bridge": "cc-connect hosting",
        "feat.behavior.embed-ui": "Embed admin UI",
        "feat.tool.aiti-im-list": "aiti-im-list · channel/project/session list",
        "feat.tool.aiti-im-send": "aiti-im-send · send channel message",
        "feat.agentTools.enabled": "AI tool (IM channels)",
        "feat.aiti-channels-panel": "IM channels & cc-connect manager",
        "channels.app.title": "aiti-channels: cc-connect hosting + IM channels + admin embed",
        "channels.title": "IM Channels & cc-connect",
        "channels.open": "IM Channels",
        "channels.close": "Close",
        "新建项目": "New project",
        "使用流程：新建项目 → 接平台（机器人 tab 扫码/Token）→ 聊天/会话交互": "Flow: new project → connect a platform (scan/token in Bots) → chat/sessions",
        "需要项目名": "project name required",
        "项目已创建（reload 热应用）": "Project created (hot-applied via reload)",
        "首个平台（可选——之后也可在机器人 tab 扫码/填 token 接入）": "First platform (optional — can also be added later via Bots scan/token)",
        "work_dir（工作目录，可后补）": "work_dir (can be filled later)",
        "创建项目（add-platform + reload 热应用）": "Create project (add-platform + reload hot-apply)",
        "扫码接入更顺：到 机器人 tab 新建机器人": "Scanning is smoother: create a bot in the Bots tab",
        "暂无项目 — 点右上「新建项目」，或到 机器人 tab 扫码直建": "No projects — click \"New project\" above, or scan-to-create in the Bots tab",
        "config 当前实际项目": "Projects currently in config.toml",
        "上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect 官方 API 增量写入并热应用，不覆盖整份配置。": "The form above is only for REGENERATING the whole config.toml (bulk bootstrap); for day-to-day single-project changes use the Projects tab (new/detail) or the Bots tab (scan/token) — they write incrementally through cc-connect's official API and hot-apply, never overwriting the whole file.",
        "去项目 tab 管理单个项目 →": "Manage a single project in the Projects tab →",
        "使用流程：① 安装/启动实例 → ② 项目 tab「新建项目」→ ③ 机器人 tab 扫码/Token 接平台 → ④ 聊天 tab 实时对话、会话 tab 管理。单个项目增改走 项目/机器人 tab；整份批量配置走 配置 tab。": "Flow: ① install/start the instance → ② \"New project\" in Projects → ③ connect a platform (scan/token) in Bots → ④ chat live in Chat, manage sessions in Sessions. Single-project changes live in Projects/Bots; whole-file bulk config lives in Config.",
        "ilink 网关长轮询（ilinkai.weixin.qq.com）· 非官方通道建议小号专用": "ilink gateway long-polling (ilinkai.weixin.qq.com) · unofficial channel, a burner account is recommended",
        "飞书开放平台官方 device flow · WS 长连接免公网": "Feishu Open Platform official device flow · WS long connection, no public IP",
        "Lark 开放平台（device flow 自动识别切换）· WS 长连接": "Lark Open Platform (device flow auto-detects the domain) · WS long connection",
        "@BotFather 建 bot · Bot API long-polling（国内需代理）": "create a bot via @BotFather · Bot API long-polling (proxy needed in CN)",
        "钉钉开放平台 · Stream 模式免公网": "DingTalk Open Platform · Stream mode, no public IP",
        "Developer Portal · Gateway WS": "Developer Portal · Gateway WS",
        "Socket Mode 免公网": "Socket Mode, no public IP",
        "自建 NapCat/Lagrange 正向 WS": "self-hosted NapCat/Lagrange forward WS",
        "QQ 开放平台": "QQ Open Platform",
        "管理后台建应用 · 回调模式需公网": "admin console app · callback mode needs a public endpoint",
        "Messaging API · 需公网 webhook": "Messaging API · public webhook required",
        "homeserver bot 账号 access_token": "homeserver bot account access_token",
        "developer.webex.com · WebSocket": "developer.webex.com · WebSocket",
        "WPS 开放平台": "WPS Open Platform",
        "内测通道": "closed-beta channel",
        "service account + pubsub": "service account + pubsub",
        "微博开放平台": "Weibo Open Platform",
        "扫码确认页将显示 OpenClaw 字样——本通道走 ilink 网关，与开源项目 OpenClaw 的微信插件（openclaw-weixin）同一网关，属预期行为，不是点错了。": "The scan confirm page will show OpenClaw wording — this channel uses the ilink gateway, the same one as the OpenClaw openclaw-weixin plugin; expected behavior, not a mis-click.",
        "语言（en/zh/zh-TW/ja/es/ko/ru）": "Language (en/zh/zh-TW/ja/es/ko/ru)",
        "日志级别": "Log level",
        "空闲超时（分钟）": "Idle timeout (min)",
        "显示思考消息": "Show thinking messages",
        "思考消息最大长度": "Thinking max length",
        "显示工具消息": "Show tool messages",
        "工具消息最大长度": "Tool messages max length",
        "流式预览": "Stream preview",
        "流式预览间隔（ms）": "Stream preview interval (ms)",
        "限流：最大消息数": "Rate limit: max messages",
        "限流：窗口（秒）": "Rate limit: window (s)",
        "附件发送": "Attachment sending",
        "钉钉": "DingTalk",
        "微信": "WeChat",
        "飞书 · 中国": "Feishu (CN)",
        "Lark · 全球": "Lark (Global)",
        "Telegram": "Telegram",
        "QQ（OneBot）": "QQ (OneBot)",
        "QQ 机器人": "QQ Bot",
        "企业微信": "WeCom",
        "WPS 协作": "WPS Docs",
        "WPS 协作空间": "WPS AgentSpace",
        "腾讯元宝": "Tencent Yuanbao",
        "微博": "Weibo",
        "更多渠道（token / 表单接入，同一「新建机器人」向导）": "More channels (token/form via the same new-bot wizard)",
        "最新": "latest:",
        "当前": "Installed:",
        "active": "active",
        "api_key 需自填": "api_key must be filled in",
        "Bridge 已连接": "Bridge connected",
        "Bridge 未连接": "Bridge not connected",
        "Bridge 适配器（/bridge/adapters）": "Bridge adapters (/bridge/adapters)",
        "cron 表达式（当前": "cron expression (current ",
        "cwd": "cwd",
        "pause": "pause",
        "paused": "paused",
        "prompt（定时投给 agent 的内容）": "prompt (sent to the agent on schedule)",
        "resume": "resume",
        "run": "run",
        "work_dir（bot ↔ 项目一一对应）": "work_dir (bot ↔ project 1:1)",
        "二维码生成中…": "Generating QR…",
        "从预设填充：": "Prefill from preset:",
        "使用 Bot Channel": "Use Bot Channel",
        "保存修改": "Save changes",
        "全局": "Global",
        "全局设置（/settings）": "Global settings (/settings)",
        "关联机器人": "Link bot",
        "关闭": "Close",
        "创建": "Create",
        "创建（重启后生效）": "Create (applies after restart)",
        "创建全局 Provider": "Create global provider",
        "删": "Del",
        "删除全局 Provider": "Delete global provider",
        "删除机器人": "Delete bot",
        "删除该定时任务？": "Delete this cron job?",
        "删除项目": "Delete project",
        "删除项目（含全部平台与会话映射）": "Delete the project (all platforms and session mappings)",
        "加载历史…": "Loading history…",
        "危险区": "Danger zone",
        "去配置": "Configure",
        "发消息到": "Send to",
        "名称（如 deepseek）": "Name (e.g. deepseek)",
        "启用": "Enabled",
        "复制链接": "Copy link",
        "多工作区绑定（/workspaces）": "Workspace bindings (/workspaces)",
        "定时任务": "Cron jobs",
        "对方输入中…": "typing…",
        "工作目录 work_dir（缺省当前工作区）": "work_dir (defaults to the current workspace)",
        "已从预设填充": "Prefilled from preset",
        "已创建": "Created",
        "已删除": "Deleted",
        "已删除（重启实例生效）": "Deleted (applies after instance restart)",
        "已就绪": "Ready",
        "已恢复": "Resumed",
        "已暂停": "Paused",
        "已激活": "Activated",
        "已移除": "Removed",
        "已绑定": "Bound",
        "已装": "installed",
        "已解绑": "Unbound",
        "已触发": "Triggered",
        "常规设置（PATCH /projects/{name}）": "General settings (PATCH /projects/{name})",
        "微信扫码登录 ilink 网关（确认页显示 OpenClaw 字样属预期）——重新扫码可换号。": "WeChat scan signs in via the ilink gateway (OpenClaw wording on the confirm page is expected) — rescan to switch accounts.",
        "心跳 Heartbeat": "Heartbeat",
        "心跳间隔（分钟）": "Heartbeat interval (min)",
        "手机扫码连接": "Scan to connect",
        "打开手机访问卡（service-tunnels）": "Open the phone access card (service-tunnels)",
        "扫码并创建": "Scan & create",
        "扫码并确认": "and confirm",
        "扫码或在手机上打开链接，即可远程控制当前工作区。": "Scan or open the link on your phone to control this workspace remotely.",
        "扫码或复制链接": "scan or copy the link",
        "扫码直建": "scan-to-create",
        "技能 Skills": "Skills",
        "技能市场预设（/skills/presets）": "Skill catalog presets (/skills/presets)",
        "把外部聊天工具接入 aiti 机器人（每个机器人 = 一个 cc-connect 项目）。": "Connect external chat tools to your aiti bots (each bot = one cc-connect project).",
        "授权成功，正在保存凭据并建项目…": "Authorized — saving credentials and creating the project…",
        "搜索预设…": "Search presets…",
        "收起": "Collapse",
        "新建": "New",
        "新建全局": "New global",
        "新建机器人": "New bot",
        "（无 bridge 适配器连接）": "(no bridge adapters connected)",
        "无会话——发一条消息即建（bridge:web-admin 模式）": "No sessions — sending a message creates one (bridge:web-admin mode)",
        "（无可选模型——先在 Providers 配置）": "(no models — configure Providers first)",
        "（无已装技能）": "(no installed skills)",
        "无法扫码？在手机上打开链接": "Cannot scan? Open the link on your phone",
        "（无项目级 Provider）": "(no project providers)",
        "暂无定时任务（cc-connect /cron）": "No cron jobs (cc-connect /cron)",
        "暂无机器人 — 点「新建机器人」开始": "No bots yet — click “New bot” to start",
        "暂无项目（先在机器人/配置创建）": "No projects yet (create one in Bots/Config first)",
        "未绑定": "Unbound",
        "（未设置，用实例缺省）": "(not set; instance default applies)",
        "未配置": "Not configured",
        "机器人": "Bots",
        "机器人名称（=cc-connect 项目名）": "Bot name (= cc-connect project name)",
        "机器人回复颗粒度": "Reply granularity",
        "机器人已创建（restart-cc 重启实例后连上平台）": "Bot created (restart-cc to connect the platform)",
        "必填字段未填：": "Required fields missing: ",
        "机器人管理": "Bot management",
        "标准回复": "Standard",
        "模型（/projects/{name}/models）": "Models (/projects/{name}/models)",
        "模型已切换": "Model switched",
        "模型提供方 Providers": "Model providers",
        "正在获取二维码…": "Fetching QR code…",
        "此平台暂只支持标准回复（card_mode=legacy）。": "This platform only supports standard replies (card_mode=legacy).",
        "流式卡片": "Streaming card",
        "渠道来源：各渠道经 cc-connect 官方通道接入；微信扫码页 OpenClaw 字样 = ilink 网关与 OpenClaw 插件同源，属预期行为。": "Channel sources: all channels connect via cc-connect through official platform APIs; the OpenClaw wording on the WeChat scan page = the ilink gateway shared with the OpenClaw plugin — expected behavior.",
        "激活": "Activate",
        "用": "Scan with",
        "用手机相机扫码，在手机上打开这个工作区（登录后接管当前会话）。": "Scan with your phone camera to open this workspace on mobile (sign in to take over the current session).",
        "确认删除机器人": "Confirm bot deletion",
        "确认删除项目": "Confirm project deletion",
        "远程": "Remote",
        "扫码或在手机上打开链接，远程控制此工作台。": "Scan or open the link on your phone to control this workspace remotely.",
        "配置机器人通道 →": "Configure a bot channel →",
        "用手机相机扫码，在移动端打开此工作台（登录后接管当前会话）。": "Scan with your phone camera to open this workspace on mobile (sign in to take over the current session).",
        "携带当前会话": "carrying current session",
        "工作台首页": "workspace home",
        "用机器人通道": "Use Bot Channel",
        "连接一个聊天机器人，适合长时移动接入。": "Connect a chat bot for longer-running mobile access.",
        "扫码连接": "Scan to connect",
        "对话": "Chat",
        "自动化": "Automate",
        "移动端远程控制": "Mobile remote control",
        "选择工作目录…": "Pick workspace directory…",
        "或直接输入路径": "or type a path directly",
        "跟随 pi CLI 默认": "Follow the pi CLI default",
        "Backend": "Backend",
        "Pi 内置（默认）": "Pi built-in (default)",
        "Model": "Model",
        "跟随 pi-web 默认": "Follow the pi-web default",
        "Thinking": "Thinking",
        "默认": "Default",
        "Search skills & presets…": "Search skills & presets…",
        "停止失败：": "Stop failed: ",
        "外部进程（手工 systemd unit / nohup），面板不管理其生命周期": "External process (manual systemd unit / nohup) — the panel does not manage its lifecycle",
        "实例操作": "Instance actions",
        "已接管（面板托管 systemd 单元）。": "Adopted (panel-managed systemd transient unit).",
        "接管中…": "Adopting…",
        "接管会把当前外部进程停止，再由面板托管启动（短暂断线）。继续？": "Adopting stops the current external process and restarts it under panel management (brief downtime). Continue?",
        "接管到面板托管": "Adopt into panel management",
        "进程托管": "Process hosting",
        "面板托管（systemd transient unit，cgroup 树杀）": "Panel-managed (systemd transient unit, cgroup tree-kill)",
        "Activate": "Activate",
        "Activated": "Activated",
        "Authorized — saving credentials and creating the project…": "Authorized — saving credentials and creating the project…",
        "Bind": "Bind",
        "Bot name (= cc-connect project name)": "Bot name (= cc-connect project name)",
        "Bots": "Bots",
        "Bound": "Bound",
        "Bridge adapters (/bridge/adapters)": "Bridge adapters (/bridge/adapters)",
        "Bridge connected": "Bridge connected",
        "Bridge not connected": "Bridge not connected",
        "Cannot scan? Open the link on your phone": "Cannot scan? Open the link on your phone",
        "Chat": "Chat",
        "Collapse": "Collapse",
        "Confirm bot deletion": "Confirm bot deletion",
        "Confirm project deletion": "Confirm project deletion",
        "Create": "Create",
        "Create (applies after restart)": "Create (applies after restart)",
        "Create global provider": "Create global provider",
        "Created": "Created",
        "Cron jobs": "Cron jobs",
        "Danger zone": "Danger zone",
        "Default model": "Default model",
        "Del": "Del",
        "Delete bot": "Delete bot",
        "Delete global provider": "Delete global provider",
        "Delete project": "Delete project",
        "Delete the project (all platforms and session mappings)": "Delete the project (all platforms and session mappings)",
        "Delete this cron job?": "Delete this cron job?",
        "Deleted": "Deleted",
        "Deleted (applies after instance restart)": "Deleted (applies after instance restart)",
        "Edit": "Edit",
        "Enabled": "Enabled",
        "Expr": "Expr",
        "Expression updated": "Expression updated",
        "Failed: ": "Failed: ",
        "Featured": "Featured",
        "Feishu/Lark official device flow — rescan to switch apps.": "Feishu/Lark official device flow — rescan to switch apps.",
        "Feishu/Lark supports streaming cards (Card JSON 2.0); tool calls show as collapsed summaries.": "Feishu/Lark supports streaming cards (Card JSON 2.0); tool calls show as collapsed summaries.",
        "Fetching QR code…": "Fetching QR code…",
        "General settings (PATCH /projects/{name})": "General settings (PATCH /projects/{name})",
        "Global": "Global",
        "Global settings (/settings)": "Global settings (/settings)",
        "Heartbeat": "Heartbeat",
        "Heartbeat interval (min)": "Heartbeat interval (min)",
        "Interval": "Interval",
        "Interval updated": "Interval updated",
        "Link bot": "Link bot",
        "Loading history…": "Loading history…",
        "Model providers": "Model providers",
        "Model switched": "Model switched",
        "Models (/projects/{name}/models)": "Models (/projects/{name}/models)",
        "Name (e.g. deepseek)": "Name (e.g. deepseek)",
        "New": "New",
        "New global": "New global",
        "No bots yet — click “New bot” to start": "No bots yet — click “New bot” to start",
        "No cron jobs (cc-connect /cron)": "No cron jobs (cc-connect /cron)",
        "No projects yet (create one in Bots/Config first)": "No projects yet (create one in Bots/Config first)",
        "No sessions — sending a message creates one (bridge:web-admin mode)": "No sessions — sending a message creates one (bridge:web-admin mode)",
        "Not configured": "Not configured",
        "Paused": "Paused",
        "Per-project": "Per-project",
        "Pick a session on the left, or just type below (defaults to the web-admin session)": "Pick a session on the left, or just type below (defaults to the web-admin session)",
        "Prefill from preset:": "Prefill from preset:",
        "Prefilled from preset": "Prefilled from preset",
        "Project access scope": "Project access scope",
        "Project detail": "Project detail",
        "Project name": "Project name",
        "Refresh": "Refresh",
        "Remove project provider": "Remove project provider",
        "Remove this bot (DELETE project; applies after instance restart).": "Remove this bot (DELETE project; applies after instance restart).",
        "Removed": "Removed",
        "Reply granularity": "Reply granularity",
        "Rescan": "Rescan",
        "Resumed": "Resumed",
        "Save changes": "Save changes",
        "Scan & create": "Scan & create",
        "Scan with": "Scan with",
        "Search presets…": "Search presets…",
        "Send": "Send",
        "Send to": "Send to",
        "Sessions": "Sessions",
        "Settings saved": "Settings saved",
        "Skill catalog presets (/skills/presets)": "Skill catalog presets (/skills/presets)",
        "Skills": "Skills",
        "Standard": "Standard",
        "Streaming card": "Streaming card",
        "This platform only supports standard replies (card_mode=legacy).": "This platform only supports standard replies (card_mode=legacy).",
        "Triggered": "Triggered",
        "Unbind": "Unbind",
        "Unbound": "Unbound",
        "Waiting for scan confirmation…": "Waiting for scan confirmation…",
        "WeChat scan signs in via the ilink gateway (OpenClaw wording on the confirm page is expected) — rescan to switch accounts.": "WeChat scan signs in via the ilink gateway (OpenClaw wording on the confirm page is expected) — rescan to switch accounts.",
        "Web-admin session (bridge:web-admin)": "Web-admin session (bridge:web-admin)",
        "Workspace bindings (/workspaces)": "Workspace bindings (/workspaces)",
        "and confirm": "and confirm",
        "api_key must be filled in": "api_key must be filled in",
        "connected": "connected",
        "cron expression (current ": "cron expression (current ",
        "degraded": "degraded",
        "installed": "installed",
        "name required": "name required",
        "not running": "not running",
        "preset catalog": "preset catalog",
        "presets": "presets",
        "project + cron + prompt required": "project + cron + prompt required",
        "prompt (sent to the agent on schedule)": "prompt (sent to the agent on schedule)",
        "running": "running",
        "typing…": "typing…",
        "unknown": "unknown",
        "work_dir (bot ↔ project 1:1)": "work_dir (bot ↔ project 1:1)",
        "work_dir (defaults to the current workspace)": "work_dir (defaults to the current workspace)",
        "下一步": "Next step",
        "安装实例": "Install the instance",
        "cc-connect 尚未安装——装好后才能托管 IM 渠道。": "cc-connect is not installed yet — install it to host IM channels.",
        "去安装": "Go install",
        "启动实例": "Start the instance",
        "实例已安装但未运行——启动后 IM 渠道才会连上。": "Installed but not running — start it so the IM platforms connect.",
        "启动": "Start",
        "创建第一个机器人": "Create the first bot",
        "向导五步：命名 → 选平台 → 凭据 → 生效 → 验证，全程不换 tab。": "Wizard in five steps: name → platform → credentials → apply → verify, without leaving the tab.",
        "打开向导": "Open the wizard",
        "连接平台": "Connect a platform",
        "机器人已建但还没有平台连上（绑定为 0）——去机器人 tab 完成扫码/绑定。": "Bots exist but none is bound to a platform yet — finish the scan/binding in the Bots tab.",
        "机器人诊断": "Bot diagnostics",
        "全就绪": "All set",
        "手机扫码远程控制，或直接进对话。": "Scan with your phone for remote control, or jump into the chat.",
        "手机接入": "Phone access",
        "机器人向导": "Bot wizard",
        "基础": "Basics",
        "平台": "Platform",
        "凭据": "Credentials",
        "生效": "Apply",
        "验证": "Verify",
        "机器人名 = cc-connect 项目名（1:1）。work_dir 留空 = 当前工作区。": "Bot name = the cc-connect project name (1:1). Leave work_dir empty for the current workspace.",
        "下一步（纯项目，跳过平台）": "Next (pure project, skip platform)",
        "下一步：选平台": "Next: pick a platform",
        "扫码直建（确认页显示 OpenClaw 字样属预期）": "Scan-to-create (the OpenClaw wording on the confirm page is expected)",
        "Token 表单平台": "Token-form platforms",
        "跳过（纯项目创建）": "Skip (pure project)",
        "上一步": "Back",
        "创建后可回跳": "Available after the bot is created",
        "创建纯项目": "Create pure project",
        "纯项目创建：项目写入 config 后需一次 reload 热应用。": "Pure project: after it lands in the config one reload hot-applies it.",
        "已生效。": "Applied.",
        "凭据已保存——需要重启实例让平台连上（restart_required）。": "Credentials saved — restart the instance so the platform connects (restart_required).",
        "项目已创建——reload 即可热应用。": "Project created — a reload hot-applies it.",
        "热应用 reload": "Hot-apply (reload)",
        "重启实例（restart-cc）": "Restart the instance (restart-cc)",
        "稍后手动生效": "Apply manually later",
        "下一步：验证": "Next: verify",
        "回到基础": "Back to basics",
        "验证步：向新项目发一条测试消息（mgmt send；新项目需先在 IM 里激活一次会话）。": "Verify: send a test message to the new project (mgmt send; a fresh project needs its first IM message to open a session).",
        "Sending…": "Sending…",
        "发测试消息": "Send a test message",
        "去对话 tab 实时看": "Watch it live in the Chat tab",
        "完成": "Done",
        "测试消息已发出（mgmt send）——去 IM 确认收到。": "Test message sent (mgmt send) — confirm receipt on the IM side.",
        "新项目还没有活跃会话：先在 IM 里给这个机器人发一条消息，会话激活后回来再发测试。": "The new project has no live session yet: message the bot once on the IM side, then come back and send the test.",
        "配置生成": "Config generation",
        "批量生成工具：整份重写 config.toml，会覆盖手工/向导做的修改。日常加机器人用机器人 tab 的向导；这里只用于多实例批量装机。": "Batch generation tool: it rewrites the WHOLE config.toml and overwrites manual/wizard changes. Add bots via the wizard in the Bots tab day-to-day; this is for multi-instance bulk provisioning.",
        "项目设置": "Project settings",
        "纯项目": "Pure project",
        "刷新": "Refresh",
        "你好，这是一条链路测试消息。": "Hello, this is a link test message.",
        "移除这个机器人（DELETE project，重启实例生效）。": "Remove this bot (DELETE project; applies after instance restart).",
        "移除项目 Provider": "Remove project provider",
        "等待手机确认…（device flow 轮询，间隔由服务端下发）": "Waiting for phone confirmation… (device-flow polling, interval from the server)",
        "等待扫码确认…": "Waiting for scan confirmation…",
        "精选": "Featured",
        "绑定": "Bind",
        "编辑": "Edit",
        "网页管理会话（bridge:web-admin）": "Web-admin session (bridge:web-admin)",
        "聊天": "Chat",
        "表达式": "Expr",
        "表达式已更新": "Expression updated",
        "解绑": "Unbind",
        "设置已保存": "Settings saved",
        "连接聊天 Bot，适合更长时间的移动端访问。": "Connect a chat bot for longer-running mobile access.",
        "选择左侧会话，或直接在下方发消息（默认网页管理会话）": "Pick a session on the left, or just type below (defaults to the web-admin session)",
        "重新扫码": "Rescan",
        "间隔": "Interval",
        "间隔已更新": "Interval updated",
        "需要名称": "name required",
        "需要 项目 + cron + prompt": "project + cron + prompt required",
        "项目级": "Per-project",
        "项目访问范围": "Project access scope",
        "项目详情": "Project detail",
        "预设": "presets",
        "预设目录": "preset catalog",
        "飞书/Lark 官方 device flow——重新扫码可换应用。": "Feishu/Lark official device flow — rescan to switch apps.",
        "飞书/Lark 支持基于 Card JSON 2.0 的流式卡片，工具调用只显示折叠摘要。": "Feishu/Lark supports streaming cards (Card JSON 2.0); tool calls show as collapsed summaries.",
        "默认模型": "Default model",
        "Providers": "Providers",
        "下载器：justget（多源竞速分块下载） —": "downloader: justget (multi-source racing chunked download) — ",
        "会话已删除": "Session deleted",
        "保存失败": "Save failed",
        "保存失败：": "Save failed: ",
        "删除会话": "Delete session",
        "删除失败": "Delete failed",
        "删除失败：": "Delete failed: ",
        "· 可更新": " · update available",
        "安装位置：": " install location: ",
        "定时": "Cron",
        "（实例未运行，无健康数据）": "(instance down; no health data)",
        "已保存 allow_from（": "Saved allow_from (",
        "· 已是最新": " · already latest",
        "已连平台": "Connected platforms",
        "收起管理": "Hide manage",
        "无法扫码？打开授权页": "Cannot scan? Open the authorize page",
        "最近会话": "Recent sessions",
        "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 实时读取，出站发消息走 socket API，接入细节见原版管理台。": "Channels (DingTalk/Feishu/WeChat…) are defined under [projects].platforms in the cc-connect config (app_id/secret/bot etc.). Health/allowlist are read live via the management API; outbound goes through the socket API; see the original admin UI 🖥️ for integration details.",
        "白名单": "Allowlist",
        "白名单 allow_from": "allow_from",
        "空=不限，逗号分隔": "empty = unrestricted; comma separated",
        "管理": "Manage",
        "系统": "System",
        "运行时长": "Uptime",
        "项目（": "Projects (",
        "项目：": "Projects: ",
      },
      "zh-CN": {
      "自重启": "自重启",
      "版本": "版本",
      "有新版本": "有新版本",
      "去安装": "去安装",
      "快捷操作": "快捷操作",
      "配置摘要": "配置摘要",
      "cc-connect 安装 / 更新（justget 多源竞速 + gitee 镜像）": "cc-connect 安装 / 更新（justget 多源竞速 + gitee 镜像）",
      "检测版本": "检测版本",
      "当前安装": "当前安装",
      "最新发布": "最新发布",
      "下载方式": "下载方式",
      "主源 GitHub：": "主源 GitHub：",
      "镜像 Gitee（国内快，谁快用谁）：": "镜像 Gitee（国内快，谁快用谁）：",
      "已是最新": "已是最新",
      "诊断": "诊断",
      "错误": "错误",
      "提示": "提示",
      "缺少必填项：": "缺少必填项：",
      "占位值：": "占位值：",
      "端口超出范围：": "端口超出范围：",
      "该项目没有配置任何渠道": "该项目没有配置任何渠道",
      "项目名重复": "项目名重复",
      "钉钉鉴权失败": "钉钉鉴权失败",
      " 次": " 次",
      "最近": "最近",
      "端口监听失败": "端口监听失败",
      "日志出现 panic": "日志出现 panic",
      "日志出现不支持 agent 类型的提示": "日志出现不支持 agent 类型的提示",
      "日志错误": "日志错误",
      " 条": " 条",
      "版本自动取最新发布版（无需手动输入）；下载较大（约 50MB 二进制），耗时取决于网络；进度看服务端日志。": "版本自动取最新发布版（无需手动输入）；下载较大（约 50MB 二进制），耗时取决于网络；进度看服务端日志。",
      "说明：安装后当前运行进程不受影响；下次重启（♻自重启/restart-cc）会用新版本。安装源是我们的 fork 构建（含上游尚未发布的本地定制），升级前请注意。": "说明：安装后当前运行进程不受影响；下次重启（♻自重启/restart-cc）会用新版本。安装源是我们的 fork 构建（含上游尚未发布的本地定制），升级前请注意。",
      "实例": "实例",
      "刷新": "刷新",
      "添加配置（多 workspace × 多 IM，一键建）": "添加配置（多 workspace × 多 IM，一键建）",
      "自动创建（id/dataDir/端口全自动）": "自动创建（id/dataDir/端口全自动）",
      "取消": "取消",
      "创建后默认带一个 piweb（pi-web 会话）项目 + 钉钉 IM 壳，填路径和凭证即可用": "创建后默认带一个 piweb（pi-web 会话）项目 + 钉钉 IM 壳，填路径和凭证即可用",
      "全局（management / bridge / log）": "全局（management / bridge / log）",
      "添加项目": "添加项目",
      "agent 类型": "agent 类型",
      "piweb：IM 消息会进": "piweb：IM 消息会进",
      "下的 pi-web 会话（带完整工具能力），会话可在 All Sessions 里打开查看/继续互动；图片附件落在该目录 .cc-connect/attachments/。": "下的 pi-web 会话（带完整工具能力），会话可在 All Sessions 里打开查看/继续互动；图片附件落在该目录 .cc-connect/attachments/。",
      "原生直连（type=piweb，无连接器进程；需新版 cc-connect）": "原生直连（type=piweb，无连接器进程；需新版 cc-connect）",
      "平台类型": "平台类型",
      "该类型未收录参数表——生成后到 config.toml 手填 options": "该类型未收录参数表——生成后到 config.toml 手填 options",
      "官网入口：": "官网入口：",
      "扫码授权（自动获取 AppID/Secret）": "扫码授权（自动获取 AppID/Secret）",
      "打开授权页并扫码确认": "打开授权页并扫码确认",
      "等待授权中…完成后凭证自动填入": "等待授权中…完成后凭证自动填入",
      "授权成功，凭证已自动填入上方字段": "授权成功，凭证已自动填入上方字段",
      "添加平台": "添加平台",
      "生成并启动（配置写入 + 拉起实例）": "生成并启动（配置写入 + 拉起实例）",
      "仅生成配置": "仅生成配置",
      "查看日志": "查看日志",
      "表单化配置：填好项目/平台/凭据 → 生成 config.toml（自动备份）→ 启动实例。每个实例独立 config/dataDir/socket/端口，互不影响。钉钉接入需在钉钉开放平台建应用（Stream 模式，AppKey/AppSecret/AgentId）。": "表单化配置：填好项目/平台/凭据 → 生成 config.toml（自动备份）→ 启动实例。每个实例独立 config/dataDir/socket/端口，互不影响。钉钉接入需在钉钉开放平台建应用（Stream 模式，AppKey/AppSecret/AgentId）。",
      "无项目 — 到 配置 添加 [[projects]]": "无项目 — 到 配置 添加 [[projects]]",
      "(无平台)": "(无平台)",
      "未配置平台 — 到 配置 在 [[projects.platforms]] 添加": "未配置平台 — 到 配置 在 [[projects.platforms]] 添加",
      "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。出站发消息走 socket API，接入细节见原版管理台。": "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。出站发消息走 socket API，接入细节见原版管理台。",
      "发消息（socket API → IM）": "发消息（socket API → IM）",
      "发送": "发送",
      "无活跃会话（IM 里给机器人发消息激活）": "无活跃会话（IM 里给机器人发消息激活）",
      "活跃": "活跃",
      "⟳ 刷新": "⟳ 刷新",
      "暂无消息记录 — 经本面板/aiti-im-send 发出的消息都会记录": "暂无消息记录 — 经本面板/aiti-im-send 发出的消息都会记录",
      "对话": "对话",
      "自动化": "自动化",
      "cc-connect 运行日志": "cc-connect 运行日志",
      "跟随 pi CLI 默认": "跟随 pi CLI 默认",
      "Backend": "后端",
      "Pi 内置（默认）": "Pi 内置（默认）",
      "Model": "模型",
      "跟随 pi-web 默认": "跟随 pi-web 默认",
      "Thinking": "思考级别",
      "默认": "默认",
      "选择工作目录…": "选择工作目录…",
      "或直接输入路径": "或直接输入路径",
      "Search skills & presets…": "搜索技能与预设…",
      "停止失败：": "停止失败：",
      "外部进程（手工 systemd unit / nohup），面板不管理其生命周期": "外部进程（手工 systemd unit / nohup），面板不管理其生命周期",
      "实例操作": "实例操作",
      "已接管（面板托管 systemd 单元）。": "已接管（面板托管 systemd 单元）。",
      "接管中…": "接管中…",
      "接管会把当前外部进程停止，再由面板托管启动（短暂断线）。继续？": "接管会把当前外部进程停止，再由面板托管启动（短暂断线）。继续？",
      "接管到面板托管": "接管到面板托管",
      "进程托管": "进程托管",
      "面板托管（systemd transient unit，cgroup 树杀）": "面板托管（systemd transient unit，cgroup 树杀）",
      "(no bridge adapters connected)": "（无已连接桥适配器）",
      "(no installed skills)": "（无已装技能）",
      "(no models — configure Providers first)": "（无模型——先配置 Providers）",
      "(no project providers)": "（无项目级 Provider）",
      "(not set; instance default applies)": "（未设置；沿用实例默认）",
      "Activate": "激活",
      "Activated": "已激活",
      "Authorized — saving credentials and creating the project…": "已授权——保存凭据并创建项目…",
      "Bind": "绑定",
      "Bot name (= cc-connect project name)": "机器人名（= cc-connect 项目名）",
      "Bot 会话": "Bot 会话",
      "Bots": "机器人",
      "Projects": "项目",
      "Bound": "已绑定",
      "Bridge adapters (/bridge/adapters)": "桥适配器（/bridge/adapters）",
      "Bridge connected": "桥已连接",
      "Bridge not connected": "桥未连接",
      "Cannot scan? Open the link on your phone": "无法扫码？在手机上打开授权链接",
      "Chat": "对话",
      "Collapse": "收起",
      "Confirm bot deletion": "确认删除机器人",
      "Confirm project deletion": "确认删除项目",
      "Create": "创建",
      "Create (applies after restart)": "创建（重启后生效）",
      "Create global provider": "新建全局 Provider",
      "Created": "已创建",
      "Cron jobs": "定时任务",
      "Danger zone": "危险操作",
      "Default model": "默认模型",
      "Del": "删",
      "Delete bot": "删除机器人",
      "Delete global provider": "删除全局 Provider",
      "Delete project": "删除项目",
      "Delete the project (all platforms and session mappings)": "删除该项目（含全部平台与会话映射）",
      "Delete this cron job?": "删除这条定时任务？",
      "Deleted": "已删除",
      "Deleted (applies after instance restart)": "已删除（实例重启后生效）",
      "Edit": "编辑",
      "Enabled": "已启用",
      "Expr": "表达式",
      "Expression updated": "表达式已更新",
      "Failed: ": "失败：",
      "Featured": "精选",
      "Feishu/Lark official device flow — rescan to switch apps.": "飞书/Lark 官方 device flow——重新扫码可换应用。",
      "Feishu/Lark supports streaming cards (Card JSON 2.0); tool calls show as collapsed summaries.": "飞书/Lark 支持流式卡片（Card JSON 2.0）；工具调用折叠为摘要。",
      "Fetching QR code…": "获取二维码…",
      "General settings (PATCH /projects/{name})": "常规设置（PATCH /projects/{name}）",
      "Global": "全局",
      "Global settings (/settings)": "全局设置（/settings）",
      "Heartbeat": "心跳",
      "Heartbeat interval (min)": "心跳间隔（分钟）",
      "Interval": "间隔",
      "Interval updated": "间隔已更新",
      "Link bot": "关联机器人",
      "Loading history…": "加载历史…",
      "Model providers": "模型 Provider",
      "Model switched": "模型已切换",
      "Models (/projects/{name}/models)": "模型（/projects/{name}/models）",
      "Name (e.g. deepseek)": "名称（如 deepseek）",
      "New": "新建",
      "New global": "新建全局",
      "No bots yet — click “New bot” to start": "还没有机器人——点「新建机器人」开始",
      "No cron jobs (cc-connect /cron)": "暂无定时任务（cc-connect /cron）",
      "No projects yet (create one in Bots/Config first)": "还没有项目——先在机器人/配置里创建",
      "No sessions — sending a message creates one (bridge:web-admin mode)": "暂无会话——发一条消息即创建（bridge:web-admin 模式）",
      "Not configured": "未配置",
      "Paused": "已暂停",
      "Per-project": "按项目",
      "Pick a session on the left, or just type below (defaults to the web-admin session)": "在左侧选会话，或直接在下方输入（默认 web-admin 会话）",
      "Prefill from preset:": "从预设填充：",
      "Prefilled from preset": "已从预设填充",
      "Project access scope": "项目访问范围",
      "Project detail": "项目详情",
      "Project name": "项目名",
      "Refresh": "刷新",
      "Remove project provider": "移除项目 Provider",
      "Remove this bot (DELETE project; applies after instance restart).": "删除该机器人（DELETE 项目；实例重启后生效）。",
      "Removed": "已移除",
      "Reply granularity": "回复颗粒度",
      "Rescan": "重新扫码",
      "Resumed": "已恢复",
      "Save changes": "保存修改",
      "Scan & create": "扫码创建",
      "Scan with": "使用",
      "Search presets…": "搜索预设…",
      "Send": "发送",
      "Send to": "发送到",
      "Sessions": "会话",
      "Settings saved": "设置已保存",
      "Skill catalog presets (/skills/presets)": "技能目录预设（/skills/presets）",
      "Skills": "技能",
      "Standard": "标准",
      "Streaming card": "流式卡片",
      "This platform only supports standard replies (card_mode=legacy).": "该平台仅支持标准回复（card_mode=legacy）。",
      "Triggered": "已触发",
      "Unbind": "解绑",
      "Unbound": "未绑定",
      "Waiting for scan confirmation…": "等待扫码确认…",
      "WeChat scan signs in via the ilink gateway (OpenClaw wording on the confirm page is expected) — rescan to switch accounts.": "微信扫码经 ilink 网关登录（确认页显示 OpenClaw 字样属预期）——重新扫码可换号。",
      "Web-admin session (bridge:web-admin)": "Web 管理会话（bridge:web-admin）",
      "Workspace bindings (/workspaces)": "工作区绑定（/workspaces）",
      "active": "活跃",
      "and confirm": "并确认",
      "api_key must be filled in": "api_key 必填",
      "channels.title": "IM 渠道与 cc-connect",
      "config 当前实际项目": "config 当前实际项目",
      "connected": "已连接",
      "cron expression (current ": "cron 表达式（当前 ",
      "degraded": "降级",
      "installed": "已装",
      "name required": "需要名称",
      "not running": "未运行",
      "pause": "暂停",
      "paused": "已暂停",
      "preset catalog": "预设目录",
      "presets": "预设",
      "project + cron + prompt required": "项目 + cron + prompt 必填",
      "prompt (sent to the agent on schedule)": "prompt（按计划发给 agent）",
      "resume": "恢复",
      "run": "运行",
      "running": "运行中",
      "typing…": "输入中…",
      "unknown": "未知",
      "work_dir (bot ↔ project 1:1)": "work_dir（机器人 ↔ 项目 1:1）",
      "work_dir (defaults to the current workspace)": "work_dir（留空 = 当前工作区）",
      "work_dir（工作目录，可后补）": "work_dir（工作目录，可后补）",
      "上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect 官方 API 增量写入并热应用，不覆盖整份配置。": "上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect 官方 API 增量写入并热应用，不覆盖整份配置。",
      "二维码生成中…": "二维码生成中…",
      "会话已删除": "会话已删除",
      "使用流程：新建项目 → 接平台（机器人 tab 扫码/Token）→ 聊天/会话交互": "使用流程：新建项目 → 接平台（机器人 tab 扫码/Token）→ 聊天/会话交互",
      "保存失败": "保存失败",
      "保存失败：": "保存失败：",
      "创建项目（add-platform + reload 热应用）": "创建项目（add-platform + reload 热应用）",
      "删": "删",
      "删除会话": "删除会话",
      "删除失败": "删除失败",
      "删除失败：": "删除失败：",
      "去配置": "去配置",
      "去项目 tab 管理单个项目 →": "去项目 tab 管理单个项目 →",
      "复制链接": "复制链接",
      "已保存 allow_from（": "已保存 allow_from（",
      "已连平台": "已连平台",
      "当前": "当前",
      "扫码或复制链接": "扫码或复制链接",
      "扫码接入更顺：到 机器人 tab 新建机器人": "扫码接入更顺：到 机器人 tab 新建机器人",
      "收起": "收起",
      "收起管理": "收起管理",
      "新建机器人": "新建机器人",
      "新建项目": "新建项目",
      "无法扫码？打开授权页": "无法扫码？打开授权页",
      "暂无项目 — 点右上「新建项目」，或到 机器人 tab 扫码直建": "暂无项目 — 点右上「新建项目」，或到 机器人 tab 扫码直建",
      "最新": "最新",
      "最近会话": "最近会话",
      "机器人": "机器人",
      "机器人管理": "机器人管理",
      "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 实时读取，出站发消息走 socket API，接入细节见原版管理台。": "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 实时读取，出站发消息走 socket API，接入细节见原版管理台。",
      "白名单": "白名单",
      "白名单 allow_from": "白名单 allow_from",
      "移动端远程控制": "移动端远程控制",
      "空=不限，逗号分隔": "空=不限，逗号分隔",
      "管理": "管理",
      "系统": "系统",
      "聊天": "聊天",
      "设置": "设置",
      "运行时长": "运行时长",
      "通道来源：所有渠道经 cc-connect 走官方平台 API；微信扫码页出现 OpenClaw 字样 = 与 OpenClaw 插件共用的 ilink 网关——属预期行为。": "通道来源：所有渠道经 cc-connect 走官方平台 API；微信扫码页出现 OpenClaw 字样 = 与 OpenClaw 插件共用的 ilink 网关——属预期行为。",
      "需要项目名": "需要项目名",
      "项目已创建（reload 热应用）": "项目已创建（reload 热应用）",
      "首个平台（可选——之后也可在机器人 tab 扫码/填 token 接入）": "首个平台（可选——之后也可在机器人 tab 扫码/填 token 接入）",
      "（实例未运行，无健康数据）": "（实例未运行，无健康数据）",
      "下一步": "下一步",
      "安装实例": "安装实例",
      "cc-connect 尚未安装——装好后才能托管 IM 渠道。": "cc-connect 尚未安装——装好后才能托管 IM 渠道。",
      "启动实例": "启动实例",
      "实例已安装但未运行——启动后 IM 渠道才会连上。": "实例已安装但未运行——启动后 IM 渠道才会连上。",
      "启动": "启动",
      "创建第一个机器人": "创建第一个机器人",
      "向导五步：命名 → 选平台 → 凭据 → 生效 → 验证，全程不换 tab。": "向导五步：命名 → 选平台 → 凭据 → 生效 → 验证，全程不换 tab。",
      "打开向导": "打开向导",
      "连接平台": "连接平台",
      "机器人已建但还没有平台连上（绑定为 0）——去机器人 tab 完成扫码/绑定。": "机器人已建但还没有平台连上（绑定为 0）——去机器人 tab 完成扫码/绑定。",
      "机器人诊断": "机器人诊断",
      "全就绪": "全就绪",
      "手机扫码远程控制，或直接进对话。": "手机扫码远程控制，或直接进对话。",
      "手机接入": "手机接入",
      "机器人向导": "机器人向导",
      "基础": "基础",
      "平台": "平台",
      "凭据": "凭据",
      "生效": "生效",
      "验证": "验证",
      "机器人名 = cc-connect 项目名（1:1）。work_dir 留空 = 当前工作区。": "机器人名 = cc-connect 项目名（1:1）。work_dir 留空 = 当前工作区。",
      "下一步（纯项目，跳过平台）": "下一步（纯项目，跳过平台）",
      "下一步：选平台": "下一步：选平台",
      "扫码直建（确认页显示 OpenClaw 字样属预期）": "扫码直建（确认页显示 OpenClaw 字样属预期）",
      "Token 表单平台": "Token 表单平台",
      "跳过（纯项目创建）": "跳过（纯项目创建）",
      "上一步": "上一步",
      "纯项目创建：项目写入 config 后需一次 reload 热应用。": "纯项目创建：项目写入 config 后需一次 reload 热应用。",
      "已生效。": "已生效。",
      "凭据已保存——需要重启实例让平台连上（restart_required）。": "凭据已保存——需要重启实例让平台连上（restart_required）。",
      "项目已创建——reload 即可热应用。": "项目已创建——reload 即可热应用。",
      "热应用 reload": "热应用 reload",
      "重启实例（restart-cc）": "重启实例（restart-cc）",
      "稍后手动生效": "稍后手动生效",
      "下一步：验证": "下一步：验证",
      "回到基础": "回到基础",
      "验证步：向新项目发一条测试消息（mgmt send；新项目需先在 IM 里激活一次会话）。": "验证步：向新项目发一条测试消息（mgmt send；新项目需先在 IM 里激活一次会话）。",
      "Sending…": "Sending…",
      "发测试消息": "发测试消息",
      "去对话 tab 实时看": "去对话 tab 实时看",
      "完成": "完成",
      "测试消息已发出（mgmt send）——去 IM 确认收到。": "测试消息已发出（mgmt send）——去 IM 确认收到。",
      "新项目还没有活跃会话：先在 IM 里给这个机器人发一条消息，会话激活后回来再发测试。": "新项目还没有活跃会话：先在 IM 里给这个机器人发一条消息，会话激活后回来再发测试。",
      "配置生成": "配置生成",
      "批量生成工具：整份重写 config.toml，会覆盖手工/向导做的修改。日常加机器人用机器人 tab 的向导；这里只用于多实例批量装机。": "批量生成工具：整份重写 config.toml，会覆盖手工/向导做的修改。日常加机器人用机器人 tab 的向导；这里只用于多实例批量装机。",
      "项目设置": "项目设置",
      "纯项目": "纯项目",
      "你好，这是一条链路测试消息。": "你好，这是一条链路测试消息。",
      "远程": "远程",
      "扫码或在手机上打开链接，远程控制此工作台。": "扫码或在手机上打开链接，远程控制此工作台。",
      "配置机器人通道 →": "配置机器人通道 →",
      "用手机相机扫码，在移动端打开此工作台（登录后接管当前会话）。": "用手机相机扫码，在移动端打开此工作台（登录后接管当前会话）。",
      "携带当前会话": "携带当前会话",
      "工作台首页": "工作台首页",
      "打开手机访问卡（service-tunnels）": "打开手机访问卡（service-tunnels）",
      "用机器人通道": "用机器人通道",
      "连接一个聊天机器人，适合长时移动接入。": "连接一个聊天机器人，适合长时移动接入。",
      "扫码连接": "扫码连接",
      "cc-connect 原生管理台（独立子域 iframe，共享登录态，含实时聊天）": "cc-connect 原生管理台（独立子域 iframe，共享登录态，含实时聊天）",
      "↗ 新窗打开": "↗ 新窗打开",
      "管理台地址未就绪（需 cc-connect 启用 [management]）": "管理台地址未就绪（需 cc-connect 启用 [management]）",
      "IM 渠道 & cc-connect": "IM 渠道 & cc-connect",
      " · 可更新": " · 可更新",
      " · 已是最新": " · 已是最新",
      " 下载器：justget（多源竞速分块下载） — ": " 下载器：justget（多源竞速分块下载） — ",
      " 安装位置：": " 安装位置：",
      " 平台 ": " 平台 ",
      " 项目（": " 项目（",
      " 项目：": " 项目：",
      "(无日志)": "(无日志)",
      "(空消息)": "(空消息)",
      "begin 失败（实例未运行？）": "begin 失败（实例未运行？）",
      "bridge 端口": "bridge 端口",
      "cc-connect 未运行": "cc-connect 未运行",
      "cc-connect 管理台": "cc-connect 管理台",
      "cc-connect 运行中": "cc-connect 运行中",
      "management token（Web UI 登录）": "management token（Web UI 登录）",
      "management 端口": "management 端口",
      "piweb（pi-web 会话）": "piweb（pi-web 会话）",
      "reload 已触发": "reload 已触发",
      "session_key（点下方会话填充）": "session_key（点下方会话填充）",
      "○ 未运行": "○ 未运行",
      "」是 piweb（pi-web 会话），需要填 work_dir": "」是 piweb（pi-web 会话），需要填 work_dir",
      "下载中…": "下载中…",
      "会话": "会话",
      "停止": "停止",
      "先填配置名（如 my-im）": "先填配置名（如 my-im）",
      "关": "关",
      "分配失败：": "分配失败：",
      "创建失败：": "创建失败：",
      "删除": "删除",
      "原版": "原版",
      "发消息": "发消息",
      "发送失败：": "发送失败：",
      "启动失败：": "启动失败：",
      "失败": "失败",
      "失败：": "失败：",
      "如 /home/.../atest": "如 /home/.../atest",
      "如 9810": "如 9810",
      "如 9820": "如 9820",
      "如 atest": "如 atest",
      "安装": "安装",
      "安装 / 更新": "安装 / 更新",
      "安装失败：": "安装失败：",
      "安装状态拉取失败：": "安装状态拉取失败：",
      "实例已创建，填写下方表单生成配置": "实例已创建，填写下方表单生成配置",
      "工作目录 work_dir": "工作目录 work_dir",
      "已启动": "已启动",
      "已是最新版本": "已是最新版本",
      "已热应用配置 → 项目：": "已热应用配置 → 项目：",
      "开": "开",
      "总览": "总览",
      "打开管理台": "打开管理台",
      "执行安装 / 更新": "执行安装 / 更新",
      "授权失败：": "授权失败：",
      "无": "无",
      "日志": "日志",
      "未命名": "未命名",
      "未安装": "未安装",
      "未知": "未知",
      "未运行": "未运行",
      "活跃会话（": "活跃会话（",
      "消息": "消息",
      "消息内容…": "消息内容…",
      "消息已发送并记录日志": "消息已发送并记录日志",
      "消息日志": "消息日志",
      "消息日志（": "消息日志（",
      "消息记录": "消息记录",
      "添加配置失败：": "添加配置失败：",
      "渠道": "渠道",
      "渠道（": "渠道（",
      "源：": "源：",
      "热应用 config.toml": "热应用 config.toml",
      "热应用 config.toml（POST /api/v1/reload）": "热应用 config.toml（POST /api/v1/reload）",
      "版本检测告警：": "版本检测告警：",
      "版本：": "版本：",
      "状态拉取失败：": "状态拉取失败：",
      "端口": "端口",
      "编辑配置": "编辑配置",
      "自动生成/留空": "自动生成/留空",
      "自动获取最新": "自动获取最新",
      "自动重启（保留 pid）": "自动重启（保留 pid）",
      "自动重启（进程替换保留 pid）": "自动重启（进程替换保留 pid）",
      "运行中": "运行中",
      "配置": "配置",
      "配置「": "配置「",
      "配置名（如 my-im、atest）": "配置名（如 my-im、atest）",
      "配置已生成": "配置已生成",
      "配置拉取失败：": "配置拉取失败：",
      "配置生成失败：": "配置生成失败：",
      "重启": "重启",
      "需要实例 id + dataDir（cc-connect 数据目录）": "需要实例 id + dataDir（cc-connect 数据目录）",
      "需要项目名 + 消息内容": "需要项目名 + 消息内容",
      "项目": "项目",
      "项目「": "项目「",
      "项目名": "项目名",
      "项目名（如 autoai）": "项目名（如 autoai）",
      "（免 sudo；sudo 可用时同步 /usr/local/bin/cc-connect）": "（免 sudo；sudo 可用时同步 /usr/local/bin/cc-connect）",
      "（可手填凭证）": "（可手填凭证）",
      "）到托管目录，sudo 可用时已同步系统 bin": "）到托管目录，sudo 可用时已同步系统 bin",
        "it.aiti-channels-panel.label": "IM 渠道与 cc-connect 管理",
        "it.aiti-channels-remote.label": "移动端远程控制",
        "it.aiti-channels-bots.label": "机器人管理",
        "ext.displayName": "IM 渠道",        "channels.app.title": "aiti-channels：cc-connect 托管 + IM 渠道 + 管理台嵌入",
        "channels.title": "IM 渠道与 cc-connect",
        "channels.open": "IM 渠道",
        "channels.close": "关闭",
      "随 pi-web 启动（服务启动时自动拉起本实例；pi-web 停止/重启实例继续运行）": "随 pi-web 启动（服务启动时自动拉起本实例；pi-web 停止/重启实例继续运行）",
      "已开启：pi-web 启动时自动拉起本实例": "已开启：pi-web 启动时自动拉起本实例",
      "已关闭": "已关闭",
      "iframe 空白或报错？先在「Open on phone → Service entry」为 cc 管理台配置服务 vhost（admin 子域），或直接用新窗打开。": "iframe 空白或报错？先在「Open on phone → Service entry」为 cc 管理台配置服务 vhost（admin 子域），或直接用新窗打开。",
      "已写回 config.toml，点 💾reload 热应用运行时参数（项目/平台增删改需重启）": "已写回 config.toml，点 💾reload 热应用运行时参数（项目/平台增删改需重启）",
      "运行时参数用 💾reload 热应用；项目/平台增删改需重启实例。": "运行时参数用 💾reload 热应用；项目/平台增删改需重启实例。",
      "整份写回 config.toml？服务端会先自动备份当前文件。": "整份写回 config.toml？服务端会先自动备份当前文件。",
      "config.toml 原文编辑": "config.toml 原文编辑",
      "保存（自动备份）": "保存（自动备份）",
      "会话工作台": "会话工作台",
      "IM 广播与日志": "IM 广播与日志",
      "新建什么？": "新建什么？",
      "机器人（项目+IM 平台）": "机器人（项目+IM 平台）",
      "纯项目（稍后接平台）": "纯项目（稍后接平台）",
      "机器人向导五步全程不换 tab；纯项目创建后可在机器人 tab 随时接平台。": "机器人向导五步全程不换 tab；纯项目创建后可在机器人 tab 随时接平台。",
      "新建": "新建",
      "换 bin 重启": "换 bin 重启",
      "热应用": "热应用",
      "换 bin 重启会中断运行中的会话并加载已安装的新版本。继续？": "换 bin 重启会中断运行中的会话并加载已安装的新版本。继续？",
      "原版管理台 ↗": "原版管理台 ↗",
      "原版管理台": "原版管理台",
      "待重启": "待重启",
      "已写入 config，重启实例后生效": "已写入 config，重启实例后生效",
      "已保存 allow_from": "已保存 allow_from",
      "活跃会话": "活跃会话",
      "Bots（平台绑定）": "Bots（平台绑定）",
      "TOML 预览 — 已编辑，创建时以此为准（须含 projects 段且项目名一致）": "TOML 预览 — 已编辑，创建时以此为准（须含 projects 段且项目名一致）",
      "保存 Bot": "保存 Bot",
      "创建后可回跳": "创建后可回跳",
      "创建纯项目": "创建纯项目",
      "删除机器人": "删除机器人",
      "回复": "回复",
      "必填字段未填：": "必填字段未填：",
      "本地版本更新": "本地版本更新",
      "此项目还没有 Bot": "此项目还没有 Bot",
      "添加 Bot": "添加 Bot",
      "白名单：不限": "白名单：不限",
      "确认删除该会话？": "确认删除该会话？",
      "移除 Bot": "移除 Bot",
      "添加新 Bot：关闭此面板，从项目列表上方的入口进入向导并选平台（本项目名自动带入）": "添加新 Bot：关闭此面板，从项目列表上方的入口进入向导并选平台（本项目名自动带入）",
      "上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect": "上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect",
      "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 查询。": "渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 查询。",
      "已保存——agent/白名单变更需重启实例生效": "已保存——agent/白名单变更需重启实例生效",
      "未配置平台": "未配置平台",
      "工作目录": "工作目录",
      "Agent 类型": "Agent 类型",
      "回复脚注": "回复脚注",
      "回复语言": "回复语言",
      "工作区基目录": "工作区基目录",
      "工作区模式": "工作区模式",
      "平台访问控制（allow_from，空 = 不限）": "平台访问控制（allow_from，空 = 不限）",
      "显示上下文指示器": "显示上下文指示器",
      "显示目录指示器": "显示目录指示器",
      "权限模式": "权限模式",
      "概览": "概览",
      "此项目未启用多工作区模式": "此项目未启用多工作区模式",
      "注入发送者": "注入发送者",
      "禁用命令（逗号分隔）": "禁用命令（逗号分隔）",
      "管理员身份": "管理员身份",
      "预览 TOML": "预览 TOML",
      "还原生成内容": "还原生成内容",
      "TOML 预览 — 可直接编辑，创建时以此为准": "TOML 预览 — 可直接编辑，创建时以此为准",
      "TOML 预览 — 已编辑，创建时以此为准（须含 [[projects]] 且项目名一致）": "TOML 预览 — 已编辑，创建时以此为准（须含 [[projects]] 且项目名一致）",
      "模型名以 CLI 自身的命名为准": "模型名以 CLI 自身的命名为准",
      },
    },
  },

  server: {
    startup(ctx: any) {
      const m = mgr();
      // Data layering (config/cache): everything this extension keeps in its own dataDir is runtime state
      // (pid/socket/logs/acp/instance registry) → the cache area;
      // fallback: PI_WEB_DATA_DIR wins (Docker/Windows keep the data root apart from ~/.pi); unset = the legacy ~/.pi/web/data behavior
      const cacheRoot = (ctx && ctx.cacheDir) || path.join(process.env.PI_WEB_DATA_DIR || path.join(homedir(), ".pi", "web", "data"), "aiti-channels", "cache");
      // Data layering (config/state/cache): runtime state (pid/socket/logs/acp/instance registry) → cache;
      // msg-log (history) → state/ (see lib/manager.ts); legacy migration is handled by a one-off script (no baggage carried).
      m.setDataDir(cacheRoot);
      // keep acp-server path/registry resolution on the same dataDir even when
      // hot reload splits the manager module into per-importer copies
      acp.setDataDir(cacheRoot);
      // wizard model prefs: state layer (user intent — not wiped by cache clears)
      const stateRoot = (ctx as Record<string, unknown> & { stateDir?: string }).stateDir as string
        || path.join(path.dirname(cacheRoot), "state");
      acp.setConfigPath(manager.DEFAULTS.config);
      // P3: the ACP server is resident with pi-web (one Unix socket per instance; cc-connect connectors connect here).
      // globalThis singleton — a reload reuses the existing server, so the socket never breaks.
      void acp.ensureAll(m.listInstances().map((i: any) => i.id));
      console.log(`[aiti-channels] 就绪。dataDir=${m.getDataDir()}`);
      // 生命周期：startWithPiWeb 的实例随服务启动自动拉起（后台、不阻塞、失败仅记日志）。
      // detached 语义由 systemd-run 瞬态单元天然满足（pi-web 停止/重启实例继续）。
      try {
        for (const inst of m.listInstances()) {
          if (!inst.lifecycle?.startWithPiWeb) continue;
          void (async () => {
            try {
              const opts = m.optsFor(inst);
              const st = await m.probe(opts);
              if (st.running) return;
              const r = await m.start(opts);
              console.log(`[aiti-channels] startWithPiWeb: ${inst.id} ${r.ok ? "started" : "start failed: " + (r.error || "")}`);
            } catch (e: any) { console.log(`[aiti-channels] startWithPiWeb ${inst.id} failed: ${e.message}`); }
          })();
        }
      } catch { /* instances read failure → skip auto-start */ }
    },
    shutdown() {
      acp.stopAllAcpServers();
      // leave cc-connect processes alone (hosted processes own their lifecycle; the panel / start logic manages them explicitly)
    },

    // /api/extensions/aiti-channels/<path>
    async api(req: Request, ctx: any) {
      const m = mgr();
      const p = (ctx.path || []).filter(Boolean);
      const action = p[0];
      // Instance resolution: ?instance=<id>, defaults to "default" (the existing config). Each instance has its own config/dataDir/socket.
      const instId = (ctx.searchParams && ctx.searchParams.get("instance")) || "default";
      const inst = m.resolveInstance(instId);
      if (!inst) return json({ ok: false, error: `instance not found: ${instId}` }, 404);
      const mOpts = m.optsFor(inst);

      // Status + probes (process/port/socket/version/config) + diagnostics
      // (config sanity + tail of the instance log, so the panel can say what is
      // wrong instead of making the user dig through cc-connect.log)
      if (action === "status") {
        const st = await m.probe(mOpts);
        const diagnostics = collectDiagnostics(st.cfg, mOpts.logFile || manager.DEFAULTS.log);
        return json({
          ok: true,
          instance: instId,
          instanceName: inst.name,
          ...st,
          diagnostics,
          iframeUrl: deriveAdminUrl(st.cfg, pageOrigin(req), readSettings().adminOrigin),
        });
      }

      // Add-config wizard: name → auto-allocate id/dataDir/port (avoiding existing instances and ports already in use); nothing is written to disk
      if (action === "suggest-config" && req.method === "POST") {
        const b = await parseBody(req);
        const raw = String(b.name || "").trim();
        const taken = new Set(m.listInstances().map((i: any) => i.id));
        let id = (raw.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "");
        if (!id || taken.has(id)) { let n = 2; while (taken.has(`${id || "cc"}${n}`)) n++; id = `${id || "cc"}${n}`; }
        // Port allocation: first avoid ports declared in existing instance configs, then confirm local freeness by a TCP bind probe
        const used = new Set<number>();
        for (const it of m.listInstances()) {
          try { const c = readConfigFile(it.config); if (c?.management?.port) used.add(Number(c.management.port)); if (c?.bridge?.port) used.add(Number(c.bridge.port)); } catch { /* instance config unreadable — skip */ }
        }
        const freePort = (from: number, to: number): number => { for (let p = from; p <= to; p++) { if (!used.has(p)) return p; } return from; };
        const mgmt = freePort(9821, 9849);
        used.add(mgmt);
        const bridge = freePort(9811, 9839);
        const dataDir = path.join(homedir(), ".cc-connect-" + id);
        return json({ ok: true, id, name: raw || id, dataDir, managementPort: mgmt, bridgePort: bridge, token: randomUUID().replace(/-/g, "").slice(0, 24) });
      }

      // Instance list (per-instance probe summary)
      if (action === "instances") {
        const list = m.listInstances();
        const out = [];
        for (const it of list) {
          const st = await m.probe(m.optsFor(it));
          out.push({ id: it.id, name: it.name, config: it.config, dataDir: it.dataDir, running: st.running, pid: st.pid, version: st.version, port9820: st.port9820, sockAlive: st.sockAlive, projectCount: (st.cfg?.projects || []).length });
        }
        return json({ ok: true, instances: out });
      }

      // Create/delete/save instances
      if (action === "instance" && req.method === "POST") {
        const b = await parseBody(req);
        const op2 = String(b.op || "create");
        if (op2 === "delete") {
          const id = String(b.id || "");
          if (!id || id === "default") return json({ ok: false, error: "cannot delete the default instance" }, 400);
          const it = m.resolveInstance(id);
          if ((await m.status(m.optsFor(it))).running) return json({ ok: false, error: "instance is running - stop it before deleting" }, 409);
          m.deleteInstance(id);
          acp.stopAcpServer(id);
          return json({ ok: true, id });
        }
        // create / save: id + path info (the config file is generated by config-gen)
        const id = String(b.id || "");
        if (!/^[a-zA-Z0-9_-]+$/.test(id) || !id) return json({ ok: false, error: "instance id allows only letters, digits, _ and -" }, 400);
        const name = String(b.name || id);
        const dataDir = String(b.dataDir || "");
        if (!dataDir) return json({ ok: false, error: "dataDir (cc-connect data directory) is required" }, 400);
        const config = String(b.config || path.join(m.getDataDir(), "instances", id, "config.toml"));
        // acpTcpPort: optional fixed ACP TCP port; 0/empty clears the override
        const tcpRaw = Number(b.acpTcpPort);
        const acpTcpPort = Number.isFinite(tcpRaw) && tcpRaw > 0 ? tcpRaw : undefined;
        const prev = m.listInstances().find((i: any) => i.id === id);
        const lifecycle = (b.lifecycle && typeof b.lifecycle === "object") ? { startWithPiWeb: b.lifecycle.startWithPiWeb === true, onPiWebStop: b.lifecycle.onPiWebStop === "stop" ? "stop" : "keep-running" } : (prev?.lifecycle ?? undefined);
        m.saveInstance({ id, name, config, dataDir, ...(prev?.bin ? { bin: prev.bin } : {}), ...(prev?.logFile ? { logFile: prev.logFile } : {}), ...(acpTcpPort ? { acpTcpPort } : {}), ...(lifecycle ? { lifecycle } : {}) });
        void acp.ensureAll([id]);
        return json({ ok: true, instance: { id, name, config, dataDir, ...(acpTcpPort ? { acpTcpPort } : {}) } });
      }

      // Config generation (form → writes config.toml; no hand-editing of the file)
      if (action === "config-gen" && req.method === "POST") {
        const b = await parseBody(req);
        try {
          // H1 guards: this endpoint rewrites the WHOLE config — without guards an
          // empty/malformed body wipes a live config (2026-11-28 audit: two probes
          // destroyed the 89-line config and rotated the mgmt token mid-flight).
          // v3 merge（2026-12-03）: config-gen 不再盲覆——解析当前配置，表单只覆盖它
          // 明确携带的 section；表单没提的项目/平台/display 从现配置原样保留
          // （2026-12-03 事故：表单保存抹掉了 platform-save 新绑的 dingtalk）。
          const existsNow = fs.existsSync(inst.config);
          const prevCfg = existsNow ? readConfigFile(inst.config) : null;
          const prevBy = new Map<string, any>((prevCfg?.projects ?? []).map((p: any) => [p.name, p]));
          const formProjectsRaw = Array.isArray(b.projects) ? b.projects.filter((x: any) => x && String(x.name || "").trim()) : [];
          const genProjects: any[] = [];
          const seenNames = new Set<string>();
          for (const fp of formProjectsRaw) {
            const name = String(fp.name);
            const prev = prevBy.get(name);
            const agent = fp.agent ? String(fp.agent) : (prev?.agentType || "piweb");
            const platforms = Array.isArray(fp.platforms) && fp.platforms.length
              ? fp.platforms.map((y: any) => ({
                  type: String(y.type || ""),
                  fields: {
                    ...((y.fields && typeof y.fields === "object") ? y.fields : {}),
                    // legacy flat keys fill gaps only — an empty flat string must not
                    // clobber a populated fields map (2026-12-03: "" overwrote real
                    // creds and the platform failed to create)
                    ...(y.client_id ? { client_id: String(y.client_id) } : {}),
                    ...(y.client_secret ? { client_secret: String(y.client_secret) } : {}),
                    ...(y.agent_id !== undefined && String(y.agent_id) !== "" ? { agent_id: String(y.agent_id) } : {}),
                    ...(y.bot_name ? { bot_name: String(y.bot_name) } : {}),
                  },
                }))
              : (prev ? prev.platforms.map((pp: any) => ({ type: pp.type, fields: { ...pp.options } })) : []);
            genProjects.push({
              name,
              agent,
              piwebNative: agent === "piweb",
              work_dir: fp.work_dir ? String(fp.work_dir) : (prev?.agentOptions?.work_dir || ""),
              mode: fp.mode ? String(fp.mode) : (prev?.agentOptions?.mode || ""),
              model: fp.model ? String(fp.model) : (prev?.agentOptions?.model || ""),
              display: prev?.display ? { ...prev.display } : undefined,
              platforms,
            });
            seenNames.add(name);
          }
          // 表单未提及的既有项目原样保留（反抹除核心规则）
          for (const [name, cp] of prevBy) {
            if (seenNames.has(name)) continue;
            genProjects.push({
              name,
              agent: cp.agentType || "piweb",
              piwebNative: cp.agentType === "piweb",
              work_dir: cp.agentOptions?.work_dir || "",
              mode: cp.agentOptions?.mode || "",
              model: cp.agentOptions?.model || "",
              display: cp.display ? { ...cp.display } : undefined,
              platforms: cp.platforms.map((pp: any) => ({ type: pp.type, fields: { ...pp.options } })),
            });
            seenNames.add(name);
          }
          if (!genProjects.length) return json({ ok: false, error: "projects is empty: refusing to generate (this endpoint overwrites the whole config). Send a projects array, or edit the config manually." }, 400);
          if (existsNow && !b.confirmOverwrite) return json({ ok: false, error: `config already exists (${inst.config}): a full generation would overwrite it. Resend with confirmOverwrite:true to confirm.`, overwriteRequired: true }, 409);
          // token preservation: reuse the existing management/bridge token unless the form provides one explicitly
          const mgmtToken = b.management?.token || prevCfg?.management?.token || randomUUID().replace(/-/g, "").slice(0, 24);
          const bridgeToken = b.bridge?.token || prevCfg?.bridge?.token || mgmtToken;
          const toml = renderConfig({
            dataDir: inst.dataDir,
            language: b.language || "zh",
            logLevel: b.logLevel || "info",
            management: b.management === false ? undefined : { enabled: true, port: Number(b.management?.port) || 9820, token: mgmtToken },
            bridge: b.bridge === false ? undefined : { enabled: true, port: Number(b.bridge?.port) || 9810, token: bridgeToken },
            display: prevCfg?.display ? { ...prevCfg.display } : undefined,
            acp: { connector: acp.connectorBin(), socketPath: acp.primaryEndpoint(instId).socket, connectorSocket: acp.acpSocketPath(instId) },
            projects: genProjects.map((x: any) => ({
              name: String(x.name || ""),
              agent: x.agent || "piweb",
              work_dir: x.work_dir ? String(x.work_dir) : "",
              mode: x.mode ? String(x.mode) : "",
              model: x.model ? String(x.model) : "",
              // native piweb agent (type=piweb direct); the default falls back to type=acp + connector
              piwebNative: !!x.piwebNative,
              display: x.display ? { ...x.display } : undefined,
              platforms: Array.isArray(x.platforms) ? x.platforms.map((y: any) => ({
                type: String(y.type || ""),
                fields: y.fields && typeof y.fields === "object" ? y.fields : undefined,
                // legacy flat fields (compat): config-gen merges them into fields
                client_id: y.client_id, client_secret: y.client_secret, agent_id: y.agent_id, bot_name: y.bot_name,
              })) : []
            })),
          });
          fs.mkdirSync(path.dirname(inst.config), { recursive: true });
          if (fs.existsSync(inst.config)) fs.copyFileSync(inst.config, inst.config + ".bak-" + Date.now());
          fs.writeFileSync(inst.config, toml, "utf8");
          return json({ ok: true, path: inst.config, note: "Config generated - click Start or Restart to apply" });
        } catch (e: any) {
          console.error("[aiti-channels] config generation failed:", e);
          return json({ ok: false, error: "config generation failed (see server log)" }, 500);
        }
      }

      // Bot Channels v2（2026-12-03）：冷启动一键 + 配置模型变更 + weixin setup 三件套。
      // 配置变更 = parseConfig 解析 → 改模型 → renderConfig 重生成（botchannels.ts 原子写+备份）。
      const bcCtx = () => ({
        configPath: mOpts.config, dataDir: mOpts.dataDir, instId,
        acp: { connector: acp.connectorBin(), socketPath: acp.primaryEndpoint(instId).socket, connectorSocket: acp.acpSocketPath(instId) },
        bin: mOpts.bin || manager.DEFAULTS.bin,
      });

      // 一键冷启动：版本门禁（weixin 占位需要 ≥ v1.5.4-aiti.3）→ suggest → 实例 →
      // config-gen（当前工作区项目 + weixin 占位）→ 启动（存活确认在 manager.start 内）。
      if (action === "bootstrap" && req.method === "POST") {
        const b = await parseBody(req).catch(() => ({}) as any);
        const workDir = String(b.work_dir || process.cwd());
        const r = await botchannels.bootstrap(bcCtx(), {
          renderConfig: (form: any) => renderConfig(form),
          suggest: () => {
            const used = new Set<number>();
            for (const it of m.listInstances()) {
              try { const c = readConfigFile(it.config); if (c?.management?.port) used.add(Number(c.management.port)); if (c?.bridge?.port) used.add(Number(c.bridge.port)); } catch { /* skip */ }
            }
            const freePort = (from: number, to: number): number => { for (let p = from; p <= to; p++) { if (!used.has(p)) return p; } return from; };
            const mgmt = freePort(9821, 9849); used.add(mgmt);
            const bridge = freePort(9811, 9839); used.add(bridge);
            const token = randomUUID().replace(/-/g, "").slice(0, 24);
            const idBase = (String(b.name || instId).replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || instId);
            return { id: instId, dataDir: b.dataDir || path.join(homedir(), ".cc-connect"), managementPort: mgmt, bridgePort: bridge, token };
          },
          ensureInstance: (rec) => {
            const prev = m.listInstances().find((i: any) => i.id === rec.id);
            m.saveInstance({ id: rec.id, name: prev?.name || rec.id, config: rec.config, dataDir: rec.dataDir, ...(prev?.bin ? { bin: prev.bin } : {}), ...(prev?.logFile ? { logFile: prev.logFile } : {}) });
          },
          startInstance: async () => {
            const r = await m.start(mOpts);
            return { ok: r.ok, error: r.error };
          },
          workDir,
        });
        return json(r, r.ok ? 200 : 400);
      }

      // 配置读取（token/secret 掩码）：ready 态管理 UI 的数据面。
      if (action === "config-read") {
        const model = botchannels.readConfigMasked(bcCtx());
        if (!model) return json({ ok: false, error: "instance config missing (run bootstrap first)" }, 404);
        return json({ ok: true, ...model });
      }

      // IM 输出显示设置（高级选项）：quiet/compact/full + 工具/思考过程开关。project 省略 = 全局。
      // 容错：运行中 → mgmt /api/v1/reload 热应用（引擎 SetDisplayConfig 每条消息动态读取）；
      // 停止中 → auto_start（默认开）自动拉起实例（新配置直接加载）；auto_start=false 时提示手动启动。
      if (action === "display-save" && req.method === "POST") {
        const b = await parseBody(req);
        const autoStart = b.auto_start !== false;
        try {
          botchannels.saveDisplay(bcCtx(), (form: any) => renderConfig(form), {
            project: b.project ? String(b.project) : undefined,
            mode: b.mode ? String(b.mode) : undefined,
            tool_messages: typeof b.tool_messages === "boolean" ? b.tool_messages : undefined,
            thinking_messages: typeof b.thinking_messages === "boolean" ? b.thinking_messages : undefined,
          });
          const st = await m.probe(mOpts);
          if (st.running) {
            let hot = false;
            try {
              const port = Number(st.cfg?.management?.port) || 0;
              const token = String(st.cfg?.management?.token || "");
              if (port && token) {
                const res = await fetch(`http://127.0.0.1:${port}/api/v1/reload`, {
                  method: "POST",
                  headers: { authorization: `Bearer ${token}` },
                  signal: AbortSignal.timeout(5000),
                });
                hot = res.ok;
              }
            } catch { /* 热应用失败 → 提示重启兜底 */ }
            return json({ ok: true, hot, note: hot ? "Saved and applied live" : "Saved; hot-apply failed - restart the instance to apply" });
          }
          if (autoStart) {
            const r = await m.start(mOpts);
            return json({ ...r, applied: "started", note: r.ok ? "Saved - instance auto-started with the new settings" : `Saved, but auto-start failed: ${r.error || ""}` });
          }
          return json({ ok: true, applied: "pending-restart", note: "Saved; instance not running (auto-start off) - takes effect on start" });
        } catch (e: any) { console.error("[aiti-channels] config write failed:", e); return json({ ok: false, error: "config write failed (see server log)" }, 400); }
      }

      // 平台绑定/换凭证：按 project+type 定位 platform options，原子写+备份。
      if (action === "platform-save" && req.method === "POST") {
        const b = await parseBody(req);
        const autoStart = b.auto_start !== false;
        try {
          botchannels.upsertPlatform(bcCtx(), (form: any) => renderConfig(form), String(b.project || ""), String(b.type || ""), (b.options && typeof b.options === "object") ? Object.fromEntries(Object.entries(b.options).map(([k, v]) => [k, String(v ?? "")])) : {});
          const st = await m.probe(mOpts);
          if (!st.running && autoStart) {
            const r = await m.start(mOpts);
            return json({ ok: true, applied: "started", note: r.ok ? "Config written - instance auto-started with it" : `Config written, but auto-start failed: ${r.error || ""}` });
          }
          return json({ ok: true, note: "Config written; restart the instance to apply" });
        } catch (e: any) { console.error("[aiti-channels] config write failed:", e); return json({ ok: false, error: "config write failed (see server log)" }, 400); }
      }

      // 平台解绑（危险区确认后调用）：移除 platform 条目，凭证与绑定删除，实例保留。
      if (action === "platform-unbind" && req.method === "POST") {
        const b = await parseBody(req);
        try {
          botchannels.removePlatform(bcCtx(), (form: any) => renderConfig(form), String(b.project || ""), String(b.type || ""));
          return json({ ok: true, note: "Unbound; restart the instance to apply" });
        } catch (e: any) { console.error("[aiti-channels] config write failed:", e); return json({ ok: false, error: "config write failed (see server log)" }, 400); }
      }

      // 项目改名 / workspace 修改（改名后旧会话不跟随——前端需显著提示）。
      if (action === "project-patch" && req.method === "POST") {
        const b = await parseBody(req);
        try {
          botchannels.patchProject(bcCtx(), (form: any) => renderConfig(form), String(b.project || ""), {
            ...(b.name ? { name: String(b.name) } : {}),
            ...(b.work_dir ? { work_dir: String(b.work_dir) } : {}),
          });
          return json({ ok: true, note: "Config written; restart the instance to apply" });
        } catch (e: any) { console.error("[aiti-channels] config write failed:", e); return json({ ok: false, error: "config write failed (see server log)" }, 400); }
      }

      // weixin setup 三件套：spawn 独立 setup 子命令（不需要实例运行）→ 卡片内出码。
      if (action === "weixin-setup" && req.method === "POST") {
        const b = await parseBody(req).catch(() => ({}) as any);
        return json({ ok: true, ...botchannels.weixinSetupStart(bcCtx(), String(b.project || inst && inst.name || "aiti-ai")) });
      }
      if (action === "weixin-setup" && req.method === "GET") {
        return json({ ok: true, ...botchannels.weixinSetupStatus(bcCtx()) });
      }
      if (action === "weixin-setup-status") {
        return json({ ok: true, ...botchannels.weixinSetupStatus(bcCtx()) });
      }

      // Scan-to-create proxy (v2): feishu/lark/weixin — begin|poll|save passthrough.
      // lark shares cc-connect's /setup/feishu/* endpoints (one official device-flow
      // entry; poll auto-detects the lark domain via tenant_brand); save routes by
      // body.platform_type (feishu/lark -> feishu/save, weixin -> weixin/save). The
      // config write belongs to cc-connect's save itself (aiti-channels only forwards
      // and hints reload/restart — never write the same config from both sides).
      if (action === "setup" && req.method === "POST") {
        const platform = String(p[1] || "");
        const op = String(p[2] || ""); // begin | poll | save
        const supported = platform === "feishu" || platform === "lark" || platform === "weixin";
        if (!supported || !["begin", "poll", "save"].includes(op)) return json({ ok: false, error: "unsupported platform/op" }, 400);
        const body = await req.json().catch(() => ({}));
        // save routes by the platform that owns the credentials (lark also saves via feishu/save, distinguished by platform_type)
        const ccPlatform = platform === "weixin" ? "weixin" : "feishu";
        const st = await m.probe(mOpts);
        if (!st.running) return json({ ok: false, error: "Instance not running: start it before scan/save (or fill credentials manually in the full panel)" }, 409);
        const r = await mgmtApi(mOpts, "POST", `setup/${ccPlatform}/${op}`, body, 60000);
        // status 0 = instance not configured / not reachable — a business empty state,
        // not a gateway error: return 200 + ok:false (the panel reads the body only).
        if (r.status === 0) return json({ ok: false, error: r.error }, 200);
        return json({ ok: r.status >= 200 && r.status < 300, status: r.status, data: r.data });
      }

      // ---- v2 full-capability management proxy (GET/POST/PATCH/DELETE all pass; root allowlist) ----
      // /api/extensions/aiti-channels/mgmt/<cc-connect api/v1 path>?instance=<id>
      if (action === "mgmt") {
        const sub = p.slice(1).filter(Boolean).join("/");
        const root = sub.split("/")[0];
        if (!MGMT_ALLOW.includes(root)) return json({ ok: false, error: `mgmt path not allowed: ${root}` }, 403);
        if (!sub) return json({ ok: false, error: "mgmt path required" }, 400);
        const method = (ctx.method || "GET").toUpperCase();
        // config-only 兜底（缺陷 16 收尾）：DELETE projects/<name> 对未加载进运行实例的
        // 项目（待重启/实例未运行）在 cc-connect 侧必 404 —— 直接改 config 删除
        if (method === "DELETE" && /^projects\/[^/]+$/.test(sub)) {
          const name = decodeURIComponent(sub.split("/")[1]);
          // 运行时清单以 cc-connect mgmt 为准（st.cfg 是 config 解析，含未加载项目）
          const rl = await mgmtApi(mOpts, "GET", "projects");
          const mgmtPayload0 = rl.data?.data || rl.data || {};
          const runtimeNames = new Set(Array.isArray(mgmtPayload0.projects) ? mgmtPayload0.projects.map((x: any) => x.name) : []);
          const inRuntime = rl.status === 200 && runtimeNames.has(name);
          if (!inRuntime) {
            try {
              botchannels.removeProject(bcCtx(), (form: any) => renderConfig(form), name);
              return json({ ok: true, data: { deletedFromConfig: true } });
            } catch (e: any) { console.error("[aiti-channels] config delete failed:", e); return json({ ok: false, error: "config delete failed (see server log)" }, 500); }
          }
        }
        // strip our own routing params (?instance=) before proxying
        const fwd = new URLSearchParams(ctx.searchParams);
        fwd.delete("instance");
        const qs = fwd.toString();
        const body = ["GET", "HEAD"].includes(method) ? undefined : await req.text().catch(() => undefined);
        const r = await mgmtApi(mOpts, method, sub + (qs ? `?${qs}` : ""), body === undefined || body === "" ? undefined : body);
        // 已知 400 降级：非多工作区项目查 workspaces，cc-connect 报 "not in multi-workspace
        // mode" —— 转成干净的 200 单工作区标记，UI 走提示分支且控制台不再见裸 400
        if (r.status === 400 && /projects\/[^/]+\/workspaces$/.test(sub) && String(r.data && (r.data.error || r.data.message) || "").includes("multi-workspace")) {
          return json({ ok: true, data: { workspace_mode: "single", bindings: [] } });
        }
        // 同类：agent 不支持 provider 切换时查 providers —— 干净的空清单
        if (r.status === 400 && /projects\/[^/]+\/providers$/.test(sub) && String(r.data && (r.data.error || r.data.message) || "").includes("provider switching")) {
          return json({ ok: true, data: { providers: [] } });
        }
        if (r.status === 0) return json({ ok: false, error: r.error }, 200);
        return new Response(typeof r.data === "string" ? r.data : JSON.stringify(r.data), {
          status: r.status,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }

      // ---- v2 bots aggregate API (bot-management data plane; secrets never leave the host) ----
      // GET bots: projects × config (card_mode/work_dir) -> ZCode-style bot list
      if (action === "bots" && req.method === "GET") {
        const st = await m.probe(mOpts);
        const cfg = st.cfg || {};
        const modes = readCardModes((() => { try { return fs.existsSync(mOpts.config) ? fs.readFileSync(mOpts.config, "utf8") : ""; } catch { return ""; } })());
        const projCfg: any[] = Array.isArray(cfg.projects) ? cfg.projects : [];
        const r = await mgmtApi(mOpts, "GET", "projects");
        const mgmtPayload = r.data?.data || r.data || {}; // cc-connect mgmtJSON wraps in {data}
        const projects: any[] = r.status === 200 && Array.isArray(mgmtPayload.projects) ? mgmtPayload.projects : [];
        return json({
          ok: true,
          instance: instId,
          running: !!st.running,
          version: st.version || null,
          mgmtReachable: r.status === 200,
          bots: projects.map((pj: any) => {
            const pc = projCfg.find((x: any) => x.name === pj.name) || {};
            return {
              name: pj.name,
              agent_type: pj.agent_type || pc.agent || null,
              platforms: pj.platforms || [],
              sessions_count: pj.sessions_count ?? null,
              heartbeat_enabled: !!pj.heartbeat_enabled,
              bound: (pj.platforms || []).length > 0,
              card_mode: modes.byProject[pj.name] || modes.global || "legacy",
              work_dir: (pc.agentOptions && pc.agentOptions.work_dir) || pc.work_dir || null,
              allow_from: pc.allow_from || null,
            };
          }),
          // config-only projects: in the config but missing from the runtime list
          // (instance down, old cc-connect, OR freshly written pending a restart —
          // the panel renders these as "pending restart" rows instead of a black hole)
          configOnly: (() => {
            const runtimeNames = new Set(projects.map((pj: any) => pj.name));
            const source = r.status === 200 ? projCfg.filter((pc: any) => !runtimeNames.has(pc.name)) : projCfg;
            return source.map((pc: any) => ({
              name: pc.name, agent_type: pc.agent || null, platforms: (pc.platforms || []).map((y: any) => y.type),
              sessions_count: null, heartbeat_enabled: false, bound: (pc.platforms || []).length > 0,
              card_mode: modes.byProject[pc.name] || modes.global || "legacy", work_dir: (pc.agentOptions && pc.agentOptions.work_dir) || pc.work_dir || null, allow_from: pc.allow_from || null,
            }));
          })(),
          mgmtError: r.status === 0 ? r.error : null,
        });
      }

      // POST bot-create-token: token/form platforms -> cc-connect add-platform (brand-new projects allowed, config-only)
      // POST bot-platform-get: full options of one platform binding (for the
      // edit form prefill — the mgmt detail endpoint only returns allow_from)
      if (action === "bot-platform-get" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "").trim();
        const type = String(b.type || "").trim();
        if (!project || !type) return json({ ok: false, error: "需要 project + type" }, 400);
        const cfgPath = mOpts.config || manager.DEFAULTS.config;
        if (!fs.existsSync(cfgPath)) return json({ ok: false, error: "config.toml 不存在" }, 404);
        const cfg = readConfigFile(cfgPath);
        const proj = (cfg?.projects || []).find((x: any) => x.name === project);
        if (!proj) return json({ ok: false, error: `项目不存在：${project}` }, 404);
        const plat = (proj.platforms || []).find((x: any) => x.type === type);
        if (!plat) return json({ ok: false, error: `项目未绑定平台 ${type}` }, 404);
        return json({ ok: true, options: plat.options || {}, connected: false });
      }

      // POST bot-platform-update: replace the options of one platform binding
      // (one "bot") inside an existing project — surgical config edit (cc-connect
      // has no platform-edit API), with backup + parse readback; restart applies.
      if (action === "bot-platform-update" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "").trim();
        const type = String(b.type || "").trim();
        const options = (b.options && typeof b.options === "object" ? b.options : {}) as Record<string, unknown>;
        if (!project || !type) return json({ ok: false, error: "需要 project + type" }, 400);
        const sch = platformSchema(type);
        if (!sch?.fields) return json({ ok: false, error: `未知平台类型：${type}` }, 400);
        const missing = (sch.fields).filter((f) => f.required && !String(options[f.key] ?? "").trim()).map((f) => f.label);
        if (missing.length) return json({ ok: false, error: `必填字段未填：${missing.join(", ")}` }, 400);
        const cfgPath = mOpts.config || manager.DEFAULTS.config;
        let raw = "";
        try { raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : ""; } catch (e: any) { console.error("[aiti-channels] config read failed:", e); return json({ ok: false, error: "读 config 失败（详见服务端日志）" }, 500); }
        // locate the project block, then the platform sub-block inside it
        const projStart = raw.indexOf(`[[projects]]`);
        const namePat = RegExp(`\\[\\[projects\\]\\]\\n\\s+name = ${JSON.stringify(project).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
        const nm = raw.match(/\[\[projects\]\]\n\s+name = ("(?:[^"\\]|\\.)*")/g);
        let projAt = -1;
        for (const m2 of raw.matchAll(/\[\[projects\]\]\n\s+name = ("(?:[^"\\]|\\.)*")/g)) {
          try { if (JSON.parse(m2[1]) === project) { projAt = m2.index; break; } } catch { /* keep scanning */ }
        }
        if (projAt < 0) return json({ ok: false, error: `项目不存在：${project}` }, 404);
        const nextProj = raw.indexOf("\n[[projects]]", projAt + 1);
        const projEnd = nextProj < 0 ? raw.length : nextProj + 1;
        const seg = raw.slice(projAt, projEnd);
        const platRe = /\[\[projects\.platforms\]\]\n(\s+type = ("(?:[^"\\]|\\.)*"))[\s\S]*?(?=\n\s*\[\[projects\.platforms\]\]|\n\s*\[\[projects\.agent\]\]|\n\[\[projects\]\]|$)/g;
        let platAt = -1, platLen = 0;
        for (const m3 of seg.matchAll(platRe)) {
          try { if (JSON.parse(m3[2]) === type) { platAt = projAt + m3.index; platLen = m3[0].length; break; } } catch { /* keep scanning */ }
        }
        if (platAt < 0) return json({ ok: false, error: `项目 ${project} 未绑定平台 ${type}` }, 404);
        const esc2 = (v: string) => JSON.stringify(v);
        const optLines = Object.entries(options)
          .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
          .map(([k, v]) => `      ${k} = ${esc2(String(v))}`);
        const newPlat = [
          "  [[projects.platforms]]",
          `    type = ${esc2(type)}`,
          "    [projects.platforms.options]",
          ...optLines,
        ].join("\n");
        // the platform slice may or may not carry its trailing newline depending
        // on where the project block was cut — always leave ONE separator
        const updated = (raw.slice(0, platAt) + newPlat + "\n" + raw.slice(platAt + platLen).replace(/^\n+/, "")).replace(/\n{3,}/g, "\n\n");
        // pre-write gates: strict structure + semantic readback of the ORIGINAL
        // counts (a surgical platform edit must not change project/platform totals)
        const structErr = validateTomlStructure(updated);
        if (structErr) return json({ ok: false, error: "生成内容结构非法，已拒绝写入：" + structErr }, 400);
        const before = readConfigFile(cfgPath);
        fs.copyFileSync(cfgPath, cfgPath + ".bak-" + Date.now());
        fs.writeFileSync(cfgPath, updated, "utf8");
        try {
          const check = readConfigFile(cfgPath);
          const proj2 = check?.projects?.find((x: any) => x.name === project);
          const plat2 = proj2?.platforms?.find((x: any) => x.type === type);
          if (!plat2) throw new Error("回读校验失败：平台不在结果里");
          if ((check?.projects || []).length !== (before?.projects || []).length) throw new Error("回读校验失败：项目数变化");
          if ((proj2.platforms || []).length !== ((before?.projects || []).find((x: any) => x.name === project)?.platforms || []).length) throw new Error("回读校验失败：平台数变化");
          const strictErr = validateTomlStructure(fs.readFileSync(cfgPath, "utf8"));
          if (strictErr) throw new Error("严格结构校验失败：" + strictErr);
        } catch (e: any) {
          const bak = fs.readdirSync(path.dirname(cfgPath)).filter((f) => f.startsWith(path.basename(cfgPath) + ".bak-")).sort().pop();
          if (bak) fs.copyFileSync(path.join(path.dirname(cfgPath), bak), cfgPath);
          return json({ ok: false, error: "写入校验失败已回滚：" + e.message }, 500);
        }
        return json({ ok: true, restart_required: true, note: "Bot 已更新；重启实例后生效" });
      }

      // POST bot-platform-remove: surgically remove one platform binding from an
      // existing project (keeps the project itself).
      if (action === "bot-platform-remove" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "").trim();
        const type = String(b.type || "").trim();
        if (!project || !type) return json({ ok: false, error: "需要 project + type" }, 400);
        const cfgPath = mOpts.config || manager.DEFAULTS.config;
        let raw = "";
        try { raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : ""; } catch (e: any) { console.error("[aiti-channels] config read failed:", e); return json({ ok: false, error: "读 config 失败（详见服务端日志）" }, 500); }
        let projAt = -1;
        for (const m2 of raw.matchAll(/\[\[projects\]\]\n\s+name = ("(?:[^"\\]|\\.)*")/g)) {
          try { if (JSON.parse(m2[1]) === project) { projAt = m2.index; break; } } catch { /* keep scanning */ }
        }
        if (projAt < 0) return json({ ok: false, error: `项目不存在：${project}` }, 404);
        const nextProj = raw.indexOf("\n[[projects]]", projAt + 1);
        const projEnd = nextProj < 0 ? raw.length : nextProj + 1;
        const seg = raw.slice(projAt, projEnd);
        const platRe = /\n\s*\[\[projects\.platforms\]\]\n[\s\S]*?(?=\n\s*\[\[projects\.platforms\]\]|\n\s*\[\[projects\.agent\]\]|\n\[\[projects\]\]|$)/g;
        let platAt = -1, platLen = 0;
        for (const m3 of seg.matchAll(platRe)) {
          try {
            const tm = m3[0].match(/type = ("(?:[^"\\]|\\.)*")/);
            if (tm && JSON.parse(tm[1]) === type) { platAt = projAt + m3.index; platLen = m3[0].length; break; }
          } catch { /* keep scanning */ }
        }
        if (platAt < 0) return json({ ok: false, error: `项目 ${project} 未绑定平台 ${type}` }, 404);
        const updated = (raw.slice(0, platAt) + raw.slice(platAt + platLen)).replace(/\n{3,}/g, "\n\n");
        const structErr = validateTomlStructure(updated);
        if (structErr) return json({ ok: false, error: "生成内容结构非法，已拒绝写入：" + structErr }, 400);
        const before = readConfigFile(cfgPath);
        fs.copyFileSync(cfgPath, cfgPath + ".bak-" + Date.now());
        fs.writeFileSync(cfgPath, updated, "utf8");
        try {
          const check = readConfigFile(cfgPath);
          const proj2 = check?.projects?.find((x: any) => x.name === project);
          if (!proj2) throw new Error("回读校验失败：项目不见了");
          if (proj2.platforms?.some((x: any) => x.type === type)) throw new Error("回读校验失败：平台仍在");
          if ((check?.projects || []).length !== (before?.projects || []).length) throw new Error("回读校验失败：项目数变化");
          const strictErr = validateTomlStructure(fs.readFileSync(cfgPath, "utf8"));
          if (strictErr) throw new Error("严格结构校验失败：" + strictErr);
        } catch (e: any) {
          const bak = fs.readdirSync(path.dirname(cfgPath)).filter((f) => f.startsWith(path.basename(cfgPath) + ".bak-")).sort().pop();
          if (bak) fs.copyFileSync(path.join(path.dirname(cfgPath), bak), cfgPath);
          return json({ ok: false, error: "写入校验失败已回滚：" + e.message }, 500);
        }
        return json({ ok: true, restart_required: true, note: "Bot 已移除；重启实例后生效" });
      }

      // POST bot-preview-toml: build the exact [[projects]] block the create
      // would append — no write. The wizard shows it editable and may send the
      // edited text back through bot-create-token's toml override.
      if (action === "bot-preview-toml" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "").trim();
        if (!project) return json({ ok: false, error: "需要 project" }, 400);
        const st = await m.probe(mOpts);
        if (!st.running) return json({ ok: false, error: "实例未运行" }, 409);
        const cfgPath = mOpts.config || manager.DEFAULTS.config;
        let raw = "";
        try { raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : ""; } catch (e: any) { console.error("[aiti-channels] config read failed:", e); return json({ ok: false, error: "读 config 失败（详见服务端日志）" }, 500); }
        if (raw.includes(`name = ${JSON.stringify(project)}`)) return json({ ok: false, error: `项目已存在：${project}` }, 409);
        const ptype = String(b.type || "").trim();
        if (ptype) {
          const sch = platformSchema(ptype);
          const opts = (b.options && typeof b.options === "object" ? b.options : {}) as Record<string, unknown>;
          const missing = (sch?.fields || []).filter((f) => f.required && !String(opts[f.key] ?? "").trim()).map((f) => f.label);
          if (missing.length) return json({ ok: false, error: `必填字段未填：${missing.join(", ")}` }, 400);
        }
        return json({ ok: true, toml: buildCreateBlock(b, instId) });
      }

      if (action === "bot-create-token" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "").trim();
        const type = String(b.type || "").trim();
        // pure project (no platform): allowed — appends a bare [[projects]] block
        const pureProject = !type;
        if (!project) return json({ ok: false, error: "需要 project" }, 400);
        const st = await m.probe(mOpts);
        if (!st.running) return json({ ok: false, error: "实例未运行：先启动实例（add-platform 需要 management API）" }, 409);
        // piweb + add-platform is a broken combination: cc-connect's
        // AddPlatformToProject writes AgentConfig{Type, work_dir} only — no way
        // to express the socket/connector options, and a piweb project without
        // its endpoint exits the instance at the next start/reload (2026-11-28
        // live incident). Route piweb creates through a surgical config append
        // with the full agent block; non-piweb agents keep add-platform.
        const agentType = String(b.agent_type || "piweb");
        // CLI agents expose a native opts["model"] too — a creation request with
        // an explicit model goes through the same surgical append (full agent
        // block with model), so no agent type is stuck on the default model.
        const piwebCreate = agentType === "piweb";
        const cliModelSet = agentType !== "piweb" && typeof b.model === "string" && b.model.trim();
        const piModelSet = agentType === "pi" && typeof b.model === "string" && b.model.trim();
        // EXISTING project + platform = "add a bot to this project": cc-connect's
        // AddPlatformToProject appends just the platform block (agent untouched
        // for known projects) — safe for piweb too, unlike brand-new projects.
        // (checked in config.AddPlatformToProject: existing branch appends only)
        const projectExists = (() => {
          const cfgPath = mOpts.config || manager.DEFAULTS.config;
          try { return fs.existsSync(cfgPath) && fs.readFileSync(cfgPath, "utf8").includes(`name = ${JSON.stringify(project)}`); } catch { return false; }
        })();
        if (pureProject && projectExists) return json({ ok: false, error: `项目已存在：${project}` }, 409);
        if (!pureProject && projectExists && !cliModelSet && !piModelSet) {
          // add a bot (platform) to the existing project through cc-connect's own
          // API — the surgical append below is only for NEW projects
          if (!platformSchema(type)?.fields) return json({ ok: false, error: `未知平台类型：${type}` }, 400);
          const opts = (b.options && typeof b.options === "object" ? b.options : {}) as Record<string, unknown>;
          const missing = (platformSchema(type)?.fields || []).filter((f) => f.required && !String(opts[f.key] ?? "").trim()).map((f) => f.label);
          if (missing.length) return json({ ok: false, error: `必填字段未填：${missing.join(", ")}` }, 400);
          const r = await mgmtApi(mOpts, "POST", `projects/${encodeURIComponent(project)}/add-platform`, {
            type, options: opts,
          }, 30000);
          if (r.status === 0) return json({ ok: false, error: r.error }, 200);
          const rr = !!(r.data?.restart_required ?? r.data?.data?.restart_required);
          return json({ ok: r.status >= 200 && r.status < 300, status: r.status, data: r.data, restart_required: true, via: "add-platform", note: "Bot 已加入项目；重启实例后生效" });
        }
        if (pureProject || piwebCreate || cliModelSet || piModelSet) {
          // pure project / piweb / explicit-model creates all go through the
          // surgical config append: add-platform cannot express agent options
          // (piweb socket / CLI model / pi thinking), and a pure project has no
          // platform for add-platform to attach to at all
          const cfgPath = mOpts.config || manager.DEFAULTS.config;
          let raw = "";
          try { raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : ""; } catch (e: any) { console.error("[aiti-channels] config read failed:", e); return json({ ok: false, error: "读 config 失败（详见服务端日志）" }, 500); }
          if (raw.includes(`name = ${JSON.stringify(project)}`)) return json({ ok: false, error: `项目已存在：${project}` }, 409);
          if (!raw.trim()) return json({ ok: false, error: "config.toml 为空：先在面板生成/初始化实例配置" }, 409);
          // required-field gate (server side of the wizard's client check): the
          // config append bypasses cc-connect's validation, and a restart with an
          // invalid platform block takes the whole instance down — refuse to write
          // when a schema-required option is missing/empty.
          if (!pureProject) {
            const sch = platformSchema(type);
            const opts = (b.options && typeof b.options === "object" ? b.options : {}) as Record<string, unknown>;
            const missing = (sch?.fields || []).filter((f) => f.required && !String(opts[f.key] ?? "").trim()).map((f) => f.label);
            if (missing.length) return json({ ok: false, error: `必填字段未填：${missing.join(", ")}` }, 400);
          }
          // user-edited TOML override (wizard preview): the create writes the
          // edited block verbatim — sanity-gate the two invariants here; the
          // merged-file readback below still catches any syntax error (rollback)
          const userToml = typeof b.toml === "string" && b.toml.trim()
            ? b.toml.replace(/\s*$/, "") + "\n"
            : null;
          if (userToml && (!userToml.includes("[[projects]]") || !userToml.includes(`name = ${JSON.stringify(project)}`)))
            return json({ ok: false, error: "自定义 TOML 必须包含 [[projects]] 且 name 与项目名一致" }, 400);
          const block = userToml || buildCreateBlock(b, instId);
          fs.copyFileSync(cfgPath, cfgPath + ".bak-" + Date.now());
          fs.writeFileSync(cfgPath, raw.replace(/\s*$/, "") + "\n" + block, "utf8");
          // validate: the written file must parse back cleanly — otherwise restore
          try {
            const check = readConfigFile(cfgPath);
            if (!check || !Array.isArray(check.projects) || !check.projects.some((x: any) => x.name === project)) throw new Error("回读校验失败");
          } catch (e: any) {
            const bak = fs.readdirSync(path.dirname(cfgPath)).filter((f) => f.startsWith(path.basename(cfgPath) + ".bak-")).sort().pop();
            if (bak) fs.copyFileSync(path.join(path.dirname(cfgPath), bak), cfgPath);
            return json({ ok: false, error: "写入校验失败已回滚：" + e.message }, 500);
          }
          const rl = await mgmtApi(mOpts, "POST", "reload", {}, 15000);
          return json({
            ok: true,
            status: rl.status,
            data: rl.data,
            // a NEW project is only loaded at process start — cc-connect's reload
            // refreshes existing projects but never adds new ones (verified: reload
            // with the new block on disk still lists only pre-existing projects),
            // so a restart is always required here regardless of reload status
            restart_required: true,
            via: "config-append",
            note: "项目已写入 config；重启实例后生效（reload 不加载新项目）",
          });
        }
        const r = await mgmtApi(mOpts, "POST", `projects/${encodeURIComponent(project)}/add-platform`, {
          type,
          options: b.options && typeof b.options === "object" ? b.options : {},
          work_dir: b.work_dir ? String(b.work_dir) : undefined,
          agent_type: b.agent_type ? String(b.agent_type) : undefined,
        }, 30000);
        if (r.status === 0) return json({ ok: false, error: r.error }, 200);
        return json({ ok: r.status >= 200 && r.status < 300, status: r.status, data: r.data, restart_required: true });
      }

      // POST bot-delete: removes the bot (= DELETE project; bot <-> project is 1:1)
      if (action === "bot-delete" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "").trim();
        if (!project) return json({ ok: false, error: "需要 project" }, 400);
        const st = await m.probe(mOpts);
        // config-only（待重启）项目：运行时根本没有，mgmt DELETE 必 404 —— 直接改 config 删除
        const cfgNow = st.cfg || {};
        const inRuntime = st.running && Array.isArray(cfgNow.projects) && cfgNow.projects.some((x: any) => x.name === project);
        if (st.running && !inRuntime) {
          try {
            botchannels.removeProject(bcCtx(), (form: any) => renderConfig(form), project);
            return json({ ok: true, data: { deletedFromConfig: true }, note: "已从 config 删除（该项目尚未在运行实例中加载）" });
          } catch (e: any) { return json({ ok: false, error: "config 删除失败：" + e.message }, 500); }
        }
        if (!st.running) {
          try {
            botchannels.removeProject(bcCtx(), (form: any) => renderConfig(form), project);
            return json({ ok: true, data: { deletedFromConfig: true }, note: "已从 config 删除（实例未运行）" });
          } catch (e: any) { return json({ ok: false, error: "config 删除失败：" + e.message }, 500); }
        }
        const r = await mgmtApi(mOpts, "DELETE", `projects/${encodeURIComponent(project)}`);
        if (r.status === 0) return json({ ok: false, error: r.error }, 200);
        return json({ ok: r.status >= 200 && r.status < 300, status: r.status, data: r.data });
      }

      // POST bot-update: PATCH /projects/{name} (work_dir/agent_type/language/platform_allow_from…)
      if (action === "bot-update" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "").trim();
        const patch = b.patch && typeof b.patch === "object" ? b.patch : null;
        if (!project || !patch) return json({ ok: false, error: "需要 project + patch" }, 400);
        const st = await m.probe(mOpts);
        if (!st.running) return json({ ok: false, error: "实例未运行：先启动实例" }, 409);
        const r = await mgmtApi(mOpts, "PATCH", `projects/${encodeURIComponent(project)}`, patch);
        if (r.status === 0) return json({ ok: false, error: r.error }, 502);
        return json({ ok: r.status >= 200 && r.status < 300, status: r.status, data: r.data });
      }

      // POST bot-cardmode: reply granularity (card_mode legacy|rich; the ONLY local TOML-edit scenario)
      if (action === "bot-cardmode" && req.method === "POST") {
        const b = await parseBody(req);
        // H1 guard: an unlisted mode used to silently coerce to "legacy" and write —
        // an empty/mistyped body must not touch the config at all
        const mode = String(b.mode || "");
        if (mode !== "rich" && mode !== "legacy") return json({ ok: false, error: "mode 仅接受 legacy|rich（收到空/非法值一律拒绝写配置）" }, 400);
        const project = b.project ? String(b.project) : null;
        const cfgPath = mOpts.config || manager.DEFAULTS.config;
        let raw = "";
        try { raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : ""; } catch (e: any) { console.error("[aiti-channels] config read failed:", e); return json({ ok: false, error: "读 config 失败（详见服务端日志）" }, 500); }
        if (!raw) return json({ ok: false, error: "config.toml 不存在：先在面板创建实例配置" }, 409);
        try {
          const r = setCardMode(raw, mode as "legacy" | "rich", project);
          fs.copyFileSync(cfgPath, cfgPath + ".bak-" + Date.now());
          fs.writeFileSync(cfgPath, r.raw, "utf8");
        } catch (e: any) { console.error("[aiti-channels] config write failed:", e); return json({ ok: false, error: "config write failed (see server log)" }, 400); }
        // hot-apply (reload reads the config back; on failure hint restart)
        const rl = await mgmtApi(mOpts, "POST", "reload", {}, 15000);
        return json({
          ok: true,
          scope: project ? `project:${project}` : "global",
          note: rl.status === 200 ? "card_mode 已写入并热应用（reload）" : "card_mode 已写入 config；reload 失败（实例未运行？），重启实例后生效",
          reload: rl.status,
        });
      }

      // GET bot-meta: dynamic platform/agent list + cc-connect version (drives the scan/form wizards)
      if (action === "bot-meta" && req.method === "GET") {
        const st = await m.probe(mOpts);
        const r = st.running ? await mgmtApi(mOpts, "GET", "agents") : { status: 0, data: null, error: "instance not running" };
        const payload = r.data?.data || r.data || {}; // cc-connect mgmtJSON wraps in {data}
        const agents = Array.isArray(payload.agents) ? payload.agents : [];
        const platforms = Array.isArray(payload.platforms) ? payload.platforms : [];
        return json({
          ok: true,
          instance: instId,
          version: st.version || null,
          running: !!st.running,
          agents, platforms,
          mgmtReachable: r.status === 200,
          mgmtError: r.status === 0 ? r.error : null,
        });
      }

      // ---- v2 Chat (P2): Bridge WS relay — the same-origin equivalent of the native admin's live chat view) ----
      // GET chat-relay-status: bridge availability + relay connection state (token never leaves the host)
      if (action === "chat-relay-status") {
        const info = chatRelay.bridgeInfo(mOpts);
        return json({ ok: true, instance: instId, bridge: { enabled: info.enabled, port: info.port, path: info.path }, relay: chatRelay.relayStatus(instId) });
      }
      // GET chat-stream?project=: SSE downlink (bridge frames, filtered by project; sink removed on disconnect)
      if (action === "chat-stream") {
        const project = ctx.searchParams.get("project");
        return chatRelay.sseChat(instId, mOpts, project);
      }
      // POST chat-send {project, session_key?, content}: send via the bridge WS (web-admin session pattern)
      if (action === "chat-send" && req.method === "POST") {
        const b = await parseBody(req);
        const r = chatRelay.sendChat(instId, mOpts, { project: String(b.project || ""), sessionKey: String(b.session_key || ""), content: String(b.content || "") });
        return json(r, r.ok ? 200 : 502);
      }

      // ACP server (P3: pi-web as the agent backend) status: listening/socket/connector/bridged sessions
      if (action === "acp-status") {
        return json({ ok: true, instance: instId, ...(await acp.acpStatus(instId)) });
      }

      // Process hosting
      if (action === "start" && req.method === "POST") {
        const r = await m.start(mOpts);
        // Surface problems immediately: a fresh start that cannot authenticate or
        // bind must not look healthy just because the process is running.
        return json({ ...r, diagnostics: collectDiagnostics(readConfigFile(mOpts.config), mOpts.logFile || manager.DEFAULTS.log) });
      }
      if (action === "stop" && req.method === "POST") return json(await m.stop(mOpts));
      if (action === "restart" && req.method === "POST") return json(await m.restart(mOpts));
      if (action === "log") {
        const n = Math.min(Number(ctx.searchParams.get("n")) || 80, 300);
        // F8: systemd-run managed instances read journald — the flat log file can
        // be stale (rotated away / never written by the unit), which showed month-
        // old lines. Plain-spawned instances keep the file tail.
        const rt = procRunner.readRuntime(mOpts.dataDir);
        if (rt && rt.runner === "systemd-run" && rt.unit) {
          const lines = await journalTail(rt.unit, n);
          return json({ ok: true, file: `journal:${rt.unit}`, lines, exists: lines.length > 0 });
        }
        return json({ ok: true, ...m.logTail(mOpts, n) });
      }

      // per-cwd session model preference (wizard model picker defaults)
      if (action === "model-pref-get") {
        // POST form preferred: cwd travels in the JSON body, never in the URL/access log.
        let cwd = String(ctx.searchParams?.get("cwd") || "");
        if (req.method === "POST") {
          const b = await parseBody(req);
          cwd = String(b.cwd || "");
        }
        return json({ ok: true, cwd, pref: acp.readSessionModelPref(cwd) });
      }
      // per-project model in cc-connect config.toml (canonical location —
      // surgical TOML edit of the project's agent options, not a sidecar file)
      if (action === "model-pref-set" && req.method === "POST") {
        const b = await parseBody(req);
        const cwd = String(b.cwd || "").trim();
        const model = String(b.model || "").trim();
        const thinkingLevel = String(b.thinkingLevel || "").trim();
        if (!cwd) return json({ ok: false, error: "需要 cwd" }, 400);
        if (!model) return json({ ok: false, error: "需要 model" }, 400);
        try {
          const cfgPath = mOpts.config || manager.DEFAULTS.config;
          let raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
          if (!raw.trim()) return json({ ok: false, error: "config.toml 为空" }, 409);
          // find the project block by cwd match and add/update model in agent options
          const cfg = readConfigFile(cfgPath);
          if (!cfg?.projects) return json({ ok: false, error: "config.toml 无 projects" }, 409);
          const proj = (cfg.projects as Array<Record<string, unknown>>).find((p) => (p.agent as Record<string, unknown>)?.work_dir === cwd || p.work_dir === cwd);
          if (!proj) return json({ ok: false, error: `未找到 work_dir = ${cwd} 的项目` }, 404);
          const projName = String(proj.name);
          // surgical: insert/update model in the project's agent options block
          const lines = raw.split("\n");
          let inBlock = false, blockStart = -1;
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes(`name = ${JSON.stringify(projName)}`)) { inBlock = true; continue; }
            if (inBlock && lines[i].match(/^\s*model\b/)) { lines.splice(i, 1); break; }
            if (inBlock && /^\s*\[projects\.(agent\.options|platforms)/.test(lines[i])) {
              lines.splice(i, 0, `    model = ${JSON.stringify(model)}`); blockStart = i; break;
            }
            if (inBlock && lines[i].startsWith("[[projects")) { lines.splice(i, 0, `    model = ${JSON.stringify(model)}`); blockStart = i; break; }
          }
          if (blockStart < 0) { for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].includes(`name = ${JSON.stringify(projName)}`)) { lines.splice(i + 1, 0, `    model = ${JSON.stringify(model)}`); break; } } }
          fs.copyFileSync(cfgPath, cfgPath + ".bak-model-" + Date.now());
          fs.writeFileSync(cfgPath, lines.join("\n"), "utf8");
          return json({ ok: true, cwd, model, note: "已写入 config.toml agent options（reload 热应用）" });
        } catch (e: any) { return json({ ok: false, error: e.message }, 500); }
      }

      // admin origin override for the embedded original admin (F4): explicit
      // same-origin deployment / unusual domain; empty value clears the override
      if (action === "admin-origin") {
        if (req.method === "POST") {
          const b = await parseBody(req);
          const origin = String(b.origin || "").trim();
          if (origin) {
            try { const u = new URL(origin); if (!/^https?:$/.test(u.protocol)) throw new Error("protocol"); } catch { return json({ ok: false, error: "origin 需为合法 http(s) URL（如 https://pi.example.com:57442）" }, 400); }
          }
          writeSettings({ adminOrigin: origin || null });
          return json({ ok: true, adminOrigin: origin || null, note: origin ? "已设置显式管理台地址" : "已清除显式地址（回到自动推导）" });
        }
        return json({ ok: true, adminOrigin: readSettings().adminOrigin || null });
      }

      // Config read (GET returns the parsed cfg + raw text) / save (POST writes the raw config.toml back)
      if (action === "config") {
        const cfgPath = mOpts.config || manager.DEFAULTS.config;
        if (req.method === "POST") {
          const b = await parseBody(req);
          const raw = b.raw != null ? String(b.raw) : (b.toml != null ? String(b.toml) : "");
          if (!raw) return json({ ok: false, error: "需要 raw/toml 文本" }, 400);
          try {
            // back up, then write back
            if (fs.existsSync(cfgPath)) {
              const bak = cfgPath + ".bak-panel-" + Date.now();
              fs.copyFileSync(cfgPath, bak);
            }
            fs.writeFileSync(cfgPath, raw, "utf8");
            return json({ ok: true, path: cfgPath, note: "Written back to config.toml - use reload for runtime params (project/platform changes need a restart)" });
          } catch (e: any) { return json({ ok: false, error: "写配置失败：" + e.message }, 500); }
        }
        const cfg = readConfigFile(cfgPath);
        let raw = "";
        try { raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : ""; } catch { /* ignore */ }
        return json({ ok: !!cfg, cfg, raw });
      }

      // Outbound send (F3): text goes through the management API
      // (projects/{name}/send); attachments fall back to the socket/TCP channel
      // (the mgmt endpoint is text-only). Both outcomes are msg-logged;
      // empty session_key auto-picks the project's first live session.
      if (action === "send" && req.method === "POST") {
        const b = await parseBody(req);
        const project = String(b.project || "");
        let sessionKey = String(b.session_key || "");
        const message = String(b.message || "");
        const filePath = b.filePath ? String(b.filePath) : undefined;
        if (!project || !message) return json({ ok: false, error: "需要 project + message" }, 400);
        // empty session_key → auto-pick the project's first live session (mgmt)
        if (!sessionKey) {
          try {
            const sr = await mgmtApi(mOpts, "GET", `projects/${encodeURIComponent(project)}/sessions`);
            const sp = sr.data?.data ?? sr.data;
            const list: any[] = Array.isArray(sp) ? sp : Array.isArray(sp?.sessions) ? sp.sessions : [];
            const hit = list[0];
            if (hit && (hit.session_key || hit.id)) sessionKey = hit.session_key || hit.id;
          } catch { /* leave empty */ }
        }
        if (!sessionKey) return json({ ok: false, error: "无活跃会话可自动选择，请先给目标机器人发消息激活会话（或用 aiti-im-list 拿 session_key）" }, 400);
        if (filePath) {
          // attachment path: the mgmt send endpoint is text-only; keep the
          // legacy socket/TCP channel for files (aiti-im-* migrates in P2)
          const ccApiAddr = readConfigFile(mOpts.config || manager.DEFAULTS.config)?.apiAddr || undefined;
          try {
            const r = await m.sendMessage({ project, sessionKey, message, filePath, fileName: b.fileName ? String(b.fileName) : undefined, mimeType: b.mimeType ? String(b.mimeType) : undefined, sock: mOpts.sock, tcpAddr: ccApiAddr });
            const ok = r.data && (r.data as any).status === "ok";
            m.writeMsgLog(mOpts, { project, session_key: sessionKey, message, file: filePath, result: ok ? "ok" : "error", detail: r });
            return json({ ok: true, data: r.data, logged: true, via: "api-file" });
          } catch (e: any) {
            m.writeMsgLog(mOpts, { project, session_key: sessionKey, message, file: filePath, result: "error", detail: { error: e.message } });
            return json({ ok: false, error: e.message }, 500);
          }
        }
        const r = await mgmtApi(mOpts, "POST", `projects/${encodeURIComponent(project)}/send`, { session_key: sessionKey, message }, 60000);
        const payload = r.data?.data ?? r.data;
        const ok = r.status >= 200 && r.status < 300;
        m.writeMsgLog(mOpts, { project, session_key: sessionKey, message, file: null, result: ok ? "ok" : "error", detail: r });
        return json({ ok, status: r.status, data: payload, logged: true, via: "mgmt" });
      }

      // Message log (messages our platform sent through cc-connect)
      if (action === "msg-log") {
        const n = Math.min(Number(ctx.searchParams.get("n")) || 100, 500);
        return json({ ok: true, logs: m.readMsgLogs(mOpts, n) });
      }

      // Live sessions (F3): aggregated from the management API across all
      // projects — the api.sock branch is retired; action name kept for clients.
      if (action === "sessions") {
        const r = await mgmtApi(mOpts, "GET", "projects");
        if (r.status !== 200) return json({ ok: false, error: r.data?.message || r.error || `mgmt ${r.status}`, data: [] }, r.status === 0 ? 200 : r.status);
        const payload = r.data?.data ?? r.data;
        const projects: any[] = Array.isArray(payload?.projects) ? payload.projects : [];
        const all: any[] = [];
        for (const pj of projects) {
          try {
            const sr = await mgmtApi(mOpts, "GET", `projects/${encodeURIComponent(pj.name)}/sessions`);
            const sp = sr.data?.data ?? sr.data;
            if (Array.isArray(sp)) all.push(...sp);
            else if (Array.isArray(sp?.sessions)) all.push(...sp.sessions);
          } catch { /* per-project isolation */ }
        }
        return json({ ok: true, data: all });
      }

      // Trigger a cc-connect config reload (POST /api/v1/reload, forwarded server-side with the token)
      if (action === "reload-cc" && req.method === "POST") {
        const cfg = readConfigFile(mOpts.config || manager.DEFAULTS.config);
        const port = (cfg && cfg.management && cfg.management.port) || 9820;
        const token = (cfg && cfg.management && cfg.management.token) || "";
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/v1/reload`, {
            method: "POST",
            headers: token ? { authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(15000),
          });
          const d = await r.json().catch(() => null);
          return json({ ok: r.ok, status: r.status, data: d });
        } catch (e: any) { return json({ ok: false, error: "reload 请求失败：" + e.message }, 500); }
      }

      // Trigger a cc-connect auto-restart (POST /api/v1/restart; process replacement keeps the pid)
      if (action === "restart-cc" && req.method === "POST") {
        // unit-level restart via our manager (stop transient unit cgroup-wide,
        // then systemd-run a fresh one). Do NOT use cc-connect's own
        // /api/v1/restart: its self-restart re-execs inside the transient unit,
        // systemd sees the main PID exit and kills the whole cgroup — the
        // replacement process dies with it and the instance stays down.
        try {
          const r = await manager.restart(mOpts);
          return json({ ok: r.ok, ...r });
        } catch (e: any) { return json({ ok: false, error: "restart 失败：" + e.message }, 500); }
      }

      // Install status: current version / latest version / update available / download sources
      if (action === "install-status") {
        const cur = await installer.currentVersion();
        let latest: { tag: string; source: string } | null = null;
        let err: string | null = null;
        try { latest = await installer.latestVersion(); } catch (e: any) { err = e.message; }
        // Semver-aware: only a strictly newer remote tag counts as an update;
        // a local build ahead of the release line (e.g. aiti.3-win-e2e vs
        // aiti.2) is "local newer", not "update available".
        const cmp = latest && cur.version ? installer.compareVersionTags(latest.tag, cur.version) : null;
        const needUpdate = !!(latest && cur.version && cmp !== null && cmp > 0);
        const localNewer = !!(latest && cur.version && cmp !== null && cmp < 0);
        return json({
          ok: true,
          current: cur.version,
          currentBin: cur.bin,
          latest: latest ? latest.tag : null,
          latestSource: latest ? latest.source : null,
          needUpdate,
          localNewer,
          managedBin: installer.managedBin(),
          sources: installer.sourceUrls(),
          justgetCli: installer.resolveJustgetCli(),
          justgetMode: await installer.justgetMode(),
          error: err,
        });
      }

      // Install/update (justget download: primary GitHub source + Gitee mirror; installs to the managed bin and syncs the system bin via sudo)
      if (action === "install" && req.method === "POST") {
        const b = await parseBody(req);
        try {
          const r = await installer.install(b.tag ? String(b.tag) : undefined, { systemBin: b.systemBin !== false });
          return json(r, r.ok ? 200 : 409);
        } catch (e: any) { return json({ ok: false, error: e.message }, 500); }
      }

      return json({ ok: false, error: "not found: " + p.join("/") }, 404);
    },

    // ---- Plan M: agent tools (injected in-process, zero config) ----
    // Naming (user-specified): aiti-im-list / aiti-im-send
    agent: {
      agentTools(info: any) {
        // Gating is decided by the core (feature agentTools.enabled + per-session enableExtTools); return unconditionally here
        const m = mgr();
        const mOpts = { dataDir: m.getDataDir() };
        // Agent tools act on the default instance by default
        const defInst = m.resolveInstance("default");
        const defOpts = m.optsFor(defInst || { id: "default", name: "默认", config: manager.DEFAULTS.config, dataDir: "" });
        // cc-connect api_addr patch: the default instance's api_addr → outbound TCP (the Windows-reachable channel)
        const defApiAddr = readConfigFile(defOpts.config || manager.DEFAULTS.config)?.apiAddr || undefined;

        // Live sessions via the management API (P2: the tools ride the same
        // channel as the panel; sock/tcpAddr stays only for file attachments)
        const fetchSessions = async (): Promise<any[]> => {
          try {
            const pr = await mgmtApi(defOpts, "GET", "projects");
            const pp = pr.data?.data ?? pr.data;
            const projects: any[] = Array.isArray(pp?.projects) ? pp.projects : [];
            const all: any[] = [];
            for (const pj of projects) {
              try {
                const sr = await mgmtApi(defOpts, "GET", `projects/${encodeURIComponent(pj.name)}/sessions`);
                const sp = sr.data?.data ?? sr.data;
                if (Array.isArray(sp)) all.push(...sp);
                else if (Array.isArray(sp?.sessions)) all.push(...sp.sessions);
              } catch { /* per-project isolation */ }
            }
            return all;
          } catch { return []; }
        };
        const snipe = (t: string, n = 80) => {
          const s = String(t || "");
          return s.length > n ? s.slice(0, n) + "…" : s;
        };

        return [
          {
            name: "aiti-im-list",
            label: "aiti-im-list",
            description: "列出 IM 渠道/项目/活跃会话（cc-connect）。返回：进程状态（运行/pid/版本）、项目清单（agent 类型/平台/会话数）、活跃会话（project/platform/session_key/active/chat_name/history_count/last_message 摘要）。发消息（aiti-im-send）前先用它拿到 session_key。",
            parameters: { type: "object", properties: {}, },
            async execute() {
              try {
                const st = await m.probe(defOpts);
                const sessions = await fetchSessions();
                return JSON.stringify({
                  ok: true,
                  process: { running: st.running, pid: st.pid, version: st.version, port9820: st.port9820, sockAlive: st.sockAlive },
                  projects: (st.cfg?.projects || []).map((x: any) => ({ name: x.name, agent: x.agentType, platforms: (x.platforms || []).map((y: any) => y.type), work_dir: x.agentOptions?.work_dir || null })),
                  sessions: sessions.map((s: any) => ({
                    project: s.project || null,
                    platform: s.platform || "im",
                    session_key: s.session_key || s.id || null,
                    active: !!s.active,
                    chat_name: s.chat_name || null,
                    history_count: s.history_count ?? null,
                    last_message: s.last_message ? snipe(typeof s.last_message === "string" ? s.last_message : s.last_message.content) : null,
                  })),
                  hint: sessions.length ? "用 aiti-im-send 发消息（project + session_key）" : "无活跃会话：在钉钉/飞书等给机器人发消息激活后，再 aiti-im-list 查看",
                });
              } catch (e: any) { return JSON.stringify({ ok: false, error: e.message }); }
            },
          },
          {
            name: "aiti-im-send",
            label: "aiti-im-send",
            description: "经 cc-connect 向 IM 渠道（钉钉/飞书/微信…）发文本或文件，并写消息日志。参数：project=项目名（必填）、message=要发的文本（必填）；session_key=会话 key（可选——不填则自动取该项目第一个活跃会话）；filePath=本地文件绝对路径（可选，发文件）。调用前可用 aiti-im-list 拿 session_key。",
            parameters: {
              type: "object",
              properties: {
                project: { type: "string", description: "cc-connect 项目名（如 autoai/justdb，aiti-im-list 可查）" },
                session_key: { type: "string", description: "会话 key（格式 dingtalk:d:<cid>:<staffId>；不填则自动取该项目第一个活跃会话）" },
                message: { type: "string", description: "要发送的文本内容" },
                filePath: { type: "string", description: "可选：要发送的本地文件绝对路径（发文件时用）" },
              },
              required: ["project", "message"],
            },
            async execute(args: any, _signal?: any) {
              const project = String(args.project || "");
              const message = String(args.message || "");
              const filePath = args.filePath ? String(args.filePath) : undefined;
              let sessionKey = args.session_key ? String(args.session_key) : "";
              try {
                if (!project || !message) return JSON.stringify({ ok: false, error: "需要 project + message" });
                // session_key not given → auto-pick the project's first live session
                if (!sessionKey) {
                  const sessions = await fetchSessions();
                  const hit = sessions.find((s: any) => s.project === project) || sessions[0];
                  if (hit && hit.session_key) {
                    sessionKey = hit.session_key;
                  } else {
                    return JSON.stringify({ ok: false, error: "无活跃会话可自动选择，请先用 aiti-im-list 拿 session_key" });
                  }
                }
                let result: any;
                let ok: boolean;
                let via: string;
                if (filePath) {
                  // mgmt send is text-only — attachments keep the socket/TCP channel
                  result = await m.sendMessage({ project, sessionKey: sessionKey, message, filePath, sock: defOpts.sock, tcpAddr: defApiAddr });
                  ok = result.data && (result.data as any).status === "ok";
                  via = "api-file";
                } else {
                  const r = await mgmtApi(defOpts, "POST", `projects/${encodeURIComponent(project)}/send`, { session_key: sessionKey, message }, 60000);
                  ok = r.status >= 200 && r.status < 300;
                  result = r;
                  via = "mgmt";
                }
                m.writeMsgLog(mOpts, { project, session_key: sessionKey, message, file: filePath || null, result: ok ? "ok" : "error", detail: result });
                return JSON.stringify({ ok, project, session_key: sessionKey, file: filePath || null, via, detail: result.data ?? result, logged: true });
              } catch (e: any) {
                m.writeMsgLog(mOpts, { project, session_key: sessionKey || "", message, file: filePath || null, result: "error", detail: { error: e.message } });
                return JSON.stringify({ ok: false, error: e.message });
              }
            },
          },
        ];
      },
    },
  },
};
