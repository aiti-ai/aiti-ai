import { agentDir } from "@aiti-ai/ext-shared/paths";
/**
 * aiti-subagents —— 子代理扩展（pi-subagents 的 pi-web 适配版）
 *
 * 能力：
 *   - aiti_subagent 工具：委托任务给专用子代理（scout/worker/reviewer/oracle 等）
 *   - 进程内子代理会话：复用 pi-web SDK createAgentSessionFromServices，零 spawn 零配置
 *   - Fleet 监控面板：Web UI 版（替代原版 TUI FleetView），实时查看所有子代理状态
 *   - 子代理检查器：查看运行详情/日志/工具调用/输出
 *   - 自检 doctor：诊断 agent 定义/模型/权限
 *   - 工作流模板：implement / review-loop / parallel-review 等
 *
 * agent 扩展点（方案 M 模式）：server.agent.agentTools() → SDK customTools 进程内注入
 */
// pi-web 扩展系统不自动解析 npm 依赖（typebox/@earendil-works/*），
// 因此使用纯 JSON Schema 定义工具参数，ToolDefinition 类型用内联接口。
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createConnection } = require("node:net");

// 引擎：fork（上游 @aiti-ai/pi-subagents spawn 子代理）为唯一引擎。
// legacy 自研进程内引擎已退役（aiti-subagents-fork-upstream-core-plan §1.2）：
// subagent 工具由 pi packages 的上游扩展提供，本扩展只做 Fleet 观测 + Agent 管理 + 桥控制。
const ENGINE = "fork";

// ── fork Fleet 性能层：跨 reload 缓存（transcript 解析按 mtime+size 失效）──
// transcript 大文件（MB 级）逐行 parse 会阻塞事件循环 50-200ms；详情/列表反复
// 打开时按 (mtimeMs,size) 命中缓存直接返回，运行中文件增长自动失效重析。
const gStore = globalThis as Record<string, unknown>;
const fleetCache = (gStore.__aitiSubagentFleetCache ??= { toolCalls: new Map<string, { mtimeMs: number; size: number; calls: { tool: string; args: string; timestamp?: number }[] }>() }) as { toolCalls: Map<string, { mtimeMs: number; size: number; calls: { tool: string; args: string; timestamp?: number }[] }> };

// ── fork 跨会话控制（内联，避免 jiti 子模块缓存；协议照抄上游 control-channel.ts @0.58.0）──
function findAsyncDirInline(runId) {
  if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) return null;
  const tmp = require("node:os").tmpdir();
  let scopes = [];
  try { scopes = fs.readdirSync(tmp).filter((n) => n.startsWith("pi-subagents-")); } catch { return null; }
  for (const scope of scopes) {
    const dir = path.join(tmp, scope, "async-subagent-runs", runId);
    try { if (fs.statSync(path.join(dir, "status.json")).isFile()) return dir; } catch { /* 下一 scope */ }
  }
  return null;
}
function requestStopInline(runId, reason) {
  const asyncDir = findAsyncDirInline(runId);
  if (!asyncDir) return { ok: false, error: `找不到 run ${runId} 的上游 async 目录（可能已完成或被清理）` };
  const ts = Date.now();
  const inbox = path.join(asyncDir, "control", "stop-requests");
  fs.mkdirSync(inbox, { recursive: true });
  const file = path.join(inbox, `${String(ts).padStart(13, "0")}-${randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify({ type: "stop", ts, source: "aiti-subagents-fleet", reason: String(reason || "fleet panel stop") }));
  return { ok: true, file };
}

// ── fork Fleet 详情聚合（内联；依赖 jiti 子模块缓存规避，同上）──
function agentDirInline() {
  return agentDir();
}
function readRegistryInline() {
  try {
    const regFile = process.env.PI_BRIDGE_REGISTRY || path.join(agentDirInline(), "bridge-registry.json");
    const raw = JSON.parse(fs.readFileSync(regFile, "utf8"));
    const out = {};
    for (const [key, entry] of Object.entries(raw || {})) {
      const pid = Number((entry as { pid?: number } | null)?.pid);
      let alive = true;
      if (Number.isFinite(pid) && pid > 0) { try { process.kill(pid, 0); } catch { alive = false; } }
      if (alive) out[key] = entry;
    }
    return out;
  } catch { return {}; }
}
function sessionFileForRunInline(registry, runId) {
  // ① childSessionUuid 直匹配（registry key 形如 .../<childSessionUuid>/run-0/session.jsonl）
  for (const key of Object.keys(registry)) {
    if (key.includes(`/${runId}/run-`)) return key;
  }
  // ② async runId → 扫 async run 目录的 status.sessionFile（= registry key）反查
  const tmp = require("node:os").tmpdir();
  try {
    for (const scope of fs.readdirSync(tmp)) {
      if (!scope.startsWith("pi-subagents-")) continue;
      const sf = path.join(tmp, scope, "async-subagent-runs", runId, "status.json");
      try {
        const st = JSON.parse(fs.readFileSync(sf, "utf8"));
        if (st.sessionFile && registry[st.sessionFile]) return st.sessionFile;
      } catch { /* 下一 scope */ }
    }
  } catch { /* ignore */ }
  return "";
}
function readFirstInline(filePath, limit) {
  try { return fs.readFileSync(filePath, "utf8").slice(0, limit).replace(/\s+/g, " ").trim(); } catch { return ""; }
}

// 首条非 < 开头的 user 文本（带进程内缓存；父会话标题/子代理真实任务文本共用）
const firstUserTextCacheInline = new Map<string, string>();
function firstUserTextInline(file: string, limit = 400): string {
  let full = firstUserTextCacheInline.get(file);
  if (full === undefined) {
    full = "";
    try {
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const d = JSON.parse(line);
          const m = d.message || d;
          if ((m.role ?? d.role) !== "user") continue;
          const c = m.content ?? d.content;
          const text = typeof c === "string" ? c : Array.isArray(c)
            ? c.map((x: { text?: string }) => (x && typeof x === "object" && x.text) || "").join("")
            : (d.text || "");
          if (text && !text.startsWith("<")) { full = String(text).replace(/\s+/g, " ").trim(); break; }
        } catch { /* 行损坏跳过 */ }
      }
    } catch { /* 文件不可读 */ }
    firstUserTextCacheInline.set(file, full);
  }
  return full.slice(0, limit);
}

// 运行中发现子会话文件（status.json.sessionFile 完成时才回填）：扫父会话目录三种布局
// （forks/<ts>_<uuid>.jsonl、<uuid>/run-*/session.jsonl、workflow 的 <uuid>/<runId>/run-*/session.jsonl），
// 取 startedAt 之后最新修改者。runId 非空时目录名精确命中优先——并行 workflow runs 共享父目录，
// 「取最新」会把多个活跃 run 解析到同一个文件。
function findChildSessionFileInline(parentSessionFile: string, startedAt = 0, runId = ""): string {
  try {
    const dir = path.dirname(parentSessionFile);
    let best = "", bestM = 0;
    let exact = ""; // 目录名 === runId 的精确命中（优先于 mtime 最新）
    const consider = (f: string, isExact = false) => {
      try {
        const st = fs.statSync(f);
        if (!st.isFile() || st.size === 0) return;
        if (startedAt && st.mtimeMs < startedAt - 5000) return;
        if (isExact) { if (!exact) exact = f; return; }
        if (st.mtimeMs > bestM) { bestM = st.mtimeMs; best = f; }
      } catch { /* skip */ }
    };
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
        if (!fs.statSync(full).isDirectory()) continue;
        if (name === "forks") {
          for (const f of fs.readdirSync(full)) if (f.endsWith(".jsonl")) consider(path.join(full, f));
        } else {
          for (const sub of fs.readdirSync(full)) {
            if (sub === "run-0" || /^run-\d+$/.test(sub)) consider(path.join(full, sub, "session.jsonl"));
            else {
              // Workflow children add a run-id layer: <parentDirName>/<workflowRunId>/run-N/session.jsonl
              let deep;
              try { deep = fs.readdirSync(path.join(full, sub)); } catch { continue; }
              for (const runDir of deep) {
                if (runDir === "run-0" || /^run-\d+$/.test(runDir)) consider(path.join(full, sub, runDir, "session.jsonl"));
                else {
                  // 三层形态：<parentDirName>/<runId>/run-N（本函数被传 runId 时精确锁定）
                  if (runId && sub === runId) {
                    let deep2;
                    try { deep2 = fs.readdirSync(path.join(full, sub, runDir)); } catch { continue; }
                    for (const r2 of deep2) {
                      if (r2 === "run-0" || /^run-\d+$/.test(r2)) consider(path.join(full, sub, runDir, r2, "session.jsonl"), true);
                    }
                  }
                }
              }
            }
          }
        }
      } catch { /* skip */ }
    }
    return exact || best;
  } catch { return ""; }
}

// 父会话 transcript 里的 subagent tool_call（运行中行真实任务源：工件/子会话文件运行中均拿不到原文）
const parentSubagentCallsCache = new Map<string, { mtimeMs: number; size: number; calls: { agent: string; task: string }[] }>();
function parentSubagentCalls(file: string): { agent: string; task: string }[] {
  try {
    const st = fs.statSync(file);
    const cached = parentSubagentCallsCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.calls;
    const content = fs.readFileSync(file, "utf8");
    const capped = content.length > 8 * 1024 * 1024 ? content.slice(0, 8 * 1024 * 1024) : content;
    const calls: { agent: string; task: string }[] = [];
    for (const line of capped.split("\n")) {
      if (!line.includes("subagent")) continue;
      try {
        const e = JSON.parse(line);
        const m = e.message ?? e;
        if (m.role !== "assistant") continue;
        for (const c of Array.isArray(m.content) ? m.content : []) {
          if (c && c.type === "toolCall" && String(c.name || "").includes("subagent")) {
            const args = (c.arguments ?? c.input ?? {}) as Record<string, unknown>;
            const agent = String(args.agent ?? "");
            const task = String(args.task ?? args.prompt ?? "").replace(/\s+/g, " ").trim();
            if (agent && task) calls.push({ agent, task });
          }
        }
      } catch { /* 行损坏跳过 */ }
    }
    parentSubagentCallsCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, calls });
    return calls;
  } catch { return []; }
}

function requestSteerInline(runId, message) {
  const text = String(message || "").trim();
  if (!text) return { ok: false, error: "消息内容不能为空" };
  const asyncDir = findAsyncDirInline(runId);
  if (!asyncDir) return { ok: false, error: `找不到 run ${runId} 的上游 async 目录` };
  if (fs.existsSync(path.join(asyncDir, "control", "steer-inbox-closed.json"))) {
    return { ok: false, error: "该 run 已结束，不再接受新消息" };
  }
  const ts = Date.now();
  const requestId = randomUUID();
  const inbox = path.join(asyncDir, "control", "steer-requests");
  fs.mkdirSync(inbox, { recursive: true });
  const file = path.join(inbox, `${String(ts).padStart(13, "0")}-${Buffer.from(requestId).toString("base64url")}.json`);
  fs.writeFileSync(file, JSON.stringify({ type: "steer", id: requestId, ts, message: text, source: "aiti-subagents-fleet" }));
  return { ok: true, file };
}

// ── /web 桥客户端（aiti-attach-agent 的 headless 桥 socket，双向 RPC）──────────
// 子代理运行中时 bridge-registry 登记其 socket；pi-web 进程直接连上发命令
//（get_state/get_messages/steer/prompt/abort），即回执。比 control inbox 文件投递
// 快且有回执；文件协议保留为回退。
function readBridgeSocket(runId) {
  const reg = readRegistryInline();
  const sessionFile = sessionFileForRunInline(reg, runId);
  if (!sessionFile) return null;
  const entry = reg[sessionFile];
  return entry && entry.socket ? { socket: entry.socket, sessionFile } : null;
}

/** 短连接桥请求：发一帧命令，收首个匹配 id 的 response（默认 1.5s 超时）。 */
function bridgeRequest(socketPath, type, params = {}, timeoutMs = 1500): Promise<any> {
  return new Promise((resolve) => {
    const id = randomUUID();
    let buf = "";
    let done = false;
    const s = createConnection({ path: socketPath });
    const finish = (result) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    s.setTimeout(timeoutMs);
    s.on("connect", () => {
      s.write(JSON.stringify({ id, type, ...params }) + "\n");
    });
    s.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        try {
          const frame = JSON.parse(line);
          if (frame.id === id && frame.type === "response") {
            finish(frame.success ? { ok: true, data: frame.data } : { ok: false, error: String(frame.error || "bridge command failed") });
            return;
          }
          // 其它帧（广播事件/他人响应）忽略
        } catch { /* 非完整/非 JSON 行忽略 */ }
      }
    });
    s.on("timeout", () => finish({ ok: false, error: "bridge 超时" }));
    s.on("error", (e) => { console.error("[aiti-subagents] bridge socket error:", e); finish({ ok: false, error: "bridge 连接失败" }); });
    s.on("close", () => finish({ ok: false, error: "bridge 连接关闭" }));
  });
}

/** 桥优先控制：bridge 即时命令（带回执），失败回退 control inbox 文件投递（错误透传）。 */
async function controlRun(runId, action, message) {
  const target = readBridgeSocket(runId);
  let bridgeError = null;
  if (target) {
    const cmd = action === "prompt" ? "prompt" : action === "steer" ? "steer" : action;
    if (cmd === "abort" || cmd === "steer" || cmd === "prompt") {
      const r = await bridgeRequest(target.socket, cmd, cmd === "abort" ? {} : { text: String(message || "") }, action === "abort" ? 2500 : 1800);
      if (r.ok) return { ...r, via: "bridge" };
      bridgeError = r.error;
      // abort 后子代理进程可能立即退出导致 socket close 先于回执——验证 registry 清理即视为已生效
      if (cmd === "abort" && !readBridgeSocket(runId)) {
        return { ok: true, via: "bridge", assumed: true, note: "abort 后子代理退出（socket 已清理），视为已生效" };
      }
    }
  }
  // 回退：文件投递。asyncDir 解析顺序：async id 直查 → 经 registry sessionFile 反查
  let asyncDir = findAsyncDirInline(runId);
  if (!asyncDir && target) {
    const tmp = require("node:os").tmpdir();
    try {
      for (const scope of fs.readdirSync(tmp)) {
        if (!scope.startsWith("pi-subagents-")) continue;
        const cand = path.join(tmp, scope, "async-subagent-runs");
        for (const rid of fs.readdirSync(cand)) {
          try {
            const st = JSON.parse(fs.readFileSync(path.join(cand, rid, "status.json"), "utf8"));
            if (st.sessionFile === target.sessionFile) { asyncDir = path.join(cand, rid); break; }
          } catch { /* 下一 run */ }
        }
        if (asyncDir) break;
      }
    } catch { /* ignore */ }
  }
  if (!asyncDir) {
    return { ok: false, via: "none", error: `无可用控制通道${bridgeError ? `（bridge: ${bridgeError}）` : "（bridge 未登记且 async 目录未找到）"}` };
  }
  const inbox = path.join(asyncDir, "control", action === "abort" ? "stop-requests" : "steer-requests");
  fs.mkdirSync(inbox, { recursive: true });
  const ts = Date.now();
  const payload = action === "abort"
    ? { type: "stop", ts, source: "aiti-subagents-fleet", reason: "fleet panel abort（bridge 不可达，回退 control inbox）" }
    : { type: "steer", id: randomUUID(), ts, message: String(message || "").trim(), source: "aiti-subagents-fleet" };
  const file = path.join(inbox, action === "abort"
    ? `${String(ts).padStart(13, "0")}-${randomUUID()}.json`
    : `${String(ts).padStart(13, "0")}-${Buffer.from(payload.id).toString("base64url")}.json`);
  fs.writeFileSync(file, JSON.stringify(payload));
  return { ok: true, via: "inbox", file };
}

/** live 增强：bridge 实时状态 + 最近消息尾部（短连接、超时保护，失败不阻塞详情）。 */
async function bridgeLiveView(runId) {
  const target = readBridgeSocket(runId);
  if (!target) return { attached: false };
  const state = await bridgeRequest(target.socket, "get_state", {}, 1200);
  if (!state.ok) return { attached: false, error: state.error };
  const view: any = { attached: true, state: state.data };
  const msgs = await bridgeRequest(target.socket, "get_messages", {}, 1500);
  if (msgs.ok && Array.isArray(msgs.data?.messages)) {
    view.recentMessages = msgs.data.messages.slice(-4).map((m) => ({
      role: String(m.role ?? "?"),
      text: Array.isArray(m.content)
        ? m.content.filter((c) => c.type === "text").map((c) => String(c.text ?? "")).join(" ").slice(0, 240)
        : String(m.content ?? "").slice(0, 240),
    })).filter((m) => m.text);
  }
  return view;
}

function getRunDetailInline(runId, knownArtifactDir) {
  if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) return null;
  const asyncDir = findAsyncDirInline(runId);
  const registry = readRegistryInline();
  const sessionFile = sessionFileForRunInline(registry, runId);
  let status = null;
  if (asyncDir) {
    try { status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")); } catch { /* 无 status */ }
  }
  // 工件（完成态补充：task/output；运行中 fallback：input/transcript 已实时可读）
  let task = "", output = "", metaAgent = "", inputPath = null;
  let runningTranscript = ""; // 运行中 meta 未落盘时的 transcript 兜底（工具调用列表不空窗）
  let artDirKnown = typeof knownArtifactDir === "string" ? knownArtifactDir : "";
  try {
    const sessionsRoot = path.join(agentDirInline(), "sessions");
    for (const cwdDir of fs.readdirSync(knownArtifactDir ? path.dirname(knownArtifactDir) : sessionsRoot)) {
      const artDir = knownArtifactDir || path.join(sessionsRoot, cwdDir, "subagent-artifacts");
      let files = [];
      try { files = fs.readdirSync(artDir); } catch { continue; }
      const metaF = files.find((f) => f.startsWith(runId) && f.endsWith("_meta.json"));
      if (!metaF) {
        // 运行中：input/transcript 先于 meta 落盘 —— 任务文本与工具调用可实时取
        const rInput = files.find((f) => f.startsWith(runId) && f.endsWith("_input.md"));
        const rTrans = files.find((f) => f.startsWith(runId) && f.endsWith("_transcript.jsonl"));
        if (rInput || rTrans) {
          artDirKnown = artDir;
          if (!task && rInput) task = readFirstInline(path.join(artDir, rInput), 2000);
          if (!inputPath && rInput) inputPath = path.join(artDir, rInput);
          if (!runningTranscript && rTrans) runningTranscript = path.join(artDir, rTrans);
        }
        continue;
      }
      artDirKnown = artDir;
      const base = metaF.replace(/_meta\.json$/, "");
      try { metaAgent = String(JSON.parse(fs.readFileSync(path.join(artDir, metaF), "utf8")).agent || ""); } catch {}
      task = readFirstInline(path.join(artDir, `${base}_input.md`), 2000);
      inputPath = path.join(artDir, `${base}_input.md`);
      try { output = fs.readFileSync(path.join(artDir, `${base}_output.md`), "utf8").slice(0, 8000); } catch {}
      break;
    }
  } catch { /* 工件扫描失败不阻断 */ }
  // 工具级调用列表：优先 meta.transcriptPath（runId 精确对应），回退 status.sessionFile
  let toolCalls = [];
  let toolCallSource = "";
  try {
    let transcriptPath = "";
    if (artDirKnown) {
      // 复用工件扫描结果，不再二次全扫
      let metaF2 = null;
      try { metaF2 = fs.readdirSync(artDirKnown).find((f) => f.startsWith(runId) && f.endsWith("_meta.json")); } catch {}
      if (metaF2) {
        try { transcriptPath = String(JSON.parse(fs.readFileSync(path.join(artDirKnown, metaF2), "utf8")).transcriptPath || ""); } catch {}
        if (!transcriptPath) transcriptPath = path.join(artDirKnown, metaF2.replace("_meta.json", "_transcript.jsonl"));
      }
    }
    if (!transcriptPath && status?.sessionFile) transcriptPath = String(status.sessionFile);
    if (!transcriptPath && runningTranscript) transcriptPath = runningTranscript; // 运行中兜底（status.sessionFile 完成时才回填）
    if (!transcriptPath && sessionFile) transcriptPath = sessionFile;
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      toolCallSource = transcriptPath;
      // 解析缓存（mtime+size 失效）：大 transcript 逐行 parse 阻塞事件循环，
      // 详情反复打开命中缓存；运行中文件增长自动失效重析。
      const st = fs.statSync(transcriptPath);
      const cached = fleetCache.toolCalls.get(transcriptPath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        toolCalls = cached.calls;
      } else {
        const content = fs.readFileSync(transcriptPath, "utf8");
        const capped = content.length > 4 * 1024 * 1024 ? content.slice(0, 4 * 1024 * 1024) : content;
        const calls = [];
        for (const line of capped.split("\n")) {
          if (!line.includes("toolCall")) continue;
          try {
            const e = JSON.parse(line);
            const m = e.message ?? e;
            if (m.role !== "assistant") continue;
            for (const c of Array.isArray(m.content) ? m.content : []) {
              if (c && c.type === "toolCall") {
                calls.push({
                  tool: String(c.name ?? c.toolName ?? "unknown"),
                  args: String(JSON.stringify(c.arguments ?? {})).slice(0, 200),
                  timestamp: Number(e.ts ?? 0) || undefined,
                });
              }
            }
          } catch { /* 行损坏忽略 */ }
        }
        fleetCache.toolCalls.set(transcriptPath, { mtimeMs: st.mtimeMs, size: st.size, calls });
        if (fleetCache.toolCalls.size > 200) {
          const firstKey = fleetCache.toolCalls.keys().next().value;
          if (firstKey) fleetCache.toolCalls.delete(firstKey);
        }
        toolCalls = calls;
      }
    }
  } catch { /* 工具提取失败不阻断详情 */ }
  // 工件任务文本被上游设计性脱敏 → ①父会话 subagent tool_call 原始 task ②子会话文件首条 user 消息
  if (!task || task.includes("[prompt redacted]")) {
    const selfAgent = metaAgent || String(status?.steps?.[0]?.agent || "");
    if (status?.sessionId && selfAgent) {
      const calls = parentSubagentCalls(String(status.sessionId));
      const match = [...calls].reverse().find((c) => c.agent === selfAgent);
      if (match) task = match.task.slice(0, 400);
    }
    if ((!task || task.includes("[prompt redacted]")) && status?.sessionFile) {
      const t = firstUserTextInline(String(status.sessionFile), 400);
      if (t) task = t;
    }
  }

  // run 报告 markdown（上游现成的人类可读全文）
  let logMarkdown = "";
  if (asyncDir) {
    try {
      const logF = fs.readdirSync(asyncDir).find((f) => f === `subagent-log-${runId}.md` || (f.startsWith("subagent-log-") && f.endsWith(".md")));
      if (logF) logMarkdown = fs.readFileSync(path.join(asyncDir, logF), "utf8").slice(0, 16384);
    } catch { /* 无日志 */ }
  }
  const live = Boolean(sessionFile);
  const pid = status ? Number(status.pid) : undefined;
  const pidAlive = pid ? (function () { try { process.kill(pid, 0); return true; } catch { return false; } })() : false;
  return {
    id: runId,
    agent: metaAgent || String(status?.steps?.[0]?.agent || "unknown"),
    parentSessionFile: String(status?.sessionId ?? ""),
    // 子代理自己的会话文件：优先 status.sessionFile（完成时回填）→ steps[0].sessionFile（运行中就有，且是本 run 精确路径——并行 workflow runs 共享父目录，
    // glob 克底「取最新」会把多个并行 run 解析到同一个最活跃文件）→ 父目录 glob 克底（单模式/旧工件形态）。
    childSessionFile: String(status?.sessionFile ?? "")
      || String((Array.isArray(status?.steps) ? (status.steps as Array<{ sessionFile?: string }>)[0]?.sessionFile : "") ?? "")
      || (status?.sessionId ? findChildSessionFileInline(String(status.sessionId), Number(status?.startedAt) || 0, String(status?.runId ?? "")) : ""),
    cwd: String(status?.cwd ?? ""),
    durationMs: (() => {
      if (!status?.startedAt) return undefined;
      const start = Number(status.startedAt);
      const end = Number(status.endedAt || 0);
      if (end > start) return end - start;
      return live ? Date.now() - start : undefined;
    })(),
    state: String(status?.state ?? (live ? "running" : "unknown")),
    mode: String(status?.mode ?? ""),
    live,
    pid,
    pidAlive,
    startedAt: status?.startedAt,
    endedAt: status?.endedAt,
    deadlineAt: status?.deadlineAt,
    totalTokens: status?.totalTokens,
    totalCost: status?.totalCost,
    turnCount: status?.turnCount,
    toolCount: status?.toolCount,
    steps: Array.isArray(status?.steps) ? status.steps.map((s) => ({ agent: s.agent, description: String(s.description || "").slice(0, 160), state: s.state })) : [],
    steering: status?.steering,
    toolCalls,
    toolCallSource,
    task,
    output,
    logMarkdown,
    sessionFile,
    asyncDir: asyncDir || undefined,
    engine: "fork",
  };
}




// upstream-fleet.js is loaded lazily through require (jiti submodule cache limit: edits to it
// do not survive a reload); one shared accessor for both server startup() and api().
const uf = () => require("./upstream-fleet.js");

export default {
  id: "aiti-subagents",
  name: "子代理（ai 委托 · 多 agent 协作）",
  icon: "icon.svg",
  client: "dist/aiti-subagents-client.mjs",

  // 引擎：上游 @aiti-ai/pi-subagents spawn 子代理（subagent 工具由 pi packages 提供，
  // 扩展只做 Fleet 观测与 agent/执行器管理）；旧自研进程内引擎已退役（57d62a7）。
  // 冲突插件声明：用户手工安装的原版 pi-subagents 与本扩展承载的 fork 引擎
  // 注册同名 subagent 工具（双注册冲突）——平台加载时禁用原版包。
  // fork（@aiti-ai/pi-subagents，scoped 名）不受此声明影响。
  conflicts: ["pi-subagents"],
  features: [],
  ui: {

		i18n: {
			"zh-CN": {
				"sub.open.label": "子代理",
				"sub.open.title": "子代理运行面板",
				"sub.fleetFull.label": "子代理 Fleet",
				"sub.fleet.label": "子代理 Fleet",
				" 存活": " 存活",
				" 已由 pi-web 后端 ": " 已由 pi-web 后端 ",
				" 已退出": " 已退出",
				" 未就绪": " 未就绪",
				" 接管（删除自定义可恢复 fork 直启）": " 接管（删除自定义可恢复 fork 直启）",
				"(无工具调用)": "(无工具调用)",
				"(无描述)": "(无描述)",
				"(无输出)": "(无输出)",
				"Agent 管理": "Agent 管理",
				"Agent": "Agent",
				"任务": "任务",
				"上下文": "上下文",
				"启动": "启动",
				"启动中…": "启动中…",
				"启动子代理": "启动子代理",
				"启动子代理（由你发起，父 AI 认领）": "启动子代理（由你发起，父 AI 认领）",
				"已启动子代理": "已启动子代理",
				"请填写任务": "请填写任务",
				"继承当前对话（fork）": "继承当前对话（fork）",
				"全新上下文（fresh）": "全新上下文（fresh）",
				"告诉子代理要做什么；它默认接着当前对话继续。": "告诉子代理要做什么；它默认接着当前对话继续。",
				"SSE 实时": "SSE 实时",
				"bridge 未连接（": "bridge 未连接（",
				"excludeTools 黑名单（逗号分隔，排除交互类等）": "excludeTools 黑名单（逗号分隔，排除交互类等）",
				"fork 引擎": "fork 引擎",
				"it.aiti-subagents-concurrency.label": "并发配置",
				"it.aiti-subagents-fleet.label": "子代理舰队",
				"it.aiti-subagents-inspector.label": "子代理检查器",
				"it.settings-agents-banner.label": "引擎横幅（设置页顶部，旧宿主兜底）",
				"it.settings-agents.label": "Agent 管理（设置页签接管）",
				"it.tasks.title": "任务",
				"pi-web 会话（": "pi-web 会话（",
				"pi-web 会话（RPC/ACP，可从前端 attach）": "pi-web 会话（RPC/ACP，可从前端 attach）",
				"pi-web 后端 ": "pi-web 后端 ",
				"pi（内置 RPC 会话）": "pi（内置 RPC 会话）",
				"run 已结束，不能发消息": "run 已结束，不能发消息",
				"sa.agentCount": "{n} agents (user-defined override built-ins; edits apply on save)",
				"sa.default": "Default",
				"sa.earlyRuns": "Early runs (parent unknown · around {time})",
				"sa.engineOnly": "The only engine (built-in subagents disabled); runs and agent management live in the fleet panel",
				"sa.engineTitle": "Subagent engine · pi-subagents",
				"sa.extCli": "External CLI",
				"sa.inspectorTitle": "Inspector{agent}",
				"sa.noTasks": "No tasks yet",
				"sa.recentDone": "Recent",
				"sa.runningCount": "{n} running",
				"sa.runningN": "Running {n}",
				"sa.steerLine": "steering: requested {requested} · delivered {delivered} · pending {pending}",
				"sa.subCount": "{n} subagents",
				"sa.tokensHead": "tokens",
				"sa.tokensTotal": " (total {total})",
				"sa.toolCalls": "tool calls {n}",
				"sa.totalRuns": "{n} runs total",
				"sa.turns": "turns {n}",
				"展开分组": "展开分组",
				"折叠分组": "折叠分组",
				"socket 不可达": "socket 不可达",
				"tools 白名单（逗号分隔，留空 = 全部系统工具）": "tools 白名单（逗号分隔，留空 = 全部系统工具）",
				"↩ 打开父会话": "↩ 打开父会话",
				"↻ 刷新": "↻ 刷新",
				"「": "「",
				"　当前：": "　当前：",
				"」请输入分钟数或 false": "」请输入分钟数或 false",
				"」请输入数字": "」请输入数字",
				"中止失败: ": "中止失败: ",
				"中止（/web 桥 abort 优先，回退 control inbox）": "中止（/web 桥 abort 优先，回退 control inbox）",
				"任务: ": "任务: ",
				"会话": "会话",
				"你是 ...": "你是 ...",
				"保存": "保存",
				"保存中…": "保存中…",
				"保存失败": "保存失败",
				"保持原样": "保持原样",
				"保持原样（": "保持原样（",
				"关闭": "关闭",
				"关闭编辑": "关闭编辑",
				"内置 agent 编辑保存后以同名覆盖（删除恢复默认）": "内置 agent 编辑保存后以同名覆盖（删除恢复默认）",
				"内置 pi": "内置 pi",
				"内置 pi 执行器": "内置 pi 执行器",
				"删除": "删除",
				"删除失败": "删除失败",
				"删除自定义（恢复默认）": "删除自定义（恢复默认）",
				"刷新": "刷新",
				"加载中...": "加载中...",
				"加载失败": "加载失败",
				"原始数据": "原始数据",
				"发消息:": "发消息:",
				"发送": "发送",
				"取消": "取消",
				"名称（字母/数字/下划线/连字符）": "名称（字母/数字/下划线/连字符）",
				"向运行中的子代理发消息…": "向运行中的子代理发消息…",
				"命令（留空按 adapter 默认：claude / codex / cursor-agent）": "命令（留空按 adapter 默认：claude / codex / cursor-agent）",
				"四层闸门：单 run 并发 → 单 run 累计 → 会话累计 → 跨 run 活跃顶层 async 数（唯一能拦跨 run 并发的闸门，2026-10-10 12 路并行事故漏配的维度）。留空=不改；↺=回退缺省。保存后对新启动的子代理立即生效，无需重启。": "四层闸门：单 run 并发 → 单 run 累计 → 会话累计 → 跨 run 活跃顶层 async 数（唯一能拦跨 run 并发的闸门，2026-10-10 12 路并行事故漏配的维度）。留空=不改；↺=回退缺省。保存后对新启动的子代理立即生效，无需重启。",
				"外部 CLI（Claude Code / Codex / Cursor）": "外部 CLI（Claude Code / Codex / Cursor）",
				"失败": "失败",
				"子代理会话": "子代理会话",
				"子代理将启动为真正的 pi-web 会话：出现在会话列表、可实时打开观察、可 steer。": "子代理将启动为真正的 pi-web 会话：出现在会话列表、可实时打开观察、可 steer。",
				"子代理并发配置": "子代理并发配置",
				"子代理检查器": "子代理检查器",
				"子代理舰队": "子代理舰队",
				"工具调用": "工具调用",
				"已保存（覆盖内置需同名）": "已保存（覆盖内置需同名）",
				"已保存，对新启动的子代理立即生效": "已保存，对新启动的子代理立即生效",
				"已删除": "已删除",
				"已删除自定义，恢复默认": "已删除自定义，恢复默认",
				"已打开": "已打开",
				"已投递": "已投递",
				"并发": "并发",
				"并发配置": "并发配置",
				"并发配置（单 run 并发 / 累计预算 / 跨 run 活跃顶层 async 数）": "并发配置（单 run 并发 / 累计预算 / 跨 run 活跃顶层 async 数）",
				"待投递 ": "待投递 ",
				"恢复缺省（删除该键）": "恢复缺省（删除该键）",
				"打开": "打开",
				"打开失败: ": "打开失败: ",
				"打开子代理会话（transcript 回看全过程）": "打开子代理会话（transcript 回看全过程）",
				"打开子代理消息窗口": "打开子代理消息窗口",
				"打开子代理舰队（运行总览 / 检查器 / Agent 管理）": "打开子代理舰队（运行总览 / 检查器 / Agent 管理）",
				"打开子代理舰队（运行总览 / 检查器 / 委派）": "打开子代理舰队（运行总览 / 检查器 / 委派）",
				"打开父会话": "打开父会话",
				"执行器（外部 CLI 或 pi-web 会话——决定 fork 用什么启动这个子代理）": "执行器（外部 CLI 或 pi-web 会话——决定 fork 用什么启动这个子代理）",
				"执行替换为 pi-web 后端 ": "执行替换为 pi-web 后端 ",
				"接管": "接管",
				"接管失败": "接管失败",
				"描述": "描述",
				"摘要": "摘要",
				"新建 Agent": "新建 Agent",
				"暂无子代理运行。\n在 AI 会话中调用 subagent 工具，或让模型使用 scout/worker/reviewer。": "暂无子代理运行。\n在 AI 会话中调用 subagent 工具，或让模型使用 scout/worker/reviewer。",
				"未在索引中找到": "未在索引中找到",
				"未知": "未知",
				"模型（可选，如 claude-haiku-4-5；留空继承父会话）": "模型（可选，如 claude-haiku-4-5；留空继承父会话）",
				"流式执行中": "流式执行中",
				"父会话": "父会话",
				"状态:": "状态:",
				"用量: ": "用量: ",
				"留空 = 继承父模型": "留空 = 继承父模型",
				"空闲": "空闲",
				"窗口": "窗口",
				"管理/自定义 agent 定义": "管理/自定义 agent 定义",
				"系统提示词（给子代理 LLM 的角色定义）": "系统提示词（给子代理 LLM 的角色定义）",
				"编辑": "编辑",
				"编辑 Agent · ": "编辑 Agent · ",
				"网络错误": "网络错误",
				"耗时: ": "耗时: ",
				"自定义": "自定义",
				"舰队": "舰队",
				"详情": "详情",
				"请先填入要修改的值（留空=不改）": "请先填入要修改的值（留空=不改）",
				"输出": "输出",
				"运行报告": "运行报告",
				"这个 agent 做什么": "这个 agent 做什么",
				"进行中": "进行中",
				"选择…": "选择…",
				"配置文件损坏，拒绝读写：": "配置文件损坏，拒绝读写：",
				"重新加载列表": "重新加载列表",
				"错误: ": "错误: ",
				"默认 不限": "默认 不限",
				"（": "（",
				"（fork 引擎无运行报告——run 未落盘或仍在进行）": "（fork 引擎无运行报告——run 未落盘或仍在进行）",
				"（runner pid ": "（runner pid ",
				"（同名覆盖，删除自定义即恢复 fork 直启）": "（同名覆盖，删除自定义即恢复 fork 直启）",
				"（无任务文本）": "（无任务文本）",
				"（稍后重试）": "（稍后重试）",
				"）": "）",
				"）——先手工修复后再试": "）——先手工修复后再试",
				"）——控制回退 control inbox 文件投递": "）——控制回退 control inbox 文件投递",
				"＋ 新建": "＋ 新建",
				"🟢 /web RPC 已连接 · ": "🟢 /web RPC 已连接 · ",
			},
			en: {
				"ext.displayName": "Subagents",
				" 存活": " alive",
				" 已由 pi-web 后端 ": " is now taken over by the pi-web backend ",
				" 已退出": " exited",
				" 未就绪": " is not ready",
				" 接管（删除自定义可恢复 fork 直启）": " (overrides the same-named one; deleting the custom restores direct fork)",
				"(无工具调用)": "(no tool calls)",
				"(无描述)": "(no description)",
				"(无输出)": "(no output)",
				"Agent 管理": "Agent management",
				"Agent": "Agent",
				"任务": "Task",
				"上下文": "Context",
				"启动": "Launch",
				"启动中…": "Launching…",
				"启动子代理": "Launch subagent",
				"启动子代理（由你发起，父 AI 认领）": "Launch a subagent (you start it; the parent AI owns it)",
				"已启动子代理": "Subagent launched",
				"请填写任务": "Please enter a task",
				"继承当前对话（fork）": "Continue this conversation (fork)",
				"全新上下文（fresh）": "Fresh context",
				"告诉子代理要做什么；它默认接着当前对话继续。": "Tell the subagent what to do; it continues this conversation by default.",
				"SSE 实时": "SSE live",
				"bridge 未连接（": "bridge not connected (",
				"excludeTools 黑名单（逗号分隔，排除交互类等）": "excludeTools denylist (comma-separated, excludes interactive ones etc.)",
				"fork 引擎": "fork engine",
				"it.aiti-subagents-concurrency.label": "Concurrency config",
				"it.aiti-subagents-fleet.label": "Subagent fleet",
				"it.aiti-subagents-inspector.label": "Subagent inspector",
				"it.settings-agents-banner.label": "Engine banner (settings page top, old-host fallback)",
				"it.settings-agents.label": "Agent manager (settings tab takeover)",
				"it.tasks.title": "Tasks",
				"pi-web 会话（": "pi-web session (",
				"pi-web 会话（RPC/ACP，可从前端 attach）": "pi-web session (RPC/ACP, attachable from the frontend)",
				"pi-web 后端 ": "pi-web backend ",
				"pi（内置 RPC 会话）": "pi (built-in RPC session)",
				"run 已结束，不能发消息": "run finished — cannot send messages",
				"sa.agentCount": "{n} agents (user-defined override built-ins; edits apply on save)",
				"sa.default": "Default",
				"sa.earlyRuns": "Early runs (parent unknown · around {time})",
				"sa.engineOnly": "The only engine (built-in subagents disabled); runs and agent management live in the fleet panel",
				"sa.engineTitle": "Subagent engine · pi-subagents",
				"sa.extCli": "External CLI",
				"sa.inspectorTitle": "Inspector{agent}",
				"sa.noTasks": "No tasks yet",
				"sa.recentDone": "Recent",
				"sa.runningCount": "{n} running",
				"sa.runningN": "Running {n}",
				"sa.steerLine": "steering: requested {requested} · delivered {delivered} · pending {pending}",
				"sa.subCount": "{n} subagents",
				"sa.tokensHead": "tokens",
				"sa.tokensTotal": " (total {total})",
				"sa.toolCalls": "tool calls {n}",
				"sa.totalRuns": "{n} runs total",
				"sa.turns": "turns {n}",
				"展开分组": "Expand group",
				"折叠分组": "Collapse group",
				"socket 不可达": "socket unreachable",
				"tools 白名单（逗号分隔，留空 = 全部系统工具）": "tools allowlist (comma-separated; empty = all system tools)",
				"↩ 打开父会话": "↩ Open parent session",
				"↻ 刷新": "↻ Refresh",
				"」请输入分钟数或 false": "\" — enter minutes or false",
				"」请输入数字": "\" — enter a number",
				"中止失败: ": "Abort failed: ",
				"中止（/web 桥 abort 优先，回退 control inbox）": "Abort (/web bridge abort first, falls back to the control inbox)",
				"任务: ": "Task: ",
				"会话": "Sessions",
				"你是 ...": "You are ...",
				"保存": "Save",
				"保存中…": "Saving…",
				"保存失败": "Save failed",
				"保持原样": "Keep as is",
				"保持原样（": "Keep as is (",
				"关闭": "Close",
				"关闭编辑": "Close editor",
				"内置 agent 编辑保存后以同名覆盖（删除恢复默认）": "Editing a built-in agent saves a same-name override (delete to restore the default)",
				"内置 pi": "built-in pi",
				"内置 pi 执行器": "built-in pi executor",
				"删除": "Delete",
				"删除失败": "Delete failed",
				"删除自定义（恢复默认）": "Delete custom (restore default)",
				"刷新": "Refresh",
				"加载中...": "Loading...",
				"加载失败": "Load failed",
				"原始数据": "Raw data",
				"发消息:": "Send:",
				"发送": "Send",
				"取消": "Cancel",
				"名称（字母/数字/下划线/连字符）": "Name (letters/digits/underscore/hyphen)",
				"向运行中的子代理发消息…": "Message a running subagent…",
				"命令（留空按 adapter 默认：claude / codex / cursor-agent）": "Command (empty = adapter default: claude / codex / cursor-agent)",
				"四层闸门：单 run 并发 → 单 run 累计 → 会话累计 → 跨 run 活跃顶层 async 数（唯一能拦跨 run 并发的闸门，2026-10-10 12 路并行事故漏配的维度）。留空=不改；↺=回退缺省。保存后对新启动的子代理立即生效，无需重启。": "Four gates: per-run concurrency → per-run cumulative → session cumulative → active top-level async count across runs (the only gate that blocks cross-run concurrency; the dimension missed in the 2026-10-10 12-way parallel incident). Empty = keep; ↺ = reset to default. Takes effect for newly started subagents immediately after save, no restart needed.",
				"外部 CLI（Claude Code / Codex / Cursor）": "External CLI (Claude Code / Codex / Cursor)",
				"失败": "failed",
				"子代理会话": "Subagent sessions",
				"子代理将启动为真正的 pi-web 会话：出现在会话列表、可实时打开观察、可 steer。": "The subagent starts as a real pi-web session: appears in the session list, can be opened live, and can be steered.",
				"子代理并发配置": "Subagent concurrency config",
				"子代理检查器": "Subagent inspector",
				"子代理舰队": "Subagent fleet",
				"工具调用": "Tool calls",
				"已保存（覆盖内置需同名）": "Saved (overriding a built-in requires the same name)",
				"已保存，对新启动的子代理立即生效": "Saved; applies immediately to newly started subagents",
				"已删除": "Deleted",
				"已删除自定义，恢复默认": "Custom deleted, default restored",
				"已打开": "opened",
				"已投递": "delivered",
				"并发": "Concurrency",
				"并发配置": "Concurrency config",
				"并发配置（单 run 并发 / 累计预算 / 跨 run 活跃顶层 async 数）": "Concurrency config (per-run concurrency / total budgets / cross-run live top-level async count)",
				"恢复缺省（删除该键）": "Restore default (delete this key)",
				"打开": "Open",
				"打开失败: ": "Open failed: ",
				"打开子代理会话（transcript 回看全过程）": "Open the subagent session (transcript replays the whole run)",
				"打开子代理消息窗口": "Open the subagent message window",
				"打开子代理舰队（运行总览 / 检查器 / Agent 管理）": "Open the subagent fleet (run overview / inspector / Agent management)",
				"打开子代理舰队（运行总览 / 检查器 / 委派）": "Open the subagent fleet (run overview / inspector / delegation)",
				"打开父会话": "Open parent session",
				"执行器（外部 CLI 或 pi-web 会话——决定 fork 用什么启动这个子代理）": "Executor (external CLI or pi-web session — decides what launches this subagent)",
				"接管": "Take over",
				"接管失败": "Take-over failed",
				"描述": "Description",
				"摘要": "Summary",
				"sub.open.label": "Subagents",
				"sub.open.title": "Subagent runs panel",
				"sub.fleetFull.label": "Subagent fleet",
				"sub.fleet.label": "Subagent fleet",
				"待投递 ": "pending ",
				"「": "\"",
				"执行替换为 pi-web 后端 ": "Switch execution to the pi-web backend ",
				"　当前：": " current: ",
				"新建 Agent": "New agent",
				"暂无子代理运行。\n在 AI 会话中调用 subagent 工具，或让模型使用 scout/worker/reviewer。": "No subagent runs yet.\nInvoke the subagent tool in an AI session, or have the model use scout/worker/reviewer.",
				"未在索引中找到": "not found in the index",
				"未知": "Unknown",
				"模型（可选，如 claude-haiku-4-5；留空继承父会话）": "Model (optional, e.g. claude-haiku-4-5; empty inherits the parent session)",
				"流式执行中": "streaming",
				"父会话": "Parent session",
				"状态:": "State:",
				"用量: ": "Usage: ",
				"留空 = 继承父模型": "Empty = inherit the parent model",
				"空闲": "idle",
				"窗口": "window",
				"管理/自定义 agent 定义": "Manage / customize agent definitions",
				"系统提示词（给子代理 LLM 的角色定义）": "System prompt (role definition for the subagent LLM)",
				"编辑": "Edit",
				"编辑 Agent · ": "Edit agent · ",
				"网络错误": "network error",
				"耗时: ": "Duration: ",
				"自定义": "Custom",
				"舰队": "Fleet",
				"详情": "Details",
				"请先填入要修改的值（留空=不改）": "Fill in a value to change first (empty = unchanged)",
				"输出": "Output",
				"运行报告": "Run report",
				"这个 agent 做什么": "What this agent does",
				"进行中": "In progress",
				"选择…": "Select…",
				"配置文件损坏，拒绝读写：": "Config file corrupted, refusing to read/write: ",
				"重新加载列表": "Reload list",
				"错误: ": "error: ",
				"默认 不限": "default unlimited",
				"（": "(",
				"（fork 引擎无运行报告——run 未落盘或仍在进行）": "(fork engine has no run report — the run was not persisted or is still in progress)",
				"（runner pid ": " (runner pid ",
				"（同名覆盖，删除自定义即恢复 fork 直启）": "(overrides the same-named one; deleting the custom restores direct fork)",
				"（无任务文本）": "(no task text)",
				"（稍后重试）": "(retry later)",
				"）": ")",
				"）——先手工修复后再试": ") — fix it manually first, then retry",
				"）——控制回退 control inbox 文件投递": ") — control falls back to control-inbox file delivery",
				"＋ 新建": "＋ New",
				"🟢 /web RPC 已连接 · ": "🟢 /web RPC connected · ",
			},
		},    clientImmediately: false, // [lazy-load v2] M1 already synced to production; lazy on re-enable
    // aiti-float dock v0.5.1：左栏「任务」区（宿主折叠容器；无子代理活动时区仍渲染，内容自显空态）
    sidebarTasks: [{ id: "tasks", label: "子代理任务" }],
    // 懒加载 v2 M3批②：icon 与 client 注册 meta.icon 同源；侧栏「任务」区块物化前不显示（计划已接受）
    toolbar: [{ id: "aiti-subagents", label: "i18n:sub.open.label", title: "i18n:sub.open.title", icon: "icons/users.svg" }],
    // aiti-float dock v3：停靠槽静态声明（懒扩展物化触发 + 静态入口；id 与 client 注册一致）
    sidebarExplorerDock: [{ id: "fleet", label: "i18n:sub.fleetFull.label", icon: "bot" }],
    rightFileDock: [{ id: "fleet", label: "i18n:sub.open.label" }],
    // Settings-tab slots (lazy-load v2: INTERACTIVE_SLOTS materialize only extensions
    // that DECLARE the slot — without these entries opening Settings › Sub-agents never
    // pulls this lazy extension up, so the settingsAgents full-page takeover silently
    // falls back to the native AgentsConfig). Ids match the client registrations
    // (agents-manager / engine-banner); after materialization the registered items
    // override these static ones by (extId,id).
    settingsAgents: [{ id: "agents-manager", label: "i18n:it.settings-agents.label" }],
    settingsAgentsFeature: [{ id: "engine-banner", label: "i18n:it.settings-agents-banner.label" }],

    dialogs: [{ id: "aiti-subagents-fleet", label: "i18n:it.aiti-subagents-fleet.label" },
              { id: "aiti-subagents-inspector", label: "i18n:it.aiti-subagents-inspector.label" },
              { id: "aiti-subagents-concurrency", label: "i18n:it.aiti-subagents-concurrency.label" }],
  },

  server: {
    startup(ctx) {
      console.log(`[aiti-subagents] 就绪（fork 引擎：subagent 工具由 pi packages 的 @aiti-ai/pi-subagents 提供）`);
      // Cross-extension projection (aiti-proc-tree): attached foreground runs have
      // no pid of their own; expose them as virtual rows so the process tree can
      // hang them under the hosting instance. Detached runs are covered by the
      // async status.json registry (pid included) read by aiti-proc-tree directly.
      try {
        ctx.services?.provide?.("aiti-subagents.procs", {
          list: () => {
            try {
              const { runs } = uf().listUpstreamRuns();
              return (runs || [])
                .filter((r: any) => (r.status === "running" || r.status === "pending") && r.background === false)
                .map((r: any) => ({
                  owner: "aiti-subagents",
                  kind: "subagent",
                  id: String(r.id || ""),
                  label: String(r.agent || "subagent") + " · attached",
                  pid: undefined,
                  virtual: true,
                  attached: true,
                  state: r.status,
                  cwd: r.cwd || undefined,
                  sessionFile: r.sessionFile || undefined,
                  startedAt: r.createdAt || r.startedAt,
                }));
            } catch { return []; }
          },
        });
      } catch { /* old host without services */ }
    },

    shutdown() {
      // 无进程内状态（fork 子代理独立于本扩展进程）
    },

    // /api/extensions/aiti-subagents/<path>
    async api(req, ctx) {
      const p = ctx.path || [];

      // 列表行父链/终态富化（内联：upstream-fleet.js 受 jiti 子模块缓存限制，改动不随 reload 生效；
      // fork 语义 status.json：sessionId=父会话文件、sessionFile=子会话文件）
      const enrichListRowsInline = (runs: Array<Record<string, unknown>>): void => {
        const tmp = require("node:os").tmpdir() as string;
        const asyncMap = new Map<string, string>();
        try {
          for (const scope of fs.readdirSync(tmp).filter((n) => n.startsWith("pi-subagents-"))) {
            const runsRoot = path.join(tmp, scope, "async-subagent-runs");
            let entries: string[] = [];
            try { entries = fs.readdirSync(runsRoot); } catch { continue; }
            for (const rid of entries) {
              if (!/^[0-9a-f-]{36}$/i.test(rid) || asyncMap.has(rid)) continue;
              const dir = path.join(runsRoot, rid);
              try { if (fs.statSync(path.join(dir, "status.json")).isFile()) asyncMap.set(rid, dir); } catch { /* 无 status */ }
            }
          }
        } catch { /* tmp 不可读 */ }
        for (const r of runs) {
          const rid = String(r.id || "");
          const dir = asyncMap.get(rid);
          if (!dir) continue;
          let as: { sessionId?: string; sessionFile?: string; state?: string; endedAt?: number; cwd?: string; startedAt?: number; runId?: string } | null = null;
          try { as = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8")); } catch { continue; }
          if (!as) continue;
          if (!r.parentSessionFile && as.sessionId) r.parentSessionFile = String(as.sessionId);
          if (!r.sessionFile && as.sessionFile) r.sessionFile = String(as.sessionFile);
          // 运行中：子会话文件从父目录 glob 发现（status.sessionFile 完成时才回填）——
          // 行「会话」按钮与检查器「打开子代理消息窗口」运行中即可用
          if (!r.sessionFile && as.sessionId) {
            const child = findChildSessionFileInline(String(as.sessionId), Number(as.startedAt) || 0, String(as.runId ?? ""));
            if (child) { r.sessionFile = child; r.childSessionFile = child; }
          }
          if (as.cwd) r.cwd = String(as.cwd);
          if (as.startedAt) r.startedAt = Number(as.startedAt);
          // 工件任务文本被上游设计性脱敏（[prompt redacted]）→ ①父会话 subagent tool_call 原始 task（运行中可用）②子会话文件首条 user 消息
          if (!r.task || String(r.task).includes("[prompt redacted]")) {
            let t = "";
            if (as.sessionId) {
              const calls = parentSubagentCalls(String(as.sessionId));
              const match = [...calls].reverse().find((c) => c.agent === String(r.agent));
              if (match) t = match.task;
            }
            if (!t && as.sessionFile) t = firstUserTextInline(String(as.sessionFile), 160);
            if (t) r.task = t.slice(0, 160);
          }
          if (r.status === "running" && ["complete", "failed", "stopped"].includes(String(as.state))) {
            r.status = as.state === "complete" ? "completed" : String(as.state);
            if (as.endedAt) r.completedAt = Number(as.endedAt);
          }
        }
      };
      // 父会话标题（fork 引擎 Fleet 状态用；文本提取用顶层 firstUserTextInline）
      const parentTitleCacheInline = new Map<string, string>();
      const parentTitleInline = (file: string): string => {
        const hit = parentTitleCacheInline.get(file);
        if (hit !== undefined) return hit;
        const title = firstUserTextInline(file, 80) || file.split("/").pop()?.replace(/\.jsonl$/, "") || "";
        parentTitleCacheInline.set(file, title);
        return title;
      };

      // Fleet 状态（fork：扫上游工件 + registry；行级父链富化见上）
      if (p[0] === "fleet" && p[1] === "status") {
        const state = uf().getFleetState() as { running: Array<Record<string, unknown>>; recent: Array<Record<string, unknown>> };
        enrichListRowsInline([...state.running, ...state.recent]);
        for (const r of [...state.running, ...state.recent]) {
          const pf = r.parentSessionFile as string | undefined;
          if (pf) r.parentTitle = parentTitleInline(pf);
        }
        return new Response(JSON.stringify(state), {
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      // 诊断：external-job providers 注册表 + pi-web-rpc 实测（进程内验证 provider 契约）
      if (p[0] === "fleet" && p[1] === "probe" && (req.method === "GET" || req.method === undefined)) {
        const probe = await (async () => {
          const out: { providers: string[]; job?: unknown; error?: string } = { providers: [] };
          try {
            // 直接读 Symbol.for 全局注册表（external-job-provider.ts 同 store，无需 import 模块）
            const reg = (globalThis as Record<PropertyKey, unknown>)[Symbol.for("pi-subagents.external-job-providers.v1")] as
              { providers?: Map<string, { name: string; start(input: unknown): unknown; status(id: string): unknown }> } | undefined;
            const providers = reg?.providers;
            out.providers = providers ? [...providers.keys()] : [];
            const provider = providers?.get("pi-web-rpc");
            if (provider) {
              // 实测：pi 后端 start 一条最小 job（进程内走 startPiBackend→startRpcSession→落盘）
              const h = provider.start({ prompt: "Reply with exactly: PING", cwd: process.cwd(), options: { backend: "pi" } }) as { providerJobId: string };
              await new Promise((r) => setTimeout(r, 2500)); // 诊断专用（非常规轮询）：等 pi 会话完成首轮
              out.job = { providerJobId: h.providerJobId, status: provider.status(h.providerJobId) };
            }
          } catch (e) {
            out.error = e instanceof Error ? e.message : String(e);
          }
          return out;
        })();
        return new Response(JSON.stringify(probe), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      // Fleet 事件流：fork 无进程内事件源，204（面板靠打开拉取 + ⟳ + 生命周期信号）
      if (p[0] === "fleet" && p[1] === "events") {
        return new Response(null, { status: 204 });
      }
      // Whether the installed pi-subagents fork provides the human launch command.
      // The web button stays hidden until it does (engine and UI can ship separately).
      if (p[0] === "launch" && p[1] === "available" && (req.method === "GET" || req.method === undefined)) {
        const agentDir = agentDirInline();
        let settings = null;
        try { settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")); } catch { /* unreadable settings → package roots only */ }
        const { launchCommandAvailable } = await import("./launch-availability.mjs");
        const available = launchCommandAvailable({ agentDir, packageDir: process.env.PI_SUBAGENTS_PACKAGE_DIR, settings });
        return new Response(JSON.stringify({ available, command: "subagent-launch" }), {
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      // 子代理并发配置（上游 <agentDir>/extensions/subagent/config.json；保存即生效——
      // 上游 loadConfig 每次 spawn 实时读文件，无需 reload/重启）。UI 入口 = 自家 Fleet 底栏
      // 「⚙ 并发」→ ConcurrencyDialog（架构拍板：配置归扩展自己，不写死到 extman 等宿主面板。
      // 纯函数层见 subagent-config.js；⚠ 该文件受 jiti 子模块缓存限制，改动不随 reload 生效，
      // 同 upstream-fleet.js——首次部署生效，后续改动需重启实例）
      if (p[0] === "config") {
        const sc = require("./subagent-config.js");
        const file = sc.configFilePath();
        const JSONH = { "content-type": "application/json" };
        if (req.method === "PUT" || req.method === "POST") {
          try {
            const body = await req.json();
            const cur = sc.readConfig(file);
            if (!cur.readable) {
              return new Response(JSON.stringify({ ok: false, error: `配置文件损坏，拒绝覆盖（先手工修复 ${file}: ${cur.error}）` }), { status: 500, headers: JSONH });
            }
            const r = sc.validateAndMerge(cur.config, body && typeof body === "object" ? (body.config ?? body) : {});
            if (!r.ok) return new Response(JSON.stringify({ ok: false, error: r.errors.join("；") }), { status: 400, headers: JSONH });
            sc.writeConfigAtomic(file, r.config);
            return new Response(JSON.stringify({ ok: true, path: file, config: r.config }), { headers: JSONH });
          } catch (e) {
            console.error("[aiti-subagents] config save failed:", e);
            return new Response(JSON.stringify({ ok: false, error: "config save failed (internal error, see server log)" }), { status: 500, headers: JSONH });
          }
        }
        if (req.method === "GET" || req.method === undefined) {
          const cur = sc.readConfig(file);
          return new Response(JSON.stringify({ path: file, readable: cur.readable, error: cur.error, config: cur.config, meta: sc.meta(), defaults: sc.defaults() }), { headers: { ...JSONH, "cache-control": "no-store" } });
        }
        return new Response("method not allowed", { status: 405 });
      }
      // pi-web 启动类后端清单（子代理执行器选项：rpc/ACP 会话，前端可 attach）
      if (p[0] === "agents" && p[1] === "backends" && (req.method === "GET" || req.method === undefined)) {
        const backends: { key: string; label: string; source: string }[] = [{ key: "pi", label: "pi（内置 RPC 会话）", source: "local" }];
        // 直接读 globalThis 注册表（lib/session/providers.ts 的 providerMap——扩展 jiti
        // 环境不可用 @/ 别名 import，globalThis 是唯一跨 bundle 共享点）
        try {
          const map = (globalThis as { __sessionProviders?: Map<string, { agentKey?: string; label?: string; type?: string }> }).__sessionProviders;
          if (map) {
            const seen = new Set(["pi"]);
            for (const p of map.values()) {
              const key = p.agentKey;
              if (!key || seen.has(key)) continue;
              seen.add(key);
              backends.push({ key, label: p.label || key, source: p.type || "" });
            }
          }
        } catch { /* session 层不可用 → 仅内置 pi */ }
        return new Response(JSON.stringify(backends), { headers: { "content-type": "application/json", "cache-control": "max-age=30" } });
      }
      // Agent 定义 CRUD（fork：读上游 agent 体系文件——builtin=包内 agents/，
      // user 覆盖/自定义=<agentDir>/agents/*.md，上游 discoverAgents 的 user scope 优先级更高）
      if (p[0] === "agents") {
        try {
          const agentDir = agentDirInline();
          // builtin agents 目录多候选：pi packages 布局 → env 覆盖 → 全局 node_modules
          const builtinDirs = [
            ...(process.env.PI_SUBAGENTS_PACKAGE_DIR ? [path.join(process.env.PI_SUBAGENTS_PACKAGE_DIR, "agents")] : []),
            path.join(agentDir, "npm", "node_modules", "@aiti-ai", "pi-subagents", "agents"),
          ];
          const builtinDir = builtinDirs.find((dir) => fs.existsSync(dir)) ?? builtinDirs[0];
          const userDir = path.join(agentDir, "agents");
          // frontmatter 行级 merge：updates 里的顶层键按行替换（块整体替换），
          // runnerBlock null=原样保留 / []=删除 / 行数组=替换为该块；其余行原样保留。
          const mergeFrontmatterLines = (oldLines, updates, runnerBlock) => {
            const out = [];
            const seen = new Set();
            let i = 0;
            while (i < oldLines.length) {
              const line = oldLines[i];
              const m = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
              if (!m) { out.push(line); i += 1; continue; }
              const key = m[1];
              let j = i + 1;
              while (j < oldLines.length && /^\s/.test(oldLines[j])) j += 1; // 块延续（缩进子行）
              const block = oldLines.slice(i, j);
              if (key === "runner") {
                seen.add("runner");
                if (runnerBlock === null) out.push(...block);
                else if (runnerBlock.length > 0) out.push(...runnerBlock);
              } else if (key in updates) {
                seen.add(key);
                const v = updates[key];
                if (v !== null && v !== undefined && v !== "") out.push(`${key}: ${v}`);
              } else {
                out.push(...block);
              }
              i = j;
            }
            for (const [k, v] of Object.entries(updates)) {
              if (!seen.has(k) && v !== null && v !== undefined && v !== "") out.push(`${k}: ${v}`);
            }
            // 原文无 runner 键而新块非空（pi → external-cli 切换）→ 追加
            if (!seen.has("runner") && runnerBlock && runnerBlock.length > 0) out.push(...runnerBlock);
            return out;
          };
          const parseAgentMd = (file) => {
            const raw = fs.readFileSync(file, "utf8");
            const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
            // fmLines = frontmatter 原始行序列（含嵌套块/数组/注释）——保存时行级 merge，
            // 编辑器管理的字段之外一律原样保留（runner 嵌套块绝不丢）。
            const fmLines = m ? m[1].split("\n") : [];
            const rawFm: Record<string, any> = {};
            let currentKey = null;
            for (const line of fmLines) {
              const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
              if (kv) { currentKey = kv[1]; rawFm[kv[1]] = kv[2].trim(); continue; }
              if (!currentKey) continue;
              if (/^\s+-\s/.test(line)) {
                rawFm[currentKey] = `${rawFm[currentKey]}${rawFm[currentKey] ? "," : ""}${line.trim().replace(/^\s*-\s*/, "")}`;
              } else if (/^\s+[A-Za-z_-]+:\s*/.test(line) && rawFm[currentKey] === "") {
                // 嵌套块首子键：标记为块形态（值为块标记 <block>）
                rawFm[currentKey] = "<block>";
              }
            }
            // runner 嵌套块摘要（从原始行解析 type/adapter/command/promptDelivery）
            const runner = (() => {
              let inBlock = false;
              const r: Record<string, any> = {};
              for (const line of fmLines) {
                if (/^runner:\s*$/.test(line)) { inBlock = true; continue; }
                if (inBlock) {
                  if (/^\s/.test(line)) {
                    const kv = line.trim().match(/^([A-Za-z_-]+):\s*(.*)$/);
                    if (kv) r[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
                  } else break;
                }
              }
              return Object.keys(r).length ? r : null;
            })();
            const strip = (v) => String(v ?? "").trim().replace(/^["']|["']$/g, "");
            const list = (v) => String(v || "").split(",").map((x) => strip(x)).filter(Boolean);
            return {
              name: strip(rawFm.name),
              description: strip(rawFm.description),
              model: rawFm.model ?? "",
              tools: list(rawFm.tools),
              excludeTools: list(rawFm.excludeTools),
              thinking: rawFm.thinking || "",
              runner,
              systemPrompt: (m ? m[2] : raw).trim(),
              rawFm,
              fmLines,
            };
          };
          const scanDir = (dir, isUser) => {
            const out = [];
            try {
              for (const f of fs.readdirSync(dir)) {
                if (!f.endsWith(".md")) continue;
                try {
                  const a = parseAgentMd(path.join(dir, f));
                  if (a.name) out.push({ ...a, isUserDefined: isUser, file: path.join(dir, f) });
                } catch { /* 单文件损坏跳过 */ }
              }
            } catch { /* 目录不存在 */ }
            return out;
          };

          if (p[1] === undefined && (req.method === "GET" || req.method === undefined)) {
            const user = scanDir(userDir, true);
            const builtin = scanDir(builtinDir, false);
            const seen = new Set(user.map((a) => a.name));
            const merged = [...user, ...builtin.filter((b) => !seen.has(b.name))];
            return new Response(JSON.stringify(merged.map((a) => ({ name: a.name, description: a.description, model: a.model, tools: a.tools, excludeTools: a.excludeTools, runner: a.runner, isUserDefined: a.isUserDefined }))), { headers: { "content-type": "application/json", "cache-control": "max-age=5" } });
          }
          if (p[1] !== undefined && (req.method === "GET" || req.method === undefined)) {
            const all = [...scanDir(userDir, true), ...scanDir(builtinDir, false)];
            const hit = all.find((a) => a.name === p[1]);
            if (!hit) return new Response("not found: " + p[1], { status: 404 });
            return new Response(JSON.stringify(hit), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
          }
          // 接管：把 fork 内置外部 CLI agent 的执行替换为 pi-web 后端（同名 user 覆盖，
          // fork 合并序 user > builtin；删除覆盖即恢复 fork 直启）。adapter→agentKey 映射：
          //   claude-code(-writer)→claude；codex-exec(-writer)→codex；cursor 系无 pi-web 后端。
          if (p[1] === "takeover" && req.method === "POST") {
            const ADAPTER_TO_BACKEND: Record<string, string> = {
              "claude-code": "claude", "claude-code-writer": "claude",
              "codex-exec": "codex", "codex-exec-writer": "codex",
              "cursor-agent": "cursor", "cursor-agent-writer": "cursor",
            };
            const body = await req.json();
            const name = String(body?.name || "").trim();
            if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("agent 名仅允许字母数字_-");
            // fork 保留名守卫（external-cli-contract.ts RESERVED_READ_ONLY_ADAPTERS）：这三个选择名只允许
            // runner=external-cli+同名 adapter，user 覆盖成其它 runner 会被 fork 校验拒绝（0.59 起实测）。
            // 接管请用 -writer 变体或自定义名。
            const RESERVED_READ_ONLY = ["claude-code", "codex-exec", "cursor-agent"];
            if (RESERVED_READ_ONLY.includes(name)) {
              return new Response(JSON.stringify({ ok: false, error: `"${name}" 是 fork 保留的只读 adapter 名，接管会被校验拒绝；请接管对应的 -writer 变体（如 ${name}-writer）或创建自定义名 agent` }), { status: 400, headers: { "content-type": "application/json" } });
            }
            // 定位当前生效定义（builtin 优先，其次 user 已覆盖）
            let baseFile: string | null = null;
            for (const dir of [builtinDir, userDir]) {
              const f = path.join(dir, `${name}.md`);
              if (fs.existsSync(f)) { baseFile = f; break; }
            }
            if (!baseFile) return new Response(JSON.stringify({ ok: false, error: `未找到内置 agent "${name}"` }), { status: 400, headers: { "content-type": "application/json" } });
            const parsed = parseAgentMd(baseFile);
            const adapter = parsed.runner?.adapter || "";
            const backend = ADAPTER_TO_BACKEND[adapter];
            if (!backend) return new Response(JSON.stringify({ ok: false, error: `"${name}" 不是可接管的外部 CLI agent（adapter=${adapter || "无"}）` }), { status: 400, headers: { "content-type": "application/json" } });
            // 目标后端必须在位（对应扩展安装且 CLI 可用才会注册）
            const providers = (globalThis as { __sessionProviders?: Map<string, { agentKey?: string }> }).__sessionProviders;
            const alive = providers ? [...providers.values()].some((p) => p.agentKey === backend) : false;
            if (!alive) return new Response(JSON.stringify({ ok: false, error: `pi-web 后端 "${backend}" 未就绪（扩展未安装或 CLI 不在 PATH）` }), { status: 400, headers: { "content-type": "application/json" } });
            // 行级 merge：只换 runner 块为 pi-web 执行器，其余 frontmatter 行原样保留
            const outLines = mergeFrontmatterLines(parsed.fmLines, {}, [
              "runner:", "  type: external-job", "  provider: pi-web-rpc", "  options:", `    backend: ${backend}`,
            ]);
            fs.mkdirSync(userDir, { recursive: true });
            const target = path.join(userDir, `${name}.md`);
            fs.writeFileSync(target, ["---", ...outLines, "---", "", parsed.systemPrompt].join("\n") + "\n");
            return new Response(JSON.stringify({ ok: true, backend, file: target }), { headers: { "content-type": "application/json" } });
          }
          if (p[1] !== undefined && req.method === "DELETE") {
            // 按 frontmatter name 定位文件（文件名可能与 agent 名不同）
            let target = null;
            try {
              for (const f of fs.readdirSync(userDir)) {
                if (!f.endsWith(".md")) continue;
                try { if (parseAgentMd(path.join(userDir, f)).name === p[1]) { target = path.join(userDir, f); break; } } catch {}
              }
            } catch { /* 无 user 目录 */ }
            if (!target) return new Response(JSON.stringify({ ok: false, error: "非用户自定义（内置 agent 不可删除）" }), { status: 400, headers: { "content-type": "application/json" } });
            fs.rmSync(target);
            return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
          }
          if (req.method === "POST" || req.method === "PUT") {
            const body = await req.json();
            const name = String(body.name || "").trim();
            if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("agent 名仅允许字母数字_-");
            fs.mkdirSync(userDir, { recursive: true });
            const file = path.join(userDir, `${name}.md`);
            const tools = Array.isArray(body.tools) ? body.tools : String(body.tools || "").split(",").map((x) => x.trim()).filter(Boolean);
            const excludeTools = Array.isArray(body.excludeTools) ? body.excludeTools : String(body.excludeTools || "").split(",").map((x) => x.trim()).filter(Boolean);
            // frontmatter 行级 merge：编辑器管理的字段（name/description/model/tools/
            // excludeTools + runner）按行替换，其余行（thinking/systemPromptMode/嵌套块/
            // 数组/注释…）原样保留——编辑保存绝不造成 agent 配置退化或执行器身份丢失。
            // merge 基底 = 当前生效定义（user 覆盖优先，其次 builtin）的原始行；结果写
            // user 目录（上游 user scope 优先级更高，覆盖生效）。
            let baseLines = null;
            for (const dir of [builtinDir, userDir]) {
              const f = path.join(dir, `${name}.md`);
              if (fs.existsSync(f)) { baseLines = parseAgentMd(f).fmLines; break; }
            }
            const updates = {
              name,
              ...(body.description !== undefined ? { description: String(body.description).replace(/\n/g, " ") } : {}),
              ...(body.model !== undefined ? { model: String(body.model) } : {}),
              ...(body.tools !== undefined ? { tools: tools.join(", ") } : {}),
              ...(body.excludeTools !== undefined ? { excludeTools: excludeTools.join(", ") } : {}),
            };
            // runner：undefined=不动；null=删除（回退内置 pi）；对象=重建块
            const runnerBlock = (() => {
              const r = body.runner;
              if (r === undefined) return null; // 原样保留
              if (r === null || r === "" || (r && r.type === "pi")) return []; // 删除 runner → 内置 pi
              if (r.type === "external-job") {
                // pi-web 启动类后端（rpc/ACP 会话）：provider 固定 pi-web-rpc，options.backend 指定后端
                const backend = String((r as { options?: { backend?: string } }).options?.backend || "pi").trim();
                if (!/^[A-Za-z0-9_-]+$/.test(backend)) throw new Error("runner.options.backend 仅允许字母数字_-");
                return ["runner:", `  type: external-job`, `  provider: pi-web-rpc`, `  options:`, `    backend: ${backend}`];
              }
              if (r.type !== "external-cli" || !r.adapter) throw new Error("runner 仅支持 type:pi / {type:external-cli,...} / {type:external-job, options:{backend}}");
              const defaultCommand = { "claude-code": "claude", "claude-code-writer": "claude", "codex-exec": "codex", "codex-exec-writer": "codex", "cursor-agent": "cursor-agent", "cursor-agent-writer": "cursor-agent" }[r.adapter] || r.adapter;
              const lines = ["runner:", `  type: external-cli`, `  adapter: ${r.adapter}`, `  command: ${String(r.command || defaultCommand)}`];
              // promptDelivery：cursor 系无此行（fork 强制 prompt-file）；其余缺省 stdin——
              // 落盘显式写出，不依赖上游缺省（文件自描述）。
              const wantsStdin = !String(r.adapter).startsWith("cursor");
              const pd = r.promptDelivery || (wantsStdin ? "stdin" : "");
              if (pd) lines.push(`  promptDelivery: ${pd}`);
              return lines;
            })();
            const outLines = mergeFrontmatterLines(baseLines ?? [], updates, runnerBlock);
            fs.writeFileSync(file, ["---", ...outLines, "---", "", String(body.systemPrompt ?? "").replace(/\r\n/g, "\n")].join("\n") + "\n");
            return new Response(JSON.stringify({ ok: true, file }), { headers: { "content-type": "application/json" } });
          }
          return new Response("method not allowed", { status: 405 });
        } catch (e) {
          console.error("[aiti-subagents] profile save failed:", e);
          return new Response(JSON.stringify({ ok: false, error: "profile save failed (internal error, see server log)" }), { status: 500, headers: { "content-type": "application/json" } });
        }
      }
      // 运行记录（fork：上游工件）
      if (p[0] === "runs") {
        const all = uf().listUpstreamRuns().runs;
        const id = p[1];
        if (id) {
          const run = all.find((r) => r.id === id);
          if (!run) return new Response("not found", { status: 404 });
          return new Response(JSON.stringify(run), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
        }
        return new Response(JSON.stringify(all), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      // 自检（fork）
      if (p[0] === "doctor") {
        return new Response(JSON.stringify(uf().doctor()), {
          headers: { "content-type": "application/json" },
        });
      }
      // fork 引擎：单 run 详情（status/steps/usage/cost + 上游 run 报告 markdown + 工件；
      // live 时附 /web 桥实时状态与最近消息）
      if (p[0] === "fleet" && p[1] === "run" && p[2] && req.method !== "POST") {
        // 轻量定位工件目录（readdir 找 meta 文件名，不读内容），详情内各段共享
        const knownArtifactDir = (() => {
          try {
            const sessionsRoot = path.join(agentDirInline(), "sessions");
            for (const cwdDir of fs.readdirSync(sessionsRoot)) {
              const artDir = path.join(sessionsRoot, cwdDir, "subagent-artifacts");
              try { if (fs.readdirSync(artDir).some((f) => f.startsWith(p[2]))) return artDir; } catch { continue; }
            }
          } catch { /* ignore */ }
          return "";
        })();
        const detail: any = getRunDetailInline(p[2], knownArtifactDir);
        if (!detail) return new Response("not found", { status: 404 });
        if (detail.live) {
          // bridge 实时增强：get_state + 最近消息尾部（超时保护，失败不阻塞详情）
          detail.bridge = await bridgeLiveView(p[2]).catch((e) => ({ attached: false, error: String(e?.message || e) }));
        }
        return new Response(JSON.stringify(detail), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      // fork 引擎：桥优先即时控制（abort/steer/prompt），回退 control inbox 文件投递
      if (p[0] === "fleet" && p[1] === "bridge" && req.method === "POST") {
        try {
          const body = await req.json();
          const action = String(body.action || "");
          if (!"abort,steer,prompt".includes(action) || !action) return new Response(JSON.stringify({ ok: false, error: "action 必须是 abort/steer/prompt" }), { status: 400, headers: { "content-type": "application/json" } });
          const r = await controlRun(String(body.id || ""), action, body.message);
          return new Response(JSON.stringify(r), { status: r.ok ? 200 : 400, headers: { "content-type": "application/json" } });
        } catch (e) {
          console.error("[aiti-subagents] bridge control failed:", e);
          return new Response(JSON.stringify({ ok: false, error: "bridge control failed (see server log)" }), { status: 400, headers: { "content-type": "application/json" } });
        }
      }
      return new Response("not found: " + p.join("/"), { status: 404 });
    },

    // ---- 方案 M：agent 扩展点 ----
    // fork 引擎不注入任何工具（subagent 工具由 pi packages 的上游扩展提供）；
    // 生命周期钩子亦无进程内状态需要维护。
    agent: {},
  },
};