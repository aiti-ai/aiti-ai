/**
 * aiti-channels · config.toml 生成器（表单化配置界面的落点）
 *
 * 用户要求：不手动改配置文件、不做前端文本编辑——面板用表单填，
 * 这里把结构化表单数据渲染成合法 cc-connect TOML 并落盘。
 * 结构对齐现有 ~/.config/cc-connect.toml（projects/agent/platforms/management/bridge/log）。
 */

export type PlatformForm = {
  type: string;
  /** 泛化字段：按 platform-schema 的键名任意填（renderConfig 输出非空键值对） */
  fields?: Record<string, string>;
  // ↓ 旧平铺字段（兼容既有调用；renderConfig 会合入 fields）
  client_id?: string;
  client_secret?: string;
  agent_id?: string | number;
  bot_name?: string;
};

export type ProjectForm = {
  name: string;
  agent?: string;      // claudecode / codex / cursor / gemini / qoder / opencode / piweb
  work_dir?: string;
  mode?: string;       // agent 运行模式（default / full_auto 等）
  model?: string;      // agent 模型（CLI agents 读 opts["model"]；piweb 走 per-cwd 偏好）
  /**
   * agent=piweb 专用：true = 原生 type=piweb（cc-connect 内建 ACP client 直连
   * Unix socket，无连接器进程；需 cc-connect 支持该 agent type 的版本）。
   * 缺省/false = 兜底 type=acp + 薄连接器（不改 cc-connect 任何文件的旧路径）。
   * 两路径语义等价，见 docs/cc-connect-piweb-agent-plan.md §3.2/§3.3.3。
   */
  piwebNative?: boolean;
  platforms: PlatformForm[];
  /** per-project display override (IM 输出降噪：compact/quiet + 关工具过程卡) */
  display?: { mode?: "full" | "compact" | "quiet"; tool_messages?: boolean; thinking_messages?: boolean };
};

export type ConfigForm = {
  dataDir: string;
  language?: string;
  logLevel?: string;
  /** cc-connect api_addr patch: TCP listen addr for the internal API server
   *  (e.g. "127.0.0.1:9375") — the reachable transport on Windows. Empty = unix socket. */
  apiAddr?: string;
  management?: { enabled: boolean; port: number; token?: string };
  bridge?: { enabled: boolean; port: number; token?: string };
  projects: ProjectForm[];
  /** 全局 [display]：IM 输出格式（full/compact/quiet + 工具/思考过程开关） */
  display?: { mode?: "full" | "compact" | "quiet"; tool_messages?: boolean; thinking_messages?: boolean };
  /** Required for agent=piweb: connector bin + ACP socket paths (from acp-server).
   *  socketPath = primary endpoint — tcp://127.0.0.1:<port> when TCP is on
   *  (Windows native chain), else the legacy pipe/unix path;
   *  connectorSocket = legacy pipe/unix path always (the connector is a plain
   *  Node client and dials whatever path it is given). */
  acp?: { connector: string; socketPath: string; connectorSocket?: string };
};

const tq = (s?: string | number) => (s === undefined || s === "" ? "" : JSON.stringify(String(s)));
const has = (s?: string) => s !== undefined && s !== "";

/** 渲染为 TOML 文本（合法 cc-connect config）。 */
export function renderConfig(form: ConfigForm): string {
  const L: string[] = [];
  L.push(`data_dir = ${tq(form.dataDir || "")}`);
  if (has(form.apiAddr)) L.push(`api_addr = ${tq(form.apiAddr)}`); // cc-connect api_addr patch：TCP 传输（Windows 可达）
  if (form.display && (has(form.display.mode) || form.display.tool_messages !== undefined || form.display.thinking_messages !== undefined)) {
    L.push("");
    L.push("[display]");
    if (has(form.display.mode)) L.push(`mode = ${tq(form.display.mode)}`);
    if (form.display.tool_messages !== undefined) L.push(`tool_messages = ${form.display.tool_messages}`);
    if (form.display.thinking_messages !== undefined) L.push(`thinking_messages = ${form.display.thinking_messages}`);
  }
  L.push(`language = ${tq(form.language || "zh")}`);
  L.push("");
  // AITI 统一行为：外部 agent 新启动即带 aiti MCP 工具直连浏览器桥——
  // 各 agent 的 MCP 配置由 aiti shim 自注册（core autoRegisterAitiShim / aiti-mcp-register.mjs）；
  // 本进程（cc-connect）环境需带 AITI_BRIDGE_URL（如 http://127.0.0.1:8777），agent 子进程继承后即连对桥。
  L.push(`# AITI: set env AITI_BRIDGE_URL (e.g. http://127.0.0.1:8777) on this service so agent child processes connect the browser bridge.`);
  L.push("");

  for (const p of form.projects || []) {
    L.push("[[projects]]");
    L.push(`  name = ${tq(p.name)}`);
    L.push("  [projects.agent]");
    if (p.agent === "piweb") {
      if (!form.acp?.connector || !form.acp?.socketPath) throw new Error("agent=piweb 需要 acp.connector / acp.socketPath");
      if (p.piwebNative) {
        // native path: the cc-connect built-in ACP client dials the pi-web ACP
        // endpoint directly — unix socket on POSIX, tcp://127.0.0.1:<port> on
        // Windows (parsed by cc-connect piweb.go) — no subprocess in the chain;
        // display_name still tags AITI so IM users can tell the agent apart
        L.push(`    type = "piweb"`);
        L.push("    [projects.agent.options]");
        if (has(p.work_dir)) L.push(`      work_dir = ${tq(p.work_dir)}`);
        L.push(`      socket = ${tq(form.acp.socketPath)}`);
        L.push(`      display_name = "AITI Agent"`);
      } else {
        // fallback path: stock type=acp + our thin connector; the real agent
        // (the pi-web session) lives inside the pi-web process, owned by aiti
        // (zero cc-connect file changes); the connector is Node-side so it
        // keeps dialing the legacy pipe/unix path
        L.push(`    type = "acp"`);
        L.push("    [projects.agent.options]");
        if (has(p.work_dir)) L.push(`      work_dir = ${tq(p.work_dir)}`);
        L.push(`      command = "node"`);
        L.push(`      args = [${tq(form.acp.connector)}, "--socket", ${tq(form.acp.connectorSocket || form.acp.socketPath)}]`);
        L.push(`      display_name = "AITI Agent"`);
      }
    } else {
      L.push(`    type = ${tq(p.agent || "claudecode")}`);
      L.push("    [projects.agent.options]");
      if (has(p.mode)) L.push(`      mode = ${tq(p.mode)}`);
      if (has(p.model)) L.push(`      model = ${tq(p.model)}`);
      if (has(p.work_dir)) L.push(`      work_dir = ${tq(p.work_dir)}`);
    }
    if (p.display) {
      L.push("");
      L.push("  [projects.display]");
      if (has(p.display.mode)) L.push(`  mode = ${tq(p.display.mode)}`);
      if (p.display.tool_messages !== undefined) L.push(`  tool_messages = ${p.display.tool_messages}`);
      if (p.display.thinking_messages !== undefined) L.push(`  thinking_messages = ${p.display.thinking_messages}`);
    }
    for (const pl of p.platforms || []) {
      // 泛化：fields record（schema 驱动）+ 旧平铺字段合并；非空键值都写出
      const fields: Record<string, string> = { ...(pl.fields || {}) };
      for (const [k, v] of Object.entries(pl as Record<string, unknown>)) {
        if (k === "type" || k === "fields") continue;
        if (v !== undefined && v !== null && String(v) !== "" && !(k in fields)) fields[k] = String(v);
      }
      L.push("");
      L.push("  [[projects.platforms]]");
      L.push(`    type = ${tq(pl.type)}`);
      L.push("    [projects.platforms.options]");
      for (const [k, v] of Object.entries(fields)) {
        if (!has(v)) continue;
        L.push(`      ${k} = ${tq(v)}`);
      }
    }
    L.push("");
  }

  if (form.management) {
    L.push("[management]");
    L.push(`enabled = ${form.management.enabled}`);
    L.push(`port = ${form.management.port}`);
    if (has(form.management.token)) L.push(`token = ${tq(form.management.token)}`);
    L.push("");
  }
  if (form.bridge) {
    L.push("[bridge]");
    L.push(`enabled = ${form.bridge.enabled}`);
    L.push(`port = ${form.bridge.port}`);
    if (has(form.bridge.token)) L.push(`token = ${tq(form.bridge.token)}`);
    L.push(`path = "/bridge/ws"`);
    L.push("");
  }
  if (has(form.logLevel)) {
    L.push("[log]");
    L.push(`level = ${tq(form.logLevel)}`);
    L.push("");
  }
  return L.join("\n");
}
