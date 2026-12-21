/**
 * aiti-channels · ACP server（P3 核心）——pi-web 作为 agent provider
 *
 * Agent Client Protocol（agentclientprotocol.com）JSON-RPC 2.0，newline-delimited，
 * 监听 Unix socket：<extDataDir>/acp/<instanceId>.sock。
 *
 * 链路：钉钉/飞书 → cc-connect（type=acp 项目）→ spawn 薄连接器
 *       bin/aiti-acp-connector.mjs（stdio ⇄ 本 socket 字节双向转发）→ 这里
 *       → lib/acp-bridge.ts → pi-web 真会话（方案 M 进程内）。
 *
 * agent 归属：ACP server 在 pi-web 进程内常驻（扩展 server 生命周期），
 * cc-connect 只 spawn 几 KB 连接器——pi 进程全部归 aiti 管（用户核心诉求，
 * docs/aiti-channels-extension-plan.md §3.5.5 方式二）。
 *
 * 实现的方法面（对照 cc-connect agent/acp client 源码逐一核对）：
 *   initialize        → protocolVersion 1 + loadSession 能力声明
 *   session/new       → 建桥接会话 {sessionId}
 *   session/load      → 按 sessionId 重挂（pi-web 重启后按 sessionFile 复原）
 *   session/prompt    → 文本入会话，流式经 session/update 回，轮末回 {stopReason}
 *   session/set_mode  → 未声明 modes，容错回成功
 *   session/cancel    → 通知：打断当前轮
 * 反向请求（server → client）：session/request_permission 人闸管道——桥在收到
 *   会话的 interaction_request 事件时向客户端（cc-connect）发起，IM 弹批准卡，
 *   响应经本连接回灌。pi 会话目前无审批事件（pi SDK 无审批闸），管道先行就位。
 * 客户端能力声明 fs/terminal 均 false（cc-connect 实测如此），不涉及 fs/terminal 反向请求。
 */
import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir, platform } from "node:os";
import { extDir, extensionsRoot, prodWebRoot } from "@aiti-ai/ext-shared/paths";
import { createHash } from "node:crypto";
import * as bridge from "./acp-bridge.js";
import { readConfigFile } from "./config.js";
export const ACP_PROTOCOL_VERSION = 1;
export const ACP_AGENT_INFO = { name: "aiti-piweb", title: "AITI Agent (pi-web)", version: bridge.ACP_BRIDGE_VERSION };
const IS_WIN = platform() === "win32";
/** dataDir channel of our own: pi-web hot reload can leave index.ts and this
 *  module holding DIFFERENT lib/manager.ts evaluations (module-level
 *  _dataDir state invisible across copies), which silently sent path and
 *  registry resolution to fallbacks. index.ts calls setDataDir() at load;
 *  before that the conventional cache layout applies. */
let _dataDir = "";
export function setDataDir(d) {
    _dataDir = d || "";
    // Keep the session registry on the same root as the sockets (see
    // acp-bridge.setRegistryDir: a split manager-module copy used to disagree).
    bridge.setRegistryDir(_dataDir);
}
function dataDir() {
    return _dataDir || extDir("aiti-channels").cache;
}
let _configPath = "";
export function setConfigPath(p) { _configPath = p || ""; }
function configPath() {
    return _configPath || path.join(homedir(), ".config", "cc-connect.toml");
}
/**
 * Per-project model preference for `cwd`, read back from the cc-connect config.toml —
 * the same file the `model-pref-set` route edits surgically (an `model = "…"` line in the
 * project's block). Read-only; returns null when the project or the model line is absent.
 */
export function readSessionModelPref(cwd) {
    let raw = "";
    try {
        raw = fs.readFileSync(configPath(), "utf8");
    }
    catch {
        return null;
    }
    if (!raw.trim() || !cwd)
        return null;
    const unquote = (v) => {
        const t = v.trim();
        if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
            try {
                return JSON.parse(t);
            }
            catch {
                return t.slice(1, -1);
            }
        }
        return t;
    };
    // Walk [[projects]] blocks; a block spans until the next block header. Dotted
    // single-bracket sub-tables ([projects.agent.options]) stay inside the block,
    // matching where model-pref-set may insert the model line.
    let inProjects = false, blockMatches = false, model = null;
    for (const line of raw.split("\n")) {
        if (/^\s*\[\[projects/.test(line)) {
            if (blockMatches)
                return model;
            inProjects = true;
            blockMatches = false;
            model = null;
            continue;
        }
        if (!inProjects)
            continue;
        const wd = /^\s*work_dir\s*=\s*(.+?)\s*$/.exec(line);
        if (wd)
            blockMatches = unquote(wd[1]) === cwd;
        const mo = /^\s*model\s*=\s*(.+?)\s*$/.exec(line);
        if (mo && blockMatches && model === null)
            model = unquote(mo[1]);
    }
    return blockMatches ? model : null;
}
/** Per-cwd session model/thinking preferences (same defaults as the wizard model picker).
 *  state-layer file (user intent — survives cache clears); index.ts injects the
 *  real stateDir path via setPrefsPath() at load. Read failures degrade silently
 *  to the pi-web default model. */
function projectAgentOptsFor(cwd, configPath) {
    try {
        const cfg = JSON.parse(JSON.stringify(readConfigFile(configPath)));
        for (const p of (cfg?.projects || [])) {
            const opts = (p.agent || {});
            const wd = String(opts.work_dir || "");
            if (wd && (cwd === wd || cwd.startsWith(wd + "/"))) {
                const m = typeof opts.model === "string" ? opts.model : undefined;
                const b = typeof opts.backend === "string" ? opts.backend : undefined;
                const t = typeof opts.thinking === "string" ? opts.thinking : undefined;
                if (m || b || t)
                    return { model: m, backend: b, thinking: t };
                return undefined;
            }
        }
    }
    catch { /* config unreadable → no opts */ }
    return undefined;
}
/**
 * Connector binary path passed to cc-connect's config.toml.
 *
 * Resolved from the active extension layer (so an isolated instance uses its own copy), with
 * the production layer as a fallback: the connector is shared by dev and prod, and a dev
 * instance that was not deployed with bin/ must still find the production copy.
 */
export function connectorBin() {
    const active = path.join(extensionsRoot(), "aiti-channels", "bin", "aiti-acp-connector.mjs");
    if (fs.existsSync(active))
        return active;
    return path.join(prodWebRoot(), "extensions", "aiti-channels", "bin", "aiti-acp-connector.mjs");
}
/**
 * ACP 传输端点。Windows 走命名管（`\\.\pipe\aiti-channels-acp-<dataDir摘要>-<id>`——Node/libuv
 * 的 listen/connect 在 win 只认命名管语义，文件路径 UDS 实测 EACCES；样板
 * _shared/aiti-attach-agent/bridge-registry.ts:104）；POSIX 走 UDS 文件。
 * 管名必须掺 dataDir 摘要：同一机器 dev/prod 双 pi-web 实例各有独立 dataDir → 各自独立管。
 * （第一版用裸 instanceId，双实例同名管互踩——prod 启动探活探到 dev 持有的管就静默跳过，
 * 面板 listening:false 且日志零输出，2026-09-19 真机踩坑。）
 * 连接器（node net.connect）与 config-gen 的 TOML 转义（JSON.stringify）对管路径原样兼容。
 */
export function acpSocketPath(instanceId) {
    if (IS_WIN) {
        const tag = createHash("sha1").update(dataDir().toLowerCase()).digest("hex").slice(0, 8);
        return `\\\\.\\pipe\\aiti-channels-acp-${tag}-${instanceId}`;
    }
    return path.join(dataDir(), "acp", `${instanceId}.sock`);
}
function isNamedPipe(p) {
    return p.startsWith("\\\\.\\pipe\\");
}
/** TCP listen port resolution order (see cc-connect-acp-tcp-transport-plan.md §3):
 *  1. instance config `acpTcpPort` (instances.json, set via the instance save API)
 *  2. env AITI_ACP_TCP_PORT (test/ops override for this pi-web process)
 *  3. derived: stable hash of the instance id into 29000-29999
 * On POSIX the derived port does NOT enable TCP by itself (unix stays the
 * default there); on Windows TCP is always on — it is the native piweb
 * transport, listening alongside the named pipe. */
/** Explicit sources only (instance config + env) — used to distinguish "the
 *  user chose this port" (conflict = hard error) from the derived default
 *  (conflict = increment retry). */
export function acpTcpPortConfigured(instanceId) {
    try {
        const raw = fs.readFileSync(path.join(dataDir(), "instances.json"), "utf8");
        const list = JSON.parse(raw);
        const inst = (Array.isArray(list) ? list : []).find((i) => i?.id === instanceId);
        if (inst && Number.isFinite(inst.acpTcpPort) && Number(inst.acpTcpPort) > 0)
            return Number(inst.acpTcpPort);
    }
    catch { /* registry unreadable → fall through */ }
    const env = Number(process.env.AITI_ACP_TCP_PORT);
    if (Number.isFinite(env) && env > 0)
        return env;
    return null;
}
export function acpTcpPort(instanceId) {
    const configured = acpTcpPortConfigured(instanceId);
    if (configured)
        return configured;
    if (!IS_WIN)
        return null;
    return 29000 + (createHash("sha1").update(instanceId).digest().readUInt32BE(0) % 10000);
}
function tcpEndpoint(instanceId, port) {
    return { transport: "tcp", socket: `tcp://127.0.0.1:${port}`, port };
}
/** All endpoints this instance should serve. The legacy pipe/unix endpoint
 *  always stays (connector fallback + type=acp chain keep working); TCP is
 *  added on Windows (native chain) and wherever a port is explicitly set. */
export function acpEndpoints(instanceId) {
    const eps = [{ transport: IS_WIN ? "pipe" : "unix", socket: acpSocketPath(instanceId) }];
    const port = acpTcpPort(instanceId);
    if (port)
        eps.push(tcpEndpoint(instanceId, port));
    return eps;
}
/** Primary endpoint: what config-gen hands to the native piweb chain. TCP when
 *  present (Windows / explicitly configured), else the legacy path. */
export function primaryEndpoint(instanceId) {
    const eps = acpEndpoints(instanceId);
    return eps.find((e) => e.transport === "tcp") ?? eps[0];
}
/** Dial an endpoint for the liveness probe (transport-aware). */
function probeConnect(ep) {
    return new Promise((resolve) => {
        const c = ep.transport === "tcp"
            ? net.connect({ host: "127.0.0.1", port: ep.port ?? 0 })
            : net.connect(ep.socket);
        const done = (v) => { try {
            c.destroy();
        }
        catch { /* ignore */ } resolve(v); };
        c.once("connect", () => done(true));
        c.once("error", () => done(false));
        setTimeout(() => done(false), 500);
    });
}
/** 反向请求（request_permission 等人闸）等 IM 用户的耐心上限；超时按取消处理。
 *  env 覆盖仅供测试演练/运维调参（如 AITI_ACP_CALL_TIMEOUT_MS=3000 做超时注入）。 */
const CLIENT_CALL_TIMEOUT_MS = Number(process.env.AITI_ACP_CALL_TIMEOUT_MS) || 10 * 60 * 1000;
class AcpConnection {
    instanceId;
    conn;
    buf = "";
    closed = false;
    nextReqId = 1;
    /** 我们发出去的反向请求（session/request_permission）；连接断开/超时统一拒绝 */
    pendingCalls = new Map();
    constructor(instanceId, conn) {
        this.instanceId = instanceId;
        this.conn = conn;
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => this.onData(chunk));
        conn.on("error", () => { this.closed = true; this.rejectAllPending(new Error("connection error")); });
        conn.on("close", () => { this.closed = true; this.rejectAllPending(new Error("connection closed")); });
    }
    onData(chunk) {
        this.buf += chunk;
        let idx;
        while ((idx = this.buf.indexOf("\n")) >= 0) {
            const line = this.buf.slice(0, idx).trim();
            this.buf = this.buf.slice(idx + 1);
            if (line)
                this.handleLine(line);
        }
    }
    write(obj) {
        if (this.closed)
            return;
        try {
            this.conn.write(JSON.stringify(obj) + "\n");
        }
        catch {
            this.closed = true;
        }
    }
    respond(id, result) { this.write({ jsonrpc: "2.0", id, result }); }
    respondError(id, code, message) { this.write({ jsonrpc: "2.0", id, error: { code, message } }); }
    /** 桥接事件出口：ACP update → session/update 通知 */
    emitFor(acpSessionId) {
        return (update) => {
            this.write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: acpSessionId, update } });
        };
    }
    /**
     * 反向调用：server → client 的 JSON-RPC 请求（当前仅 session/request_permission）。
     * cc-connect 收到后弹 IM 批准卡，用户点击后回 {outcome:{outcome,optionId?}}。
     * 超时/连接断开 reject——调用方（桥）把异常当「无人批准」处理。
     */
    callClient(method, params) {
        if (this.closed)
            return Promise.reject(new Error("connection closed"));
        const id = this.nextReqId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingCalls.delete(id);
                reject(new Error(`${method} timeout（${CLIENT_CALL_TIMEOUT_MS / 1000}s 无响应）`));
            }, CLIENT_CALL_TIMEOUT_MS);
            this.pendingCalls.set(id, { resolve, reject, timer });
            this.write({ jsonrpc: "2.0", id, method, params });
        });
    }
    rejectAllPending(err) {
        for (const [, p] of this.pendingCalls) {
            clearTimeout(p.timer);
            p.reject(err);
        }
        this.pendingCalls.clear();
    }
    /** 路由客户端对我们反向请求的响应（result/error 皆可能） */
    resolvePending(id, msg) {
        const key = typeof id === "number" ? id : Number(id);
        const pending = this.pendingCalls.get(key);
        if (!pending)
            return;
        this.pendingCalls.delete(key);
        clearTimeout(pending.timer);
        if (msg.error)
            pending.reject(new Error(`client error ${msg.error.code}: ${msg.error.message}`));
        else
            pending.resolve(msg.result);
    }
    /**
     * 人闸：向客户端发 session/request_permission（IM 弹批准卡）。
     * 选项固定 allow/reject 各一（allow_once/reject_once），optionId 与桥侧约定：
     * "allow" = 放行，其余（reject/cancelled）= 拒绝。连接断开/超时/响应不识别
     * 都返回 null，调用方按「无人批准」回退。
     */
    async requestPermission(acpSessionId, toolCall) {
        const options = [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
        ];
        try {
            const raw = await this.callClient("session/request_permission", { sessionId: acpSessionId, toolCall, options });
            const out = raw?.outcome;
            if (!out || typeof out.outcome !== "string")
                return null;
            return { outcome: out.outcome === "selected" && out.optionId ? "selected" : "cancelled", optionId: out.optionId };
        }
        catch {
            return null;
        }
    }
    /**
     * ACP configOptions for a session: `model` + `thought_level` (the two ids
     * cc-connect maps onto ModelSwitcher / ReasoningEffortSwitcher). Values are
     * prefixed `provider/modelId`; the current value is the explicit pick, else the
     * live session's state, else the pi-web default.
     */
    async configOptions(sid, preferModel, preferThinking) {
        let meta = null;
        try {
            meta = await bridge.piMeta(this.lastCwd || process.cwd());
        }
        catch { /* degrade: no options */ }
        if (!meta)
            return [];
        const live = await bridge.sessionState(sid);
        const currentModel = preferModel || live?.model || meta.defaults.model || "";
        const currentThinking = preferThinking || live?.thinkingLevel || meta.defaults.thinkingLevel || "";
        const modelOpts = meta.models.map((m) => ({
            value: m.value,
            name: m.name,
            ...(m.description ? { description: m.description } : {}),
        }));
        const levels = meta.thinkingLevels.length ? meta.thinkingLevels : ["off", "low", "medium", "high"];
        return [
            { type: "select", id: "model", name: "Model", currentValue: currentModel, options: modelOpts },
            { type: "select", id: "thought_level", name: "Reasoning", currentValue: currentThinking, options: levels.map((v) => ({ value: v, name: v })) },
        ];
    }
    async handleLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        }
        catch {
            return;
        }
        const { id, method, params } = msg;
        if (!method) {
            // 客户端响应（我们反向请求的 result/error）
            if (id !== undefined && id !== null)
                this.resolvePending(id, msg);
            return;
        }
        const p = params || {};
        if (id === undefined || id === null) {
            // 通知
            if (method === "session/cancel" && typeof p.sessionId === "string") {
                try {
                    await bridge.cancel(p.sessionId);
                }
                catch { /* 尽力 */ }
            }
            return;
        }
        try {
            switch (method) {
                case "initialize": {
                    // Model catalogue rides on `_meta` so a client can render /model without
                    // creating a session (no side effects). Failures degrade to no `_meta`.
                    const cwdHint = this.lastCwd
                        || String(p.cwd || "")
                        || process.cwd();
                    let piMeta;
                    try {
                        piMeta = await bridge.piMeta(cwdHint);
                    }
                    catch (e) {
                        console.log("[aiti-channels][acp] initialize: pi meta unavailable:", e instanceof Error ? e.message : e);
                    }
                    this.respond(id, {
                        protocolVersion: ACP_PROTOCOL_VERSION,
                        agentCapabilities: {
                            loadSession: true,
                            // list/resume are implemented below; advertising them lets standard
                            // ACP clients (cc-connect's generic acp agent) use them too.
                            sessionCapabilities: { list: {}, resume: {} },
                        },
                        agentInfo: ACP_AGENT_INFO,
                        ...(piMeta ? { _meta: { pi: piMeta } } : {}),
                    });
                    break;
                }
                case "session/list": {
                    const cwd = p.cwd ? String(p.cwd) : undefined;
                    const sessions = await bridge.listPiSessions(cwd ? { cwd } : undefined);
                    this.respond(id, { sessions });
                    break;
                }
                case "session/new": {
                    const cwd = String(p.cwd || "");
                    this.lastCwd = cwd;
                    // Model/thinking priority: client `_meta` (an IM /model switch) > project
                    // TOML defaults. Both are optional; the pi-web defaults apply otherwise.
                    const meta = sessionMeta(p._meta);
                    const agentOpts = projectAgentOptsFor(cwd, configPath());
                    const modelRef = meta.model || agentOpts?.model;
                    const thinking = meta.thinkingLevel || agentOpts?.thinking;
                    const runtime = await bridge.createSession(cwd, {
                        ...(agentOpts?.backend ? { backend: agentOpts.backend } : {}),
                        ...(modelRef ? { initialModel: parseModelRef(modelRef) } : {}),
                        ...(thinking ? { thinkingLevel: thinking } : {}),
                    });
                    // The ACP-facing id IS the pi session id: cc-connect stores it as its
                    // AgentSessionID, so /list, /switch and the pi-web UI agree on one id.
                    const sid = runtime.info.piSessionId;
                    console.log(`[aiti-channels][acp] session/new ${this.instanceId}: acp=${runtime.info.acpSessionId.slice(0, 8)} pi=${sid.slice(0, 12)} cwd=${cwd}`);
                    this.respond(id, { sessionId: sid, configOptions: await this.configOptions(sid, modelRef, thinking) });
                    break;
                }
                case "session/load":
                case "session/resume": {
                    const sid = String(p.sessionId || "");
                    const cwd = p.cwd ? String(p.cwd) : undefined;
                    if (cwd)
                        this.lastCwd = cwd;
                    const meta = sessionMeta(p._meta);
                    const runtime = await bridge.reattach(sid, cwd);
                    if (meta.model || meta.thinkingLevel) {
                        await bridge.applyOptions(runtime.info.piSessionId, { model: meta.model, thinkingLevel: meta.thinkingLevel });
                    }
                    console.log(`[aiti-channels][acp] session/${method.split("/")[1]} ${this.instanceId}: in=${sid.slice(0, 8)} pi=${runtime.info.piSessionId.slice(0, 12)}`);
                    this.respond(id, {
                        sessionId: runtime.info.piSessionId,
                        configOptions: await this.configOptions(runtime.info.piSessionId, meta.model, meta.thinkingLevel),
                    });
                    break;
                }
                case "session/set_config_option": {
                    const sid = String(p.sessionId || "");
                    const configId = String(p.configId || p.config_id || "");
                    const value = String(p.value ?? "");
                    if (!sid) {
                        this.respondError(id, -32602, "session/set_config_option: sessionId required");
                        break;
                    }
                    if (configId === "model") {
                        if (!/\//.test(value)) {
                            this.respondError(id, -32602, `model value must be provider/modelId: ${value}`);
                            break;
                        }
                        const r = await bridge.applyOptions(sid, { model: value });
                        if (!r.model) {
                            this.respondError(id, -32000, `model not applied: ${value}`);
                            break;
                        }
                    }
                    else if (configId === "thought_level") {
                        const r = await bridge.applyOptions(sid, { thinkingLevel: value });
                        if (!r.thinkingLevel) {
                            this.respondError(id, -32000, `thought_level not applied: ${value}`);
                            break;
                        }
                    }
                    else {
                        this.respondError(id, -32602, `unknown configId: ${configId}`);
                        break;
                    }
                    this.respond(id, { configOptions: await this.configOptions(sid) });
                    break;
                }
                case "session/prompt": {
                    const sid = String(p.sessionId || "");
                    const text = promptText(p.prompt);
                    console.log(`[aiti-channels][acp] session/prompt ${sid.slice(0, 8)} len=${text.length}`);
                    if (!text) {
                        this.respondError(id, -32602, "empty prompt");
                        break;
                    }
                    // Native commands that pi implements as RPC commands, not prompts.
                    if (/^\/(compact|compress)\s*$/.test(text.trim())) {
                        const ok = await bridge.compact(sid);
                        if (!ok) {
                            this.respondError(id, -32000, "no live session to compact");
                            break;
                        }
                        this.respond(id, { stopReason: "end_turn" });
                        break;
                    }
                    const r = await bridge.prompt(sid, text, this.emitFor(sid), (toolCall) => this.requestPermission(sid, toolCall));
                    if (r.queued) {
                        // Busy: the message is parked in pi's followUp queue. Report it as a
                        // completed turn with `_meta.queued` so the IM client replies
                        // "queued" instead of surfacing a JSON-RPC error.
                        this.respond(id, { stopReason: "end_turn", _meta: { queued: true, queue: r.queue } });
                        break;
                    }
                    // `=== false` (not !r.queued): boolean-literal union members only narrow with strict equality here.
                    if (r.queued === false)
                        this.respond(id, { stopReason: r.stopReason });
                    else
                        this.respond(id, { stopReason: "end_turn" });
                    break;
                }
                case "session/set_mode": {
                    // 未声明 modes；容错回成功（cc-connect 仅在声明过 modes 时才调）
                    this.respond(id, {});
                    break;
                }
                case "_pi/history": {
                    const sid = String(p.sessionId || "");
                    const messages = await bridge.history(sid, Number(p.limit) || 0);
                    if (!messages) {
                        this.respondError(id, -32000, `unknown session: ${sid}`);
                        break;
                    }
                    this.respond(id, { messages });
                    break;
                }
                case "_pi/skills": {
                    const sid = String(p.sessionId || "");
                    this.respond(id, { skills: await bridge.skills(sid) });
                    break;
                }
                case "_pi/memory": {
                    const cwd = String(p.cwd || "") || this.lastCwd || "";
                    this.respond(id, bridge.memoryPaths(cwd));
                    break;
                }
                case "_pi/meta": {
                    const cwd = String(p.cwd || "") || this.lastCwd || process.cwd();
                    const meta = await bridge.piMeta(cwd);
                    this.respond(id, { models: meta.models, thinkingLevels: meta.thinkingLevels, defaults: meta.defaults });
                    break;
                }
                case "_pi/queue": {
                    const sid = String(p.sessionId || "");
                    const r = await bridge.queue(sid, { ...p, action: String(p.action || "list") });
                    this.respond(id, r);
                    break;
                }
                default:
                    console.log(`[aiti-channels][acp] 未支持方法：${method}`);
                    this.respondError(id, -32601, `method not implemented: ${method}`);
            }
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            console.error(`[aiti-channels][acp] ${method} 失败:`, message);
            // Never leak pi's raw RPC wording ("Agent is already processing…") to the
            // chat: the busy case is handled in bridge.prompt, anything left is a real
            // failure with a neutral message.
            this.respondError(id, -32000, humanError(message));
        }
    }
}
/** prompt blocks → 纯文本（cc-connect 只发 text；图片已落盘成路径拼进文本） */
function promptText(blocks) {
    if (typeof blocks === "string")
        return blocks;
    if (!Array.isArray(blocks))
        return "";
    const parts = [];
    for (const b of blocks) {
        if (b && typeof b === "object") {
            const o = b;
            if (o.type === "text" && typeof o.text === "string")
                parts.push(o.text);
        }
        else if (typeof b === "string") {
            parts.push(b);
        }
    }
    return parts.join("\n").trim();
}
/** Client `_meta` on session/new|load: the IM-side model / thinking pick. */
function sessionMeta(meta) {
    if (!meta || typeof meta !== "object")
        return {};
    const o = meta;
    const out = {};
    const model = typeof o.model === "string" ? o.model.trim() : "";
    if (model && model.includes("/"))
        out.model = model;
    const thinking = typeof o.thinkingLevel === "string" ? o.thinkingLevel.trim() : "";
    if (thinking)
        out.thinkingLevel = thinking;
    return out;
}
/** "provider/modelId" → createSession's initialModel shape (provider never has '/'). */
function parseModelRef(ref) {
    const i = ref.indexOf("/");
    if (i <= 0)
        return { provider: "", modelId: ref };
    return { provider: ref.slice(0, i), modelId: ref.slice(i + 1) };
}
/** Neutral, actionable text for -32000: pi's raw RPC wording never reaches a chat. */
function humanError(msg) {
    if (/already processing|streamingBehavior/i.test(msg))
        return "会话正在运行，消息未送达（可重发或 /queue 查看队列）";
    if (/unknown session/i.test(msg))
        return msg;
    if (/__piChannelsSessionIndex|__piLocalSessionFactory/.test(msg))
        return "pi-web 未就绪（需重启 pi-web 使桥接宿主缝生效）";
    if (/cwd 不存在/.test(msg))
        return msg;
    if (/ECONNREFUSED|no such file or directory/i.test(msg))
        return "pi-web 会话不可达";
    return msg;
}
// ---------------------------------------------------------------------------
// server 生命周期（globalThis 单例——reload 复用，socket 不中断）
// ---------------------------------------------------------------------------
const RT_KEY = "__aitiChannelsAcpServers";
function servers() {
    const g = globalThis;
    if (!g[RT_KEY])
        g[RT_KEY] = { servers: new Map() };
    const st = g[RT_KEY];
    // One-time migration of pre-TCP-batch shapes: the old code stored a bare
    // net.Server per instance. Adopting it as a proper legacy handle keeps the
    // live listener serving across hot reloads — dropping it would strand the
    // endpoint (probe sees "alive elsewhere" while nobody new can bind).
    if (!st.__migrated) {
        st.__migrated = true;
        for (const [k, v] of Array.from(st.servers.entries())) {
            if (Array.isArray(v))
                continue;
            const legacy = v;
            if (legacy && typeof legacy.listening === "boolean") {
                const listening = !!legacy.listening;
                st.servers.set(k, listening
                    ? [{ ep: { transport: IS_WIN ? "pipe" : "unix", socket: acpSocketPath(k) }, server: v }]
                    : []);
            }
            else {
                st.servers.delete(k);
            }
        }
    }
    return st;
}
/** Legacy (pipe/unix) listener: same liveness semantics as before — a live
 *  pipe held by another process is a hard double-start error; a stale unix
 *  file is removed. Reuses the in-memory server for the reload race. */
async function listenLegacy(instanceId, ep) {
    const sockPath = ep.socket;
    const pipe = isNamedPipe(sockPath);
    const alive = await probeConnect(ep);
    if (alive) {
        if (pipe)
            throw new Error(`ACP endpoint already held by another process: ${sockPath} (another pi-web process serving the same instance? stop it first)`);
        // unix: alive but not owned in-process — another pi-web on a shared dataDir
        return { ep, server: null };
    }
    if (!pipe) {
        fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 });
        // The ACP protocol surface has no auth: the directory and socket permissions are
        // the only local gate. Tighten a directory created by an older build as well.
        try {
            fs.chmodSync(path.dirname(sockPath), 0o700);
        }
        catch { /* best effort */ }
        try {
            fs.unlinkSync(sockPath);
        }
        catch { /* absent or not a file */ }
    }
    const server = net.createServer((conn) => new AcpConnection(instanceId, conn));
    // Reload race: shutdown's server.close() releases the pipe/file name asynchronously,
    // so an immediate listen() hits EADDRINUSE while the old handle is still draining —
    // and ensureAll only logs, leaving the endpoint dead until the next reload.
    // Retry the same in-memory server a few times; the name frees within ~1-2s.
    await new Promise((resolve, reject) => {
        const attempts = 5;
        const tryListen = (n) => {
            server.once("error", (e) => {
                if (e.code === "EADDRINUSE" && n < attempts)
                    setTimeout(() => tryListen(n + 1), 500);
                else
                    reject(e);
            });
            server.listen(sockPath, () => {
                // Owner-only socket (default would be 0775, letting any local user drive the
                // sessions). Same rule as pi-web-bridge's TUI socket; Windows named pipes
                // already isolate by ACL.
                if (!pipe) {
                    try {
                        fs.chmodSync(sockPath, 0o600);
                    }
                    catch { /* best effort */ }
                }
                resolve();
            });
        };
        tryListen(1);
    });
    return { ep, server };
}
/** TCP listener on 127.0.0.1 only — the ACP protocol surface has no auth, so
 *  the port must never be exposed beyond loopback (same constraint as the
 *  cc-connect api_addr patch). An explicitly configured port that is taken is
 *  a hard error; a derived port colliding with anything increments up to 10
 *  times (probe says alive, or bind hits EADDRINUSE). */
async function listenTcp(instanceId, want, explicit) {
    let port = want.port;
    for (let attempt = 0; attempt <= (explicit ? 5 : 10); attempt++) {
        const ep = tcpEndpoint(instanceId, port);
        if (await probeConnect(ep)) {
            if (explicit)
                throw new Error(`ACP TCP port ${port} already served by another process (acpTcpPort explicit — pick another port)`);
            port += 1;
            continue;
        }
        const server = net.createServer((conn) => new AcpConnection(instanceId, conn));
        const bound = await new Promise((resolve) => {
            server.once("error", (e) => resolve(e.code || "error"));
            server.listen({ host: "127.0.0.1", port }, () => resolve(null));
        });
        if (!bound)
            return { ep, server };
        if (explicit && attempt >= 5)
            throw new Error(`ACP TCP port ${port} unavailable: ${bound} (acpTcpPort explicit — pick another port)`);
        try {
            server.close();
        }
        catch { /* not open */ }
        port += 1;
    }
    throw new Error(`ACP TCP: no free port near ${want.port} (tried +${explicit ? 5 : 10})`);
}
/** Start (or reconcile) all endpoints for one instance. Safe to call again
 *  after a config change: already-listening transports are left untouched,
 *  missing ones (e.g. TCP enabled later without a pi-web restart) start here. */
export async function startAcpServer(instanceId) {
    const eps = acpEndpoints(instanceId);
    const primary = eps.find((e) => e.transport === "tcp") ?? eps[0];
    const existing = (servers().servers.get(instanceId) ?? []).filter((h) => h.server && h.server.listening);
    const have = new Set(existing.map((h) => h.ep.transport));
    const wasComplete = eps.every((e) => have.has(e.transport));
    if (wasComplete)
        return { ok: true, socket: primary.socket, already: true };
    const handles = [...existing];
    const errors = [];
    for (const ep of eps) {
        if (have.has(ep.transport))
            continue;
        try {
            const h = ep.transport === "tcp"
                ? await listenTcp(instanceId, ep, acpTcpPortConfigured(instanceId) !== null)
                : await listenLegacy(instanceId, ep);
            if (h.server)
                handles.push(h);
        }
        catch (e) {
            errors.push(`${ep.transport}: ${e instanceof Error ? e.message : e}`);
        }
    }
    servers().servers.set(instanceId, handles);
    const served = handles.map((h) => h.ep.socket).join(" + ");
    const primaryServed = handles.find((h) => h.ep.transport === primary.transport) ?? handles[0];
    if (errors.length) {
        console.error(`[aiti-channels][acp] server partial start (instance ${instanceId}): ${errors.join("; ")}`);
        if (!handles.length)
            throw new Error(errors.join("; "));
        return { ok: true, socket: primaryServed?.ep.socket ?? primary.socket, already: wasComplete, error: errors.join("; ") };
    }
    console.log(`[aiti-channels][acp] server listening ${served} (instance ${instanceId})`);
    return { ok: true, socket: primary.socket, already: wasComplete };
}
export function stopAcpServer(instanceId) {
    const handles = servers().servers.get(instanceId);
    if (!handles)
        return false;
    servers().servers.delete(instanceId);
    for (const h of handles) {
        try {
            h.server.close();
        }
        catch { /* best effort */ }
    }
    if (!isNamedPipe(acpSocketPath(instanceId))) {
        try {
            fs.unlinkSync(acpSocketPath(instanceId));
        }
        catch { /* best effort */ }
    }
    return true;
}
export function stopAllAcpServers() {
    for (const id of [...servers().servers.keys()])
        stopAcpServer(id);
}
/** Cross-process endpoint probe for status: alive while this process is not
 *  listening = another pi-web instance serves the same shared dataDir (the
 *  155-box PI_WEB_DATA_DIR dual-instance shape). */
function endpointAlive(ep) {
    return probeConnect(ep);
}
export async function acpStatus(instanceId) {
    const handles = servers().servers.get(instanceId) ?? [];
    const eps = acpEndpoints(instanceId);
    const primary = eps.find((e) => e.transport === "tcp") ?? eps[0];
    const endpoints = [];
    for (const ep of eps) {
        const h = handles.find((x) => x.ep.transport === ep.transport);
        const shown = h ? h.ep : ep; // actual bound endpoint (port may have shifted on derived collision)
        const listening = !!(h && h.server && h.server.listening);
        const alive = listening ? true : await endpointAlive(ep);
        endpoints.push({
            transport: shown.transport,
            socket: shown.socket,
            port: shown.port,
            listening,
            endpointAlive: alive,
            ownedByOther: !listening && alive,
        });
    }
    const primaryEntry = endpoints.find((e) => e.transport === primary.transport);
    return {
        listening: primaryEntry.listening,
        /** this process not listening but endpoint alive (held by another instance) */
        endpointAlive: primaryEntry.endpointAlive,
        ownedByOther: primaryEntry.ownedByOther,
        /** primary endpoint — tcp://127.0.0.1:<port> when TCP is on, else the legacy path */
        socket: primary.socket,
        transport: primary.transport,
        port: primary.port ?? null,
        endpoints,
        connector: connectorBin(),
        connectorExists: fs.existsSync(connectorBin()),
        sessions: bridge.listSessions().map((s) => ({
            acpSessionId: s.acpSessionId,
            piSessionId: s.piSessionId,
            cwd: s.cwd,
            createdAt: s.createdAt,
            live: !!bridge.getRuntime(s.acpSessionId)?.wrapper?.isAlive(),
        })),
    };
}
/** 启动全部实例的 server（startup 调；失败只记日志不阻塞扩展启动） */
export async function ensureAll(instanceIds) {
    for (const id of instanceIds) {
        try {
            await startAcpServer(id);
        }
        catch (e) {
            console.error(`[aiti-channels][acp] 实例 ${id} server 启动失败:`, e instanceof Error ? e.message : e);
        }
    }
}
