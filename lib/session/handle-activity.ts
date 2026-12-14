/**
 * handle-activity - live run activity for backend (handle) sessions.
 *
 * In-process rpc wrappers have their own event stream and the session-manager
 * extension tracks them itself. Handle sessions (spawn/attach/external agent
 * backends) do not dispatch extension agent hooks, so the host gathers the same
 * compact view here, from the events the HandleSessionAdapter already receives:
 * current tool, streaming phase, last user input, backend queue and pending
 * component UI. `/api/agent/running` serves a snapshot and
 * `sm:handle-activity` frames push changes (lib/running-broadcast.ts).
 *
 * State is stored on globalThis in a WeakMap keyed by the handle: adapters are
 * per-request objects and Next dev HMR recreates modules, while the handle
 * survives. A settled run drops its state.
 */

import type { SessionHandle } from "./types.ts";
import { shortenText } from "../text-cut.ts";

export type HandleActivityStage = "starting" | "thinking" | "responding" | "tool" | "awaiting";

export interface HandleActivityPending {
  id: string;
  kind: string;
  title?: string;
}

export interface HandleActivityView {
  sessionId: string;
  /** Distinguishes host-gathered activity from the extension's own rpc entries. */
  source: "handle";
  stage: HandleActivityStage;
  tool?: string;
  /** Raw command of the first running tool, capped; the client parses it for the chip. */
  toolCommand?: string;
  tools: string[];
  input?: string;
  inputAt?: number;
  pending: HandleActivityPending[];
  queue: { steering: string[]; followUp: string[] };
  queued: number;
  startedAt?: number;
  updatedAt: number;
}

interface RunningTool {
  name: string;
  /** Raw bash command (capped) forwarded to the client for parsing and tooltips. */
  command?: string;
}

interface HandleActivityState {
  tools: Map<string, RunningTool>;
  input?: string;
  inputAt?: number;
  queue: { steering: string[]; followUp: string[] };
  streaming: boolean;
  running: boolean;
  startedAt?: number;
  updatedAt: number;
}

interface HandleActivityGlobal {
  __aitiHandleActivity?: WeakMap<SessionHandle, HandleActivityState>;
  __aitiHandleActivityListeners?: Set<() => void>;
}

const g = globalThis as typeof globalThis & HandleActivityGlobal;
let states = (g.__aitiHandleActivity ??= new WeakMap());
const listeners = (g.__aitiHandleActivityListeners ??= new Set());

const INPUT_MAX = 140;
const COMMAND_MAX = 4096;
const QUEUE_ITEM_MAX = 120;
const QUEUE_KEEP = 20;

/** Events the reducer understands; everything else (deltas, output updates) returns at once. */
const HANDLED_EVENT_TYPES = new Set([
  "agent_start", "turn_start", "agent_end", "agent_settled",
  "message_start", "message_end",
  "tool_execution_start", "tool_execution_end",
  "bash_execution_start", "bash_execution_end",
  "queue_update", "extension_ui_request", "extension_ui_closed",
]);

function notify(): void {
  for (const listener of listeners) {
    try { listener(); } catch { /* a listener error must not break the event pipeline */ }
  }
}

function cleanText(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return shortenText(text, max);
}

/** Raw bash command, capped but whitespace-preserved (the client's parser needs it). */
function bashCommand(command: unknown): string | undefined {
  const raw = typeof command === "string" ? command : "";
  return raw ? shortenText(raw, COMMAND_MAX) : undefined;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  let image = false;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    else if (b.type === "image") image = true;
  }
  const text = texts.join(" ").trim();
  return text || (image ? "(image)" : "");
}

function queueTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    out.push(cleanText(item, QUEUE_ITEM_MAX) || "(image)");
    if (out.length >= QUEUE_KEEP) break;
  }
  return out;
}

function ensure(handle: SessionHandle): HandleActivityState {
  let state = states.get(handle);
  if (!state) {
    state = {
      tools: new Map(),
      queue: { steering: [], followUp: [] },
      streaming: false,
      running: false,
      updatedAt: Date.now(),
    };
    states.set(handle, state);
  }
  return state;
}

/**
 * Feed one normalized backend event. Only run-shape events touch the state;
 * streaming deltas and tool output updates are ignored.
 */
export function noteHandleActivityEvent(handle: SessionHandle, type: string, event: Record<string, unknown>): void {
  if (!type || !HANDLED_EVENT_TYPES.has(type)) return;
  const state = ensure(handle);
  switch (type) {
    case "agent_start":
    case "turn_start":
      state.running = true;
      state.streaming = false;
      state.startedAt ??= Date.now();
      break;
    case "agent_end":
      state.streaming = false;
      break;
    case "agent_settled":
      state.running = false;
      state.streaming = false;
      state.tools.clear();
      state.queue = { steering: [], followUp: [] };
      state.updatedAt = Date.now();
      states.delete(handle);
      notify();
      return;
    case "message_start":
    case "message_end": {
      const message = event.message && typeof event.message === "object"
        ? event.message as { role?: unknown; content?: unknown }
        : undefined;
      const role = typeof message?.role === "string" ? message.role : "";
      if (role === "user") {
        const text = cleanText(messageText(message?.content), INPUT_MAX);
        if (text) {
          state.input = text;
          state.inputAt = Date.now();
        }
      } else if (role === "assistant") {
        state.streaming = type === "message_start";
      }
      break;
    }
    case "tool_execution_start": {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      const name = typeof event.toolName === "string" ? event.toolName : "";
      if (id && name) {
        const args = event.args && typeof event.args === "object" ? event.args as Record<string, unknown> : undefined;
        state.tools.set(id, { name, ...(name === "bash" ? { command: bashCommand(args?.command) } : {}) });
      }
      break;
    }
    case "tool_execution_end": {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (id) state.tools.delete(id);
      break;
    }
    case "bash_execution_start": {
      const id = typeof event.id === "string" && event.id ? event.id : "bash";
      state.tools.set(`bash:${id}`, { name: "bash", command: bashCommand(event.command) });
      break;
    }
    case "bash_execution_end": {
      const id = typeof event.id === "string" && event.id ? event.id : "bash";
      state.tools.delete(`bash:${id}`);
      break;
    }
    case "queue_update":
      state.queue = {
        steering: queueTexts(event.steering),
        followUp: queueTexts(event.followUp),
      };
      break;
    case "extension_ui_request":
    case "extension_ui_closed":
      // The pending set is read live from the handle's capability methods; only
      // the timestamp has to move so snapshots beat older frames.
      break;
    default:
      return;
  }
  state.updatedAt = Date.now();
  notify();
}

/** Subscribe to activity changes (the running broadcast throttles and publishes). */
export function subscribeHandleActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Compact view for one handle. `running` is the caller's liveness answer (handle
 * isRunning + run intent): this module must not import handle-store (it would
 * create a cycle). Pending UI comes from the handle's synchronous capability
 * methods, so a request that appeared without an event is still visible.
 */
export function getHandleActivityView(handle: SessionHandle, running: boolean): HandleActivityView | undefined {
  const state = states.get(handle);
  const caps = handle as unknown as {
    pendingUiCount?: () => number;
    pendingUiTools?: () => Array<{ id: string; name: string }>;
  };
  let pendingUi = 0;
  let pendingTools: Array<{ id: string; name: string }> = [];
  try {
    pendingUi = typeof caps.pendingUiCount === "function" ? caps.pendingUiCount() : 0;
    pendingTools = typeof caps.pendingUiTools === "function" ? caps.pendingUiTools() : [];
  } catch { /* an older backend without the caps */ }
  if (!running && pendingUi === 0 && !state) return undefined;

  const runningTools = [...(state?.tools.values() ?? [])];
  const tools = [...runningTools.map((tool) => tool.name), ...pendingTools.map((tool) => tool.name)];
  const stage: HandleActivityStage = pendingUi > 0
    ? "awaiting"
    : tools.length > 0
      ? "tool"
      : state?.streaming
        ? "responding"
        : running
          ? "thinking"
          : "starting";
  const pending: HandleActivityPending[] = pendingTools.map((tool) => ({ id: tool.id, kind: "tool", title: tool.name }));
  for (let i = pending.length; i < pendingUi; i++) pending.push({ id: `ui-${i}`, kind: "ui", title: "waiting for input" });
  const firstTool = tools.length > 1 ? `${tools[0]} +${tools.length - 1}` : tools[0];
  const firstCommand = runningTools[0]?.command;
  return {
    sessionId: handle.id,
    source: "handle",
    stage,
    ...(firstTool ? { tool: firstTool } : {}),
    ...(firstCommand ? { toolCommand: firstCommand } : {}),
    tools,
    ...(state?.input ? { input: state.input } : {}),
    ...(state?.inputAt ? { inputAt: state.inputAt } : {}),
    pending,
    queue: { steering: [...(state?.queue.steering ?? [])], followUp: [...(state?.queue.followUp ?? [])] },
    queued: (state?.queue.steering.length ?? 0) + (state?.queue.followUp.length ?? 0),
    ...(state?.startedAt ? { startedAt: state.startedAt } : {}),
    updatedAt: state?.updatedAt ?? Date.now(),
  };
}

/** Tests: drop all tracked state and listeners. */
export function __resetHandleActivityForTest(): void {
  states = new WeakMap();
  (globalThis as typeof globalThis & HandleActivityGlobal).__aitiHandleActivity = states;
  listeners.clear();
}
