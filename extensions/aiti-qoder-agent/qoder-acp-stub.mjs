/**
 * qoder-acp-stub.mjs — fake ACP agent child for aiti-qoder-agent unit tests.
 *
 * The handle's transport talks newline-delimited JSON-RPC over the child's stdio.
 * This stub wires two PassThrough streams into that shape and auto-answers the
 * bootstrap methods (initialize / session/new / session/load / set_mode / set_model),
 * while `session/prompt` answers are scriptable (auto end_turn by default, or park
 * them for the test via `autoAnswerPrompt: false` + `answerPrompt()`).
 *
 * Test-side surface:
 *   .child           — shape expected by `new QoderHandle(...)` (stdout/stdin/stderr/once/kill)
 *   .sent            — every JSON-RPC frame the handle wrote (requests + notifications)
 *   .notify(update)  — push a session/update notification to the handle
 *   .request(method, params) — push an agent→client *request* (e.g. session/request_permission)
 *   .answerPrompt(result, index?) — resolve a parked session/prompt (default: oldest)
 *   .respond(id, result)     — raw response to anything (incl. pending agent requests)
 */
import { PassThrough } from "node:stream";

const DEFAULT_SESSION_META = {
  modes: {
    availableModes: [
      { id: "default", name: "Default" },
      { id: "acceptEdits", name: "Accept Edits" },
      { id: "auto", name: "Auto" },
      { id: "dontAsk", name: "Don't Ask" },
      { id: "yolo", name: "Bypass Permissions" },
    ],
    currentModeId: "default",
  },
  models: {
    availableModels: [
      { modelId: "auto", name: "Auto (default)", description: "Reasoning · Vision" },
      { modelId: "qmodel_38max", name: "Qwen3.8-Max", description: "Reasoning · Vision" },
    ],
  },
};

export function createAcpChild(opts = {}) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  // Multi-writer facade surface: the wrapper broadcasts peer clients' stdin here
  // (onPeerLine reads peer session/prompt requests from it).
  const peerStdin = new PassThrough();
  const sid = opts.sessionId ?? "sid-stub-1";
  const sent = [];
  const agentRequests = [];
  let pendingPrompts = [];
  let promptRejectsLeft = opts.promptRejectTimes ?? 0;
  let buf = "";

  const respond = (id, result) => stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const respondError = (id, message) => stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message } }) + "\n");

  stdin.on("data", (c) => {
    buf += String(c);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      sent.push(msg);
      // Notifications (no id) still drive stub behavior: session/cancel cancels the
      // parked prompt (CLI answers its pending session/prompt with stopReason cancelled).
      // opts.cancelSilent = true simulates a dead/unresponsive CLI (no answer at all).
      if (msg.method === "session/cancel" && msg.id === undefined) {
        if (!opts.cancelSilent) {
          const p = pendingPrompts.shift();
          if (p) respond(p.id, { stopReason: "cancelled", userMessageId: "um-cancel" });
        }
        continue;
      }
      if (msg.id === undefined || msg.method === undefined) continue;
      switch (msg.method) {
        case "initialize":
          respond(msg.id, {
            protocolVersion: 1,
            agentInfo: { name: "qoder-cli-cn", version: opts.cliVersion ?? "1.1.83-test" },
            // qoder CLI 自报 ACP prompt queueing；`promptQueueing: false` 模拟旧版/不支持的 CLI。
            // sessionCapabilities.fork 自报整段会话 fork 支持（ACP 能力位是空对象标记 // cjk-ok
            // `fork: {}`，不是 `true`）；`forkCapability: false` 模拟无此能力。 // cjk-ok
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { ...(opts.forkCapability === false ? {} : { fork: {} }) },
              ...(opts.promptQueueing === false ? {} : { _meta: { qoder: { promptQueueing: true } } }),
            },
          });
          break;
        case "session/new":
          respond(msg.id, { sessionId: sid, ...(opts.sessionMeta ?? DEFAULT_SESSION_META) });
          break;
        case "session/load":
          if (opts.loadReject) respondError(msg.id, opts.loadReject);
          else respond(msg.id, { ...(opts.sessionMeta ?? DEFAULT_SESSION_META) });
          break;
        case "session/fork":
          respond(msg.id, { sessionId: opts.forkSessionId ?? "sid-fork-1" });
          break;
        case "session/close":
          respond(msg.id, {});
          break;
        case "session/set_mode":
        case "session/set_model":
          respond(msg.id, {});
          break;
        case "session/prompt":
          if (promptRejectsLeft > 0) {
            // Simulate a freshly adopted CLI whose session/load is still in flight.
            promptRejectsLeft -= 1;
            stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: "Internal error", data: { details: `Session not found: ${sid}` } },
            }) + "\n");
            break;
          }
          if (opts.autoAnswerPrompt === false) pendingPrompts.push(msg);
          else respond(msg.id, opts.promptResult ?? { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
          break;
        case "session/cancel": {
          // addressed form (should not happen; notify is the norm) — ack and settle parked prompt
          const p = pendingPrompts.shift();
          if (p) respond(p.id, { stopReason: "cancelled", userMessageId: "um-cancel" });
          else respond(msg.id, {});
          break;
        }
        default:
          respond(msg.id, {});
      }
    }
  });

  return {
    stdout,
    stdin,
    sid,
    sent,
    get pendingPrompts() { return pendingPrompts; },
    child: (() => {
      // Real ChildProcess teardown semantics: dispose() kills and waits for "exit"
      // (1s SIGKILL fallback). A fake child that never emits it costs every test the
      // full grace period.
      const exitListeners = [];
      let killed = false;
      return {
        stdout,
        stderr: { on() {} },
        once(ev, cb) {
          if (ev !== "exit") return;
          if (killed) queueMicrotask(cb);
          else exitListeners.push(cb);
        },
        stdin,
        peerStdin,
        kill() { killed = true; for (const cb of exitListeners.splice(0)) queueMicrotask(cb); },
        exitCode: null,
      };
    })(),
    /** Push any raw frame to the handle (notifications AND agent→client requests). */
    writeFrame(obj) {
      stdout.write(JSON.stringify(obj) + "\n");
    },
    /** Push a session/update notification. */
    notify(update) {
      this.writeFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
    },
    /** Push an agent→client request; returns its JSON-RPC id (answer via respond()). */
    request(method, params) {
      const id = 10_000 + agentRequests.length;
      agentRequests.push({ id, method, params });
      this.writeFrame({ jsonrpc: "2.0", id, method, params });
      return id;
    },
    /** Resolve one parked session/prompt (default: the oldest). Returns false if none parked. */
    answerPrompt(result, index = 0) {
      const p = pendingPrompts[index];
      if (!p) return false;
      pendingPrompts.splice(index, 1);
      respond(p.id, result ?? { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      return true;
    },
    /** Simulate a peer client (another pi-web end on the same wrapper) sending a prompt: peer stdin broadcast. */
    peerPrompt(params) {
      peerStdin.write(JSON.stringify({ jsonrpc: "2.0", method: "session/prompt", params }) + "\n");
    },
  };
}

/**
 * Ready-to-drive handle: construct + run the ACP bootstrap to completion
 * (initialize → session/new|load → set_mode → agent_start).
 * Sandbox env (EXT_MODEL_STATE_DIR etc.) must be set by the test file BEFORE
 * importing index.ts — same discipline as qoder-hardening.test.mjs.
 */
export async function makeReadyHandle(QoderHandle, { id = "qodercn:new-acp-test", stubOpts, handleOpts, sessionId } = {}) {
  // A loaded session's frames carry the loaded id; the handle drops updates of other
  // sessions (an ACP session/fork child shares the process), so the stub must emit
  // the same id the handle adopts.
  const loadSessionId = sessionId ?? stubOpts?.sessionId;
  const stub = createAcpChild({ sessionId: loadSessionId, ...stubOpts });
  const h = new QoderHandle(
    loadSessionId ? `qodercn:${loadSessionId}` : id,
    stub.child,
    handleOpts?.client ?? null,
    handleOpts?.cwd ?? "/tmp",
    handleOpts?.variant ?? "cn",
    handleOpts?.cliPath ?? "/tmp/qoderclicn-fake",
  );
  const events = [];
  h.subscribe((e) => events.push(e));
  await h.startSession({ sessionId: loadSessionId, seedModel: handleOpts?.seedModel });
  return { h, events, stub };
}

export const flush = () => new Promise((r) => setTimeout(r, 5));
