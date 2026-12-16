/**
 * aiti-channels · ACP 会话 ↔ pi-web 会话桥接（P4 核心）
 *
 * 方向：cc-connect（IM 消息）→ 连接器 → 本扩展 ACP server → 这里 → pi-web 真会话。
 * 桥目标 = pi-web 进程内本地会话（方案 M）：经 globalThis.__piLocalSessionFactory
 * （pi-web instrumentation 安装，lib/rpc-manager.ts installLocalSessionFactory）
 * 创建/打开真实 pi 会话——落盘、索引、UI 全部原生，用户可在 pi-web 界面同时查看/互动。
 *
 * 会话映射：一个 ACP session = 一个 pi-web 会话（cc-connect 每个 IM 会话 spawn
 * 一个连接器进程 → session/new 一次）。映射持久化在 <dataDir>/acp/sessions.json，
 * pi-web 重启后 session/load 可按 sessionFile 重开（registry 命中时直接复用 UI
 * 已打开的 wrapper——同一个会话，UI 与 IM 双端全互动）。
 *
 * 事件翻译（pi 词汇表 → ACP session/update）：
 *   message_update(text_delta)            → agent_message_chunk
 *   tool_execution_start                  → tool_call (in_progress)
 *   tool_execution_update                 → tool_call_update (in_progress + 输出)
 *   tool_execution_end                    → tool_call_update (completed/failed)
 *   agent_settled / aborted               → prompt 完成（end_turn / cancelled）
 *
 * 工具审批：桥有 session/request_permission 全套管道（协议面见 acp-server.ts）——
 * 收到会话的 interaction_request 事件时向 ACP 客户端（cc-connect）发起反向请求，
 * IM 弹批准卡，决定经 wrapper.respondInteraction?.() 回灌。pi 会话目前没有审批
 * 事件（pi SDK 无审批闸），所以今天这条链路处于待命状态：管道就位，等 pi 侧
 * 事件出现即生效（事件形状按 pi-web SessionHandle 事件流契约 type="interaction_request"）。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDir, extDir } from "@aiti-ai/ext-shared/paths";
import { randomUUID } from "node:crypto";
import { getDataDir } from "./manager.js";
export const ACP_BRIDGE_VERSION = "0.2.0";
const MAX_TOOL_CONTENT = 2000;
function backendFactory() {
    return globalThis.__piChannelsBackendFactory ?? null;
}
/** Adapt an external-backend session handle (AcpHandle-shaped: prompt/subscribe/
 *  abort/alive/isRunning/respondInteraction/id) to the bridge's WrapperLike —
 *  the AcpHandle's event contract (message_update/message_end/interaction_request/
 *  agent_settled) is exactly what attach() translates (reserved since v2). */
function handleAsWrapper(handle) {
    return {
        sessionId: handle.id,
        onEvent: (l) => handle.subscribe(l),
        send: async (command) => {
            if (command.type === "prompt")
                await handle.prompt(String(command.message ?? ""));
            else if (command.type === "abort")
                await handle.abort();
        },
        isAlive: () => handle.alive(),
        isRunning: () => handle.isRunning(),
        respondInteraction: (requestId, answer) => handle.respondInteraction(requestId, answer),
    };
}
function factory() {
    const f = globalThis.__piLocalSessionFactory;
    if (!f) {
        throw new Error("__piLocalSessionFactory 未安装：pi-web 未加载 lib/rpc-manager（主 realm），或 pi-web 未重启使顶层 install 生效");
    }
    return f;
}
/** Registry root override. acp-server.setDataDir() sets it so the whole ACP stack
 *  (sockets + session registry) agrees on one dataDir even when hot reload splits
 *  the manager module into per-importer copies — otherwise the registry can land
 *  in the default location while the sockets live elsewhere. */
let _registryDir = "";
export function setRegistryDir(dir) { _registryDir = dir || ""; }
function registryFile() {
    // Fallback matches acp-server.acpSocketPath's homedir default: a relative path
    // would drop the registry into the pi-web process cwd (e.g. a source tree).
    const base = _registryDir || getDataDir() || extDir("aiti-channels").config;
    return path.join(base, "acp", "sessions.json");
}
function readRegistry() {
    try {
        const raw = JSON.parse(fs.readFileSync(registryFile(), "utf8"));
        return Array.isArray(raw) ? raw : [];
    }
    catch {
        return [];
    }
}
function writeRegistry(list) {
    const file = registryFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(list, null, 2));
}
// 无版本号 key：reload 复用同一运行时（旧桥闭包继续服务已连连接器，socket 不断）
const RT_KEY = "__aitiChannelsAcpBridge";
function rt() {
    const g = globalThis;
    if (!g[RT_KEY])
        g[RT_KEY] = { sessions: new Map() };
    return g[RT_KEY];
}
// ---------------------------------------------------------------------------
// 事件翻译
// ---------------------------------------------------------------------------
function textDeltaOf(ev) {
    // 只处理 assistant 消息（user message 也会发 message_update，要过滤）
    const role = ev.message?.role || ev.role;
    if (role && role !== "assistant")
        return null;
    // 规范化形状（handle 层）：{ delta: string }
    if (typeof ev.delta === "string")
        return ev.delta;
    // pi 原生形状：{ assistantMessageEvent: { type: "text_delta", delta } }
    const ame = ev.assistantMessageEvent;
    if (ame && ame.type === "text_delta" && typeof ame.delta === "string")
        return ame.delta;
    return null;
}
/** message_end 完整文本（reasoning 模型等不流式 text delta 时，本轮回复只在 message_end；仅 assistant） */
function messageEndText(ev) {
    const role = ev.message?.role || ev.role;
    if (role && role !== "assistant")
        return null;
    if (typeof ev.text === "string" && ev.text)
        return ev.text;
    const msg = ev.message;
    const text = msg?.content?.find((b) => b.type === "text")?.text;
    return text || null;
}
const KIND_MAP = [
    [/read/i, "read"],
    [/edit|write|patch/i, "edit"],
    [/bash|exec|run/i, "execute"],
    [/grep|glob|find|search|ls|tree/i, "search"],
    [/fetch|http|web/i, "fetch"],
    [/think|plan/i, "think"],
];
function kindOf(toolName) {
    for (const [re, kind] of KIND_MAP)
        if (re.test(toolName))
            return kind;
    return "other";
}
function truncate(s) {
    return s.length > MAX_TOOL_CONTENT ? s.slice(0, MAX_TOOL_CONTENT) + "…(截断)" : s;
}
function toolContent(text) {
    if (text === undefined || text === null || text === "")
        return undefined;
    const s = typeof text === "string" ? text : JSON.stringify(text);
    if (!s)
        return undefined;
    return [{ type: "content", content: { type: "text", text: truncate(s) } }];
}
/** pi 工具事件 → ACP update（message_update/message_end 在 attach 分流处理，不在此） */
function translateEvent(ev) {
    const type = String(ev.type ?? "");
    if (type === "tool_execution_start") {
        const toolName = String(ev.toolName ?? "tool");
        return {
            sessionUpdate: "tool_call",
            toolCallId: String(ev.toolCallId ?? randomUUID()),
            title: `${toolName} ${truncate(JSON.stringify(ev.args ?? {}))}`,
            kind: kindOf(toolName),
            status: "in_progress",
            rawInput: ev.args ?? {},
        };
    }
    if (type === "tool_execution_update") {
        return {
            sessionUpdate: "tool_call_update",
            toolCallId: String(ev.toolCallId ?? ""),
            status: "in_progress",
            ...(toolContent(ev.partialResult) ? { content: toolContent(ev.partialResult) } : {}),
        };
    }
    if (type === "tool_execution_end") {
        const result = ev.result;
        const text = result && typeof result === "object" && "output" in result ? result.output : ev.result;
        return {
            sessionUpdate: "tool_call_update",
            toolCallId: String(ev.toolCallId ?? ""),
            status: ev.isError ? "failed" : "completed",
            ...(toolContent(text) ? { content: toolContent(text) } : {}),
        };
    }
    return null;
}
/** turn 结束判定：settled / aborted / agent_end /（错误收尾） */
function isTurnEnd(type) {
    return type === "agent_settled" || type === "agent_end";
}
// ---------------------------------------------------------------------------
// 核心操作
// ---------------------------------------------------------------------------
function attach(runtime, wrapper) {
    runtime.wrapper = wrapper;
    runtime.unsubscribe?.();
    runtime.unsubscribe = wrapper.onEvent((ev) => {
        const type = String(ev.type ?? "");
        const emit = (u) => { if (runtime.emit)
            try {
                runtime.emit(u);
            }
            catch { /* 连接断不影响会话 */ } };
        // 文本流式：message_update text delta → agent_message_chunk
        if (type === "message_update") {
            const delta = textDeltaOf(ev);
            if (delta) {
                runtime.emittedText = true;
                emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta } });
            }
            return;
        }
        // message_end fallback：本轮没经 delta 流式（reasoning 模型等）→ 发完整文本作单 chunk。
        // 另：backend 会话（AcpHandle）的工具调用也经 message_end 进来（assistant.toolCall
        // 块 / toolResult 消息）→ 映射为 ACP tool_call / tool_call_update 帧（IM 显示进度）。
        if (type === "message_end") {
            if (!runtime.emittedText) {
                const text = messageEndText(ev);
                if (text) {
                    runtime.emittedText = true;
                    emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
                }
            }
            // backend tool-call blocks → ACP tool_call frames
            const msg = ev.message;
            for (const block of (msg?.content || [])) {
                if (block.type !== "toolCall")
                    continue;
                const toolCallId = String(block.toolCallId ?? "");
                const toolName = String(block.toolName ?? "tool");
                const rawInput = block.input;
                const inputText = rawInput ? JSON.stringify(rawInput).slice(0, 400) : "";
                emit({ sessionUpdate: "tool_call", toolCallId, title: toolName, kind: KIND_MAP.find(([re]) => re.test(toolName))?.[1] || "other", content: { type: "content", content: [{ type: "text", text: inputText }] } });
            }
            const role = (msg?.role || "").toLowerCase();
            if (role === "toolresult") {
                const toolCallId = String(msg.toolCallId ?? "");
                if (toolCallId) {
                    const isError = !!msg.isError;
                    const outText = (msg?.content || []).map((c) => c.text || "").join("").slice(0, 2000);
                    emit({ sessionUpdate: "tool_call_update", toolCallId, status: isError ? "failed" : "completed", content: { type: "content", content: [{ type: "text", text: outText.slice(0, 600) }] } });
                }
            }
            return;
        }
        // 人闸：会话请求工具授权 → ACP 反向请求（IM 批准卡）→ 决定回灌会话。
        // pi 会话目前不发该事件（无审批闸）；事件形状按 SessionHandle 事件流契约预留。
        if (type === "interaction_request" && (ev.kind === "tool_auth" || ev.kind === "permission")) {
            void handlePermissionRequest(runtime, ev);
            return;
        }
        // 工具事件
        if (type.startsWith("tool_execution")) {
            const update = translateEvent(ev);
            if (update)
                emit(update);
            return;
        }
        if (isTurnEnd(type)) {
            runtime.emittedText = false; // reset for next turn
            if (runtime.settle) {
                const settle = runtime.settle;
                runtime.settle = null;
                runtime.emit = null;
                runtime.permissionAsk = null;
                settle({ stopReason: runtime.aborted ? "cancelled" : "end_turn" });
            }
        }
    });
}
/**
 * 人闸触发点：interaction_request 事件（tool_auth）→ ACP session/request_permission（IM 卡）
 * → 决定回灌 wrapper.respondInteraction。ACP 连接离线（无 IM 在看）或请求失败时
 * 不产生决定，pi 侧行为不受影响（今天=等价无操作；未来 pi 有审批闸时由 pi 侧
 * 超时策略接管）。
 */
async function handlePermissionRequest(runtime, ev) {
    const ask = runtime.permissionAsk;
    const requestId = String(ev.requestId ?? "");
    if (!ask) {
        console.log(`[aiti-channels][acp] permission ${requestId.slice(0, 8)} 无 ACP 连接在看（无 IM 人闸），跳过`);
        return;
    }
    const input = (ev.input ?? {});
    const toolCall = {
        toolCallId: requestId || randomUUID(),
        title: String(ev.toolName ?? ev.prompt ?? "permission"),
        kind: "other",
        rawInput: input,
    };
    const outcome = await ask(toolCall);
    const allow = outcome?.outcome === "selected" && outcome.optionId === "allow";
    console.log(`[aiti-channels][acp] permission ${toolCall.toolCallId.slice(0, 8)} IM 决定=${allow ? "allow" : "deny/none"}`);
    const respond = runtime.wrapper?.respondInteraction?.bind(runtime.wrapper);
    if (!respond) {
        console.log(`[aiti-channels][acp] permission ${toolCall.toolCallId.slice(0, 8)} wrapper 无 respondInteraction 能力（pi 侧暂无审批闸），决定无处回灌`);
        return;
    }
    try {
        await respond(requestId, allow
            ? { action: "accept" }
            : { action: "decline", message: "IM 侧拒绝（aiti-channels 人闸）" });
    }
    catch (e) {
        console.error(`[aiti-channels][acp] permission 回灌失败:`, e instanceof Error ? e.message : e);
    }
}
/**
 * 人闸直入口（供未来 pi 侧事件源 / 测试调用）：对该桥接会话发起一次 IM 批准卡。
 * 返回 null = 没有 ACP 连接在线（没人能批准）。
 */
export function requestPermission(acpSessionId, toolCall) {
    const runtime = rt().sessions.get(acpSessionId);
    if (!runtime?.permissionAsk)
        return Promise.resolve(null);
    return runtime.permissionAsk(toolCall);
}
export function listSessions() {
    return readRegistry();
}
/**
 * Resolve a bridge runtime by either id domain: our internal key is the
 * original acpSessionId, but from v0.3.0 the ACP-facing session id IS the pi
 * session id (cc-connect's AgentSessionID, pi-web UI row and transcript all
 * agree). acp-server always passes the id the client used, so every entry point
 * goes through here.
 */
export function resolveRuntime(anyId) {
    const direct = rt().sessions.get(anyId);
    if (direct)
        return direct;
    for (const runtime of rt().sessions.values()) {
        if (runtime.info.piSessionId === anyId || runtime.info.acpSessionId === anyId)
            return runtime;
    }
    return undefined;
}
export function getRuntime(acpSessionId) {
    return resolveRuntime(acpSessionId);
}
/** session/new：新建 pi-web 会话（cwd 必须存在） */
export async function createSession(cwd, sessionOpts) {
    if (!cwd || !fs.existsSync(cwd))
        throw new Error(`cwd 不存在：${cwd}`);
    // ── Phase B: non-local backend → session-provider hosting layer ──
    const bf = backendFactory();
    if (sessionOpts?.backend && bf) {
        const handle = (await bf.create({
            providerType: sessionOpts.backend,
            cwd,
            model: sessionOpts.initialModel ? { provider: sessionOpts.initialModel.provider, id: sessionOpts.initialModel.modelId } : undefined,
        }));
        const wrapper = handleAsWrapper(handle);
        const info = {
            acpSessionId: randomUUID(),
            piSessionId: handle.id,
            sessionFile: "",
            cwd,
            createdAt: new Date().toISOString(),
            backend: sessionOpts.backend,
        };
        const runtime = { info, wrapper, unsubscribe: null, emit: null, permissionAsk: null, settle: null, aborted: false, emittedText: false };
        attach(runtime, wrapper);
        rt().sessions.set(info.acpSessionId, runtime);
        writeRegistry([...readRegistry().filter((x) => x.acpSessionId !== info.acpSessionId), info]);
        console.log(`[aiti-channels][acp] backend session (cwd=${cwd.slice(0, 40)}): backend=${sessionOpts.backend} id=${handle.id.slice(0, 12)}`);
        return runtime;
    }
    const f = factory();
    const tempKey = `__acp__${randomUUID()}`;
    // per-cwd model preference (wizard model picker defaults) → startRpcSession
    // options; allowInitialModelFallback so a retired model never blocks creation
    const startOpts = {};
    const model = sessionOpts?.initialModel;
    if (model) {
        startOpts.initialModel = model;
        startOpts.allowInitialModelFallback = true;
    }
    if (sessionOpts?.thinkingLevel)
        startOpts.thinkingLevel = sessionOpts.thinkingLevel;
    if (Object.keys(startOpts).length) {
        console.log(`[aiti-channels][acp] session model options applied (cwd=${cwd.slice(0, 40)}): ${JSON.stringify(startOpts)}`);
    }
    const { session: wrapper } = await f.start(tempKey, "", cwd, startOpts);
    const sessionFile = wrapper?.inner?.sessionManager?.getSessionFile?.() ?? "";
    const info = {
        acpSessionId: randomUUID(),
        piSessionId: wrapper.sessionId,
        sessionFile,
        cwd,
        createdAt: new Date().toISOString(),
    };
    const runtime = { info, wrapper: null, unsubscribe: null, emit: null, permissionAsk: null, settle: null, aborted: false, emittedText: false };
    attach(runtime, wrapper);
    rt().sessions.set(info.acpSessionId, runtime);
    writeRegistry([...readRegistry().filter((x) => x.acpSessionId !== info.acpSessionId), info]);
    return runtime;
}
/** session/load：按 acpSessionId 重挂（pi-web 重启后 / 已有 runtime 复用） */
export async function reattach(anyId, cwd) {
    const existing = resolveRuntime(anyId);
    if (existing && existing.wrapper?.isAlive())
        return existing;
    const registry = readRegistry();
    const info = registry.find((x) => x.acpSessionId === anyId)
        ?? registry.find((x) => x.piSessionId === anyId);
    if (!info) {
        // Not in the registry (pi-web restart with a wiped data dir, or an IM /switch
        // to a session the bridge never opened). Ask the host for the file: a pi
        // session id is enough, and a wrong/unknown id must FAIL here — starting a
        // fresh session would silently replace the user's conversation with an empty
        // shell under the same id.
        const piId = anyId;
        if (!/^[0-9a-fA-F-]{8,}$/.test(piId))
            throw new Error(`unknown session: ${anyId}`);
        // Host catalogue lookup by id (cwd-agnostic: /switch carries no cwd). The
        // catalogue is this instance's index, which can lag behind files written by
        // another process (TUI bridge, a previous pi-web incarnation) — fall back to
        // the targeted header scan before declaring the session unknown.
        const host = hostIndex();
        const hit = (await host.list()).find((s) => s.sessionId === piId);
        const resolved = hit ? hit.filePath : await host.resolvePath(piId);
        if (!resolved)
            throw new Error(`unknown session: ${anyId}（pi-web 里找不到该会话文件）`);
        const freshInfo = {
            acpSessionId: piId,
            piSessionId: piId,
            sessionFile: resolved,
            cwd: hit?.cwd || cwd || "",
            createdAt: new Date().toISOString(),
        };
        const f = factory();
        const { session: wrapper } = await f.start(freshInfo.piSessionId, freshInfo.sessionFile, freshInfo.cwd || cwd, {});
        const runtime = { info: freshInfo, wrapper: null, unsubscribe: null, emit: null, permissionAsk: null, settle: null, aborted: false, emittedText: false };
        attach(runtime, wrapper);
        rt().sessions.set(freshInfo.acpSessionId, runtime);
        writeRegistry([...readRegistry().filter((x) => x.piSessionId !== freshInfo.piSessionId), freshInfo]);
        console.log(`[aiti-channels][acp] session reattached by pi id ${piId.slice(0, 8)} cwd=${freshInfo.cwd}`);
        return runtime;
    }
    // backend-mode session: reattach through the hosting layer's handle store
    if (info.backend) {
        const bf = backendFactory();
        if (!bf)
            throw new Error("backend factory not installed (pi-web restart needed)");
        const handle = (await bf.get(info.piSessionId));
        if (!handle || !handle.alive())
            throw new Error(`backend session gone: ${info.piSessionId}`);
        const wrapper = handleAsWrapper(handle);
        const runtime = { info, wrapper, unsubscribe: null, emit: null, permissionAsk: null, settle: null, aborted: false, emittedText: false };
        attach(runtime, wrapper);
        rt().sessions.set(info.acpSessionId, runtime);
        return runtime;
    }
    // 用真实 piSessionId 作 registry key：UI 已打开同一会话时直接复用其 wrapper
    const f = factory();
    const { session: wrapper } = await f.start(info.piSessionId, info.sessionFile, cwd || info.cwd, {});
    const runtime = { info, wrapper: null, unsubscribe: null, emit: null, permissionAsk: null, settle: null, aborted: false, emittedText: false };
    attach(runtime, wrapper);
    rt().sessions.set(info.acpSessionId, runtime);
    return runtime;
}
export async function prompt(anyId, text, emit, permissionAsk) {
    let runtime = resolveRuntime(anyId);
    if (!runtime || !runtime.wrapper?.isAlive())
        runtime = await reattach(anyId);
    const wrapper = runtime.wrapper;
    const queued = async () => {
        await wrapper.send({ type: "follow_up", message: text });
        const counts = await queueCounts(wrapper);
        console.log(`[aiti-channels][acp] bridge.prompt queued (busy) pi=${runtime.info.piSessionId.slice(0, 12)} len=${text.length} followUp=${counts.followUpCount}`);
        return { queued: true, queue: counts };
    };
    if (runtime.settle || wrapper.isRunning())
        return queued();
    console.log(`[aiti-channels][acp] bridge.prompt pi=${runtime.info.piSessionId.slice(0, 12)} running=${wrapper.isRunning()} len=${text.length}`);
    const sid = runtime.info.acpSessionId;
    runtime.emit = emit;
    runtime.permissionAsk = permissionAsk ?? null;
    runtime.aborted = false;
    const done = new Promise((resolve) => {
        runtime.settle = resolve;
    });
    try {
        await wrapper.send({ type: "prompt", message: text });
    }
    catch (e) {
        // Path B: the pi session is running a turn started elsewhere (pi-web UI).
        // pi rejects the second prompt with "Agent is already processing. Specify
        // streamingBehavior ('steer' or 'followUp')" — retry once as a queued
        // followUp instead of surfacing the raw JSON-RPC error to the chat.
        if (!isBusyError(e))
            throw e;
        runtime.settle = null;
        runtime.emit = null;
        runtime.permissionAsk = null;
        console.log(`[aiti-channels][acp] bridge.prompt busy-retry as followUp (${sid.slice(0, 8)}): ${String(e?.message ?? e).slice(0, 120)}`);
        return queued();
    }
    return done;
}
/** pi's "session busy" rejection (the raw RPC wording the wrapper throws). */
export function isBusyError(e) {
    const s = e instanceof Error ? e.message : String(e);
    return /already processing|streamingBehavior/i.test(s);
}
/** session/cancel：打断当前轮（没在跑则无操作） */
export async function cancel(anyId) {
    const runtime = resolveRuntime(anyId);
    if (!runtime?.wrapper)
        return;
    if (!runtime.settle)
        return;
    runtime.aborted = true;
    try {
        await runtime.wrapper.send({ type: "abort" });
    }
    catch { /* 尽力 */ }
}
function hostIndex() {
    const h = globalThis.__piChannelsSessionIndex;
    if (!h)
        throw new Error("__piChannelsSessionIndex 未安装：pi-web 未加载 lib/rpc-manager（主 realm），或 pi-web 未重启使顶层 install 生效");
    return h;
}
/** Model catalogue for `initialize._meta.pi` (no session needed, no side effects). */
export async function piMeta(cwd) {
    const data = await hostIndex().models(cwd);
    const models = (data.modelList || []).map((m) => {
        const value = `${m.provider}/${m.id}`;
        const levels = data.thinkingLevels?.[`${m.provider}:${m.id}`];
        return {
            value,
            name: m.name || m.id,
            ...(m.hint ? { description: m.hint } : {}),
            ...(levels?.length ? { thinkingLevels: levels } : {}),
        };
    });
    const union = new Set();
    for (const m of models)
        for (const l of m.thinkingLevels || [])
            union.add(l);
    const defaults = {};
    if (data.defaultModel)
        defaults.model = `${data.defaultModel.provider}/${data.defaultModel.modelId}`;
    if (data.defaultThinkingLevel)
        defaults.thinkingLevel = data.defaultThinkingLevel;
    return {
        version: 1,
        models,
        thinkingLevels: [...union],
        defaults,
    };
}
/** `session/list` data source: host session catalogue, filtered by cwd. */
export async function listPiSessions(opts) {
    return hostIndex().list(opts);
}
/** `_pi/history`: transcript rows of a pi session (user/assistant only). */
export async function history(anyId, limit) {
    const runtime = resolveRuntime(anyId);
    const piId = runtime?.info.piSessionId || anyId;
    return hostIndex().history(piId, limit);
}
/** `_pi/skills`: the live session's enabled skills (pi's resourceLoader via
 *  get_commands, source === "skill"). No session → empty list. */
export async function skills(anyId) {
    const runtime = resolveRuntime(anyId);
    const wrapper = runtime?.wrapper;
    if (!wrapper?.isAlive())
        return [];
    try {
        const res = await wrapper.send({ type: "get_commands" });
        const out = [];
        for (const c of res?.commands || []) {
            if (c.source !== "skill" || !c.name)
                continue;
            out.push({ name: String(c.name).replace(/^skill:/, ""), description: String(c.description || "") });
        }
        return out;
    }
    catch (e) {
        console.log("[aiti-channels][acp] skills failed:", e instanceof Error ? e.message : e);
        return [];
    }
}
/** `_pi/memory`: pi's instruction files (global agent dir + project cwd). */
export function memoryPaths(cwd) {
    return {
        global: path.join(agentDir(), "AGENTS.md"),
        project: cwd ? path.join(cwd, "AGENTS.md") : "",
    };
}
// ---------------------------------------------------------------------------
// Session options (model / thinking level): the ACP configOptions surface
// ---------------------------------------------------------------------------
/** "provider/modelId" → {provider, modelId}; provider never contains '/'. */
export function splitModelRef(ref) {
    const s = String(ref || "").trim();
    const i = s.indexOf("/");
    if (i <= 0 || i === s.length - 1)
        return null;
    return { provider: s.slice(0, i), modelId: s.slice(i + 1) };
}
/** Apply model / thinking level to a live pi session (pi RPC commands).
 *  Each part is best-effort: a rejected model does not block the level. */
export async function applyOptions(anyId, opts) {
    const runtime = resolveRuntime(anyId);
    const wrapper = runtime?.wrapper;
    if (!wrapper?.isAlive())
        return {};
    const out = {};
    if (opts.model) {
        const ref = splitModelRef(opts.model);
        if (!ref) {
            console.log(`[aiti-channels][acp] applyOptions: 非法模型引用 ${opts.model}`);
        }
        else {
            try {
                await wrapper.send({ type: "set_model", provider: ref.provider, modelId: ref.modelId });
                out.model = true;
                console.log(`[aiti-channels][acp] applyOptions model=${opts.model} pi=${runtime.info.piSessionId.slice(0, 8)}`);
            }
            catch (e) {
                console.error(`[aiti-channels][acp] applyOptions model failed (${opts.model}):`, e instanceof Error ? e.message : e);
            }
        }
    }
    if (opts.thinkingLevel) {
        try {
            await wrapper.send({ type: "set_thinking_level", level: opts.thinkingLevel });
            out.thinkingLevel = true;
            console.log(`[aiti-channels][acp] applyOptions thinking=${opts.thinkingLevel} pi=${runtime.info.piSessionId.slice(0, 8)}`);
        }
        catch (e) {
            console.error(`[aiti-channels][acp] applyOptions thinking failed (${opts.thinkingLevel}):`, e instanceof Error ? e.message : e);
        }
    }
    return out;
}
/** Current model / thinking level of a live session (`get_state`), used to fill
 *  ACP configOptions' currentValue when a session is opened or reattached. */
export async function sessionState(anyId) {
    const runtime = resolveRuntime(anyId);
    const wrapper = runtime?.wrapper;
    if (!wrapper?.isAlive())
        return null;
    try {
        const st = await wrapper.send({ type: "get_state" });
        const out = {};
        if (st?.model?.id && st.model.provider)
            out.model = `${st.model.provider}/${st.model.id}`;
        if (st?.thinkingLevel)
            out.thinkingLevel = st.thinkingLevel;
        return out;
    }
    catch (e) {
        console.log(`[aiti-channels][acp] sessionState failed (${String(anyId).slice(0, 8)}):`, e instanceof Error ? e.message : e);
        return null;
    }
}
/** `/compress`: pi's native compact (never sent as a "/compact" prompt). */
export async function compact(anyId) {
    const runtime = resolveRuntime(anyId);
    const wrapper = runtime?.wrapper;
    if (!wrapper?.isAlive())
        return false;
    await wrapper.send({ type: "compact" });
    console.log(`[aiti-channels][acp] compact pi=${runtime.info.piSessionId.slice(0, 8)}`);
    return true;
}
/** per-session mutex: pi's queue mutations are clear-all + re-enqueue, so two
 *  concurrent requests could interleave and lose entries. */
const queueLocks = new Map();
function withQueueLock(key, fn) {
    const prev = queueLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    queueLocks.set(key, next.catch(() => undefined));
    return next;
}
async function readQueue(wrapper) {
    const raw = await wrapper.send({ type: "export_queue" });
    const live = Array.isArray(raw?.live) ? raw.live : [];
    const steering = [];
    const followUp = [];
    for (const e of live) {
        const kind = e.kind === "steer" ? "steer" : "followUp";
        const bucket = kind === "steer" ? steering : followUp;
        bucket.push({
            id: String(e.id ?? ""),
            index: bucket.length,
            kind,
            text: String(e.text ?? ""),
            hasImages: Array.isArray(e.images) && e.images.length > 0,
            queuedAt: Number(e.queuedAt ?? 0),
        });
    }
    return { steering, followUp };
}
async function queueCounts(wrapper) {
    try {
        const q = await readQueue(wrapper);
        return { steeringCount: q.steering.length, followUpCount: q.followUp.length };
    }
    catch {
        return { steeringCount: 0, followUpCount: 0 };
    }
}
function pickQueueItem(view, req) {
    const all = [...view.steering, ...view.followUp];
    if (req.id) {
        const byId = all.find((q) => q.id === req.id) ?? all.find((q) => q.id.startsWith(req.id));
        if (byId)
            return byId;
    }
    if (typeof req.index === "number" && req.index >= 1) {
        // 1-based flat index (steering first, then followUp) — what /queue shows.
        return all[req.index - 1] ?? null;
    }
    return null;
}
/** `_pi/queue`: list / get / remove / convert / steer / clear over ACP. */
export async function queue(anyId, req) {
    const runtime = resolveRuntime(anyId);
    if (!runtime?.wrapper?.isAlive())
        throw new Error(`session 不可用：${anyId}`);
    const wrapper = runtime.wrapper;
    const key = runtime.info.piSessionId || anyId;
    return withQueueLock(key, async () => {
        if (req.action === "clear") {
            const before = await readQueue(wrapper);
            const cleared = before.steering.length + before.followUp.length;
            await wrapper.send({ type: "clear_queue" });
            const view = await readQueue(wrapper);
            return { ...view, counts: countsOf(view), cleared };
        }
        if (req.action === "list") {
            const view = await readQueue(wrapper);
            return { ...view, counts: countsOf(view) };
        }
        // add: park a busy-arrived message (cc-connect engine forward) as a
        // follow-up WITHOUT starting a turn — pi's agent loop consumes it when
        // the current turn ends, and /queue + pi-web's queue panel see it at
        // once. Attachments are already serialized into `text` by the Go side
        // (file path refs), matching what prompt would deliver.
        if (req.action === "add") {
            const text = String(req.text ?? "").trim();
            if (!text)
                throw new Error("queue add requires non-empty text");
            await wrapper.send({ type: "follow_up", message: req.text });
            const after = await readQueue(wrapper);
            console.log(`[aiti-channels][acp] queue add len=${req.text.length} followUp=${after.followUp.length}`);
            return { ...after, counts: countsOf(after) };
        }
        const view = await readQueue(wrapper);
        const target = pickQueueItem(view, req);
        if (!target)
            throw new Error("队列里没有这条消息（队列可能已变化，请重新 /queue）");
        if (req.action === "get") {
            return { ...view, counts: countsOf(view), entry: target };
        }
        if (req.action === "remove") {
            const res = await wrapper.send({ type: "remove_queue_item", kind: target.kind, index: target.index });
            const after = await readQueue(wrapper);
            return { ...after, counts: countsOf(after), removed: res?.removed ?? target };
        }
        if (req.action === "convert") {
            if (req.targetKind === target.kind) {
                return { ...view, counts: countsOf(view), entry: target };
            }
            await wrapper.send({ type: "convert_queue_item", kind: target.kind, index: target.index, targetKind: req.targetKind });
            const after = await readQueue(wrapper);
            const moved = pickQueueItemAfterConvert(after, target, req.targetKind);
            return { ...after, counts: countsOf(after), entry: moved ?? target };
        }
        // steer: consume the queued item, then deliver it into the running turn.
        // Remove first (permanent: it is being dispatched, not deleted by the user).
        await wrapper.send({ type: "remove_queue_item", kind: target.kind, index: target.index, permanent: true });
        await wrapper.send({ type: "steer", message: target.text });
        const after = await readQueue(wrapper);
        console.log(`[aiti-channels][acp] queue steer ${target.id.slice(0, 8)} kind=${target.kind} len=${target.text.length}`);
        return { ...after, counts: countsOf(after), delivered: true, entry: target };
    });
}
function countsOf(view) {
    return { steeringCount: view.steering.length, followUpCount: view.followUp.length };
}
/** The converted entry keeps its id; fall back to matching text when the
 *  wrapper re-created it (convert = clear + re-enqueue). */
function pickQueueItemAfterConvert(view, before, targetKind) {
    const bucket = targetKind === "steer" ? view.steering : view.followUp;
    return bucket.find((q) => q.id === before.id)
        ?? bucket.find((q) => q.text === before.text)
        ?? null;
}
