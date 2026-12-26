/**
 * session-manager - live run activity for the running-sessions dropdown.
 *
 * One in-memory entry per agent session, fed by the full AgentSession event stream
 * that `agent.onAgentSession` already subscribes to (see index.ts). The entry is a
 * compact, presentation-ready view: current stage, running tool, last user input,
 * blocking extension UI prompts and the steer / follow-up queue.
 *
 * Transport: a throttled `sm:run-activity` frame on the extension event bus plus
 * `GET /run-activity` (server/api.ts) for a snapshot when the dropdown opens. No
 * polling: frames are only scheduled on meaningful state transitions.
 *
 * Lifecycle: the registry lives on globalThis so an extension hot reload keeps
 * the activity of surviving sessions. A session's entry is dropped on
 * `agent_settled` / `session_shutdown` / `onAgentSessionEnd`; the snapshot
 * endpoint also prunes ids that are no longer running (a reload can miss the
 * end callback).
 *
 * Subscriptions may be re-established (idle GC rebuild, reload re-attach). The
 * wrapper replays pending UI requests and running tools on subscribe, so
 * `beginRunActivityReconcile` clears the transient fields first and the replay
 * repopulates them; `endRunActivityReconcile` publishes one final frame.
 */

export type RunStage =
  | "starting"
  | "thinking"
  | "responding"
  | "tool"
  | "awaiting"
  | "compacting"
  | "retrying";

export interface RunPendingUi {
  id: string;
  kind: string;
  title?: string;
}

export interface RunQueue {
  steering: string[];
  followUp: string[];
}

export interface RunActivityView {
  sessionId: string;
  stage: RunStage;
  tool?: string;
  /** Raw command of the first running tool, capped; the client parses it for the chip. */
  toolCommand?: string;
  tools: string[];
  input?: string;
  inputAt?: number;
  pending: RunPendingUi[];
  queue: RunQueue;
  queued: number;
  startedAt?: number;
  updatedAt: number;
}

type EventRecord = { type?: unknown } & Record<string, unknown>;

interface PendingEntry {
  kind: string;
  title?: string;
  /** Set when this request is a tool web card: drop it once that tool ends. */
  toolCallId?: string;
}

interface RunningTool {
  name: string;
  /** Raw bash command (capped) forwarded to the client for parsing and tooltips. */
  command?: string;
}

interface RunActivityEntry {
  sessionId: string;
  running: boolean;
  startedAt?: number;
  tools: Map<string, RunningTool>;
  pending: Map<string, PendingEntry>;
  queue: RunQueue;
  queuedCount: number;
  input?: string;
  inputAt?: number;
  streaming: boolean;
  compacting: boolean;
  retrying: boolean;
  updatedAt: number;
  /** Signature of the last state change; identical signatures send no frame. */
  key: string;
}

interface RunActivityGlobal {
  __smRunActivity?: Map<string, RunActivityEntry>;
  __smRunActivityTimers?: Map<string, ReturnType<typeof setTimeout>>;
  __smRunActivitySent?: Map<string, { at: number; key: string }>;
}

const g = globalThis as typeof globalThis & RunActivityGlobal;
const registry = (g.__smRunActivity ??= new Map());
const timers = (g.__smRunActivityTimers ??= new Map());
const sent = (g.__smRunActivitySent ??= new Map());

const DEFAULT_MIN_INTERVAL_MS = 700;
let minIntervalMs = DEFAULT_MIN_INTERVAL_MS;
let publishFn: ((type: string, data: Record<string, unknown>) => void) | null = null;
/** Index lookup for the last user message, bound at startup (null in tests / before startup). */
let inputSource: ((sessionId: string) => string) | null = null;
/** Ids whose subscription is being re-established; replay events must not publish. */
const reconciling = new Set<string>();

const INPUT_MAX = 140;
const COMMAND_MAX = 4096;
const QUEUE_ITEM_MAX = 120;
const QUEUE_KEEP = 20;
const QUEUE_VIEW = 5;
const TITLE_MAX = 120;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function rec(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

function cleanText(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, Math.max(0, max - 1)) + "…" : text;
}

/** TUI-style custom overlays render ANSI-colored lines; strip the escapes for display. */
function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "");
}

/** Box-drawing / rule lines make poor titles (custom overlays often start with one). */
function isRuleLine(value: string): boolean {
  return /^[\s─-╿\-=_·.]+$/.test(value);
}

/** Text of a user message: text blocks joined, "(image)" when only images came. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  let image = false;
  for (const block of content) {
    const b = rec(block);
    if (!b) continue;
    if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    else if (b.type === "image") image = true;
  }
  const text = texts.join(" ").trim();
  return text || (image ? "(image)" : "");
}

/** Queue texts, capped for the frame; image-only entries use their attachment flag. */
function queueTexts(texts: unknown, hasImages: unknown): string[] {
  const list = Array.isArray(texts) ? texts : [];
  const flags = Array.isArray(hasImages) ? hasImages : [];
  const out: string[] = [];
  for (let i = 0; i < list.length && out.length < QUEUE_KEEP; i++) {
    const value = list[i];
    if (typeof value !== "string") continue;
    const text = cleanText(value, QUEUE_ITEM_MAX);
    out.push(text || (flags[i] === true ? "(image)" : ""));
  }
  return out;
}

function queueCount(value: unknown): number {
  return Array.isArray(value) ? value.filter((x) => typeof x === "string").length : 0;
}

function pendingTitle(req: Record<string, unknown>): string | undefined {
  const title = cleanText(stripAnsi(str(req.title)), TITLE_MAX);
  if (title) return title;
  const message = cleanText(stripAnsi(str(req.message)), TITLE_MAX);
  if (message) return message;
  const lines = Array.isArray(req.lines)
    ? req.lines.filter((l): l is string => typeof l === "string").map((l) => stripAnsi(l).trim()).filter(Boolean)
    : [];
  const first = lines.find((line) => !isRuleLine(line)) ?? lines[0] ?? "";
  return cleanText(first, TITLE_MAX) || undefined;
}

/**
 * Whether an extension UI request parks the run on a person, mirroring the host's
 * isBlockingExtensionUiRequest (lib/extension-ui-queue.ts): select / confirm /
 * input / editor always block; custom blocks unless it is a right-panel web card.
 * Deliberate difference: a web card bound to a still-running tool (ask_user) is
 * counted too - the card asks the person even though the host's awaiting set
 * treats panel cards as non-blocking.
 */
function classifyRequest(req: Record<string, unknown>, tools: Map<string, RunningTool>): { blocking: boolean; toolCallId?: string } {
  const method = str(req.method);
  if (method === "select" || method === "confirm" || method === "input" || method === "editor") return { blocking: true };
  if (method !== "custom") return { blocking: false };
  if (req.closed === true) return { blocking: false };
  const card = rec(req.webCard);
  if (!card) return { blocking: true };
  const toolCallId = str(card.toolCallId) || undefined;
  if (str(card.placement) === "panel") {
    return toolCallId && tools.has(toolCallId) ? { blocking: true, toolCallId } : { blocking: false };
  }
  return { blocking: true, ...(toolCallId ? { toolCallId } : {}) };
}

/**
 * A run that started before this subscription existed (extension reload, idle-GC
 * rebuild, a run driven over RPC) delivered its user message before we listened,
 * so no message event will repopulate the input line. Read it back from history
 * when the entry has none; a real message event always overwrites it afterwards.
 */
function seedInputFromHistory(entry: RunActivityEntry): void {
  if (!inputSource || entry.input) return;
  try {
    const text = cleanText(String(inputSource(entry.sessionId) || ""), INPUT_MAX);
    if (text) entry.input = text;
  } catch { /* index unavailable: the input line simply stays empty */ }
}

function emptyEntry(sessionId: string, now: number): RunActivityEntry {
  return {
    sessionId,
    running: false,
    tools: new Map(),
    pending: new Map(),
    queue: { steering: [], followUp: [] },
    queuedCount: 0,
    streaming: false,
    compacting: false,
    retrying: false,
    updatedAt: now,
    key: "",
  };
}

function stageOf(entry: RunActivityEntry): RunStage {
  if (entry.pending.size > 0) return "awaiting";
  if (entry.compacting) return "compacting";
  if (entry.retrying) return "retrying";
  if (entry.tools.size > 0) return "tool";
  if (entry.streaming) return "responding";
  if (entry.running) return "thinking";
  return "starting";
}

function toolLabel(tools: Map<string, RunningTool>): { label?: string; command?: string } {
  if (tools.size === 0) return {};
  const list = [...tools.values()];
  const first = list[0];
  return {
    label: list.length > 1 ? `${first.name} +${list.length - 1}` : first.name,
    command: first.command,
  };
}

/** Raw command text, capped but whitespace-preserved (the client's parser needs it). */
function commandText(command: unknown): string | undefined {
  const raw = str(command);
  if (!raw) return undefined;
  if (raw.length <= COMMAND_MAX) return raw;
  return `${[...raw].slice(0, COMMAND_MAX - 1).join("")}…`;
}

function runActivityView(entry: RunActivityEntry): RunActivityView {
  const { label, command } = toolLabel(entry.tools);
  return {
    sessionId: entry.sessionId,
    stage: stageOf(entry),
    ...(label ? { tool: label } : {}),
    ...(command ? { toolCommand: command } : {}),
    tools: [...entry.tools.values()].map((tool) => tool.name),
    ...(entry.input ? { input: entry.input } : {}),
    ...(entry.inputAt ? { inputAt: entry.inputAt } : {}),
    pending: [...entry.pending.entries()].map(([id, p]) => ({ id, kind: p.kind, ...(p.title ? { title: p.title } : {}) })),
    queue: { steering: [...entry.queue.steering], followUp: [...entry.queue.followUp] },
    queued: entry.queuedCount,
    ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
    updatedAt: entry.updatedAt,
  };
}

/** Content signature: the frame carries the whole view, so equal signatures are skipped. */
function signature(view: RunActivityView): string {
  return JSON.stringify([
    view.stage,
    view.tool ?? "",
    view.toolCommand ?? "",
    view.tools,
    view.input ?? "",
    view.pending.map((p) => `${p.id}:${p.kind}:${p.title ?? ""}`),
    view.queue.steering,
    view.queue.followUp,
    view.queued,
  ]);
}

function send(sessionId: string): void {
  const entry = registry.get(sessionId);
  if (!entry || !publishFn) return;
  const view = runActivityView(entry);
  const key = signature(view);
  const previous = sent.get(sessionId);
  if (previous && previous.key === key) return;
  sent.set(sessionId, { at: Date.now(), key });
  try {
    publishFn("sm:run-activity", { type: "sm:run-activity", ...view });
  } catch {
    /* Bus failures stay silent: the snapshot endpoint still has the state. */
  }
}

function schedule(sessionId: string): void {
  if (!publishFn) return; // no bus: the registry is served by the snapshot endpoint
  const now = Date.now();
  const previous = sent.get(sessionId);
  const due = previous ? previous.at + minIntervalMs - now : 0;
  if (due <= 0) {
    send(sessionId);
    return;
  }
  if (timers.has(sessionId)) return; // a trailing send already covers the latest state
  const timer = setTimeout(() => {
    timers.delete(sessionId);
    send(sessionId);
  }, due);
  (timer as { unref?: () => void }).unref?.();
  timers.set(sessionId, timer);
}

function publishGone(sessionId: string): void {
  const timer = timers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    timers.delete(sessionId);
  }
  sent.delete(sessionId);
  if (!publishFn) return;
  try {
    publishFn("sm:run-activity", { type: "sm:run-activity", sessionId, gone: true });
  } catch {
    /* silent */
  }
}

function commit(sessionId: string, entry: RunActivityEntry, now: number): void {
  const key = signature(runActivityView(entry));
  if (entry.key === key) return;
  entry.updatedAt = now;
  // Muted replay: keep the old key so endRunActivityReconcile publishes the final state.
  if (reconciling.has(sessionId)) return;
  entry.key = key;
  schedule(sessionId);
}

/**
 * Feed one AgentSession event. Unknown / high-frequency events (message_update,
 * tool_execution_update, …) return without touching the entry.
 */
export function noteRunEvent(sessionId: string, event: EventRecord, now: number = Date.now()): void {
  const id = String(sessionId || "");
  if (!id || !event || typeof event !== "object") return;
  const type = str(event.type);
  if (!type) return;

  if (type === "agent_settled" || type === "session_shutdown") {
    dropRunActivity(id);
    return;
  }

  let entry = registry.get(id);
  // Events that can legitimately be the first sign of a run create the entry.
  // End-only events (tool_execution_end / extension_ui_closed) must not create one:
  // a late event from an old run would otherwise leave a bogus "starting" row.
  const createsEntry =
    type === "agent_start" || type === "turn_start" || type === "message_start" || type === "message_end"
    || type === "tool_execution_start" || type === "queue_update" || type === "extension_ui_request"
    || type === "compaction_start" || type === "compaction_end"
    || type === "auto_retry_start" || type === "auto_retry_end" || type === "bash_execution_start";
  if (!entry) {
    if (!createsEntry) return;
    entry = emptyEntry(id, now);
    seedInputFromHistory(entry);
    registry.set(id, entry);
  }

  switch (type) {
    case "agent_start": {
      entry.running = true;
      entry.startedAt ??= now;
      entry.streaming = false;
      entry.compacting = false;
      entry.retrying = false;
      break;
    }
    case "turn_start": {
      entry.running = true;
      entry.streaming = false;
      break;
    }
    case "message_start":
    case "message_end": {
      const message = rec(event.message);
      const role = str(message?.role);
      entry.running = true;
      if (role === "user") {
        const text = cleanText(messageText(message?.content), INPUT_MAX);
        if (text) {
          entry.input = text;
          entry.inputAt = now;
        }
        entry.streaming = false;
      } else if (role === "assistant") {
        entry.streaming = type === "message_start";
      }
      break;
    }
    case "tool_execution_start": {
      const toolCallId = str(event.toolCallId);
      const toolName = str(event.toolName);
      if (toolCallId && toolName) {
        entry.tools.set(toolCallId, { name: toolName, command: commandText(rec(event.args)?.command) });
      }
      entry.running = true;
      break;
    }
    case "tool_execution_end": {
      const toolCallId = str(event.toolCallId);
      if (toolCallId) {
        entry.tools.delete(toolCallId);
        // A tool-bound card cannot ask on behalf of a tool that already ended.
        for (const [pendingId, pending] of entry.pending) {
          if (pending.toolCallId === toolCallId) entry.pending.delete(pendingId);
        }
      }
      break;
    }
    case "bash_execution_start": {
      const bashId = str(event.id) || "bash";
      entry.running = true;
      entry.tools.set(`bash:${bashId}`, { name: "bash", command: commandText(event.command) });
      break;
    }
    case "bash_execution_end": {
      const bashId = str(event.id) || "bash";
      entry.tools.delete(`bash:${bashId}`);
      break;
    }
    case "queue_update": {
      entry.running = true;
      entry.queue = {
        steering: queueTexts(event.steering, event.steeringHasImages),
        followUp: queueTexts(event.followUp, event.followUpHasImages),
      };
      entry.queuedCount = queueCount(event.steering) + queueCount(event.followUp);
      break;
    }
    case "extension_ui_request": {
      const requestId = str(event.id);
      if (!requestId) return;
      const verdict = classifyRequest(event, entry.tools);
      if (!verdict.blocking) {
        entry.pending.delete(requestId);
        break;
      }
      const title = verdict.toolCallId
        ? entry.tools.get(verdict.toolCallId)?.name ?? pendingTitle(event)
        : pendingTitle(event);
      entry.running = true;
      entry.pending.set(requestId, {
        kind: str(event.method) || "ui",
        ...(title ? { title } : {}),
        ...(verdict.toolCallId ? { toolCallId: verdict.toolCallId } : {}),
      });
      break;
    }
    case "extension_ui_closed": {
      const requestId = str(event.id);
      if (requestId) entry.pending.delete(requestId);
      break;
    }
    case "compaction_start":
      entry.running = true;
      entry.compacting = true;
      break;
    case "compaction_end":
      entry.running = true;
      entry.compacting = false;
      if (event.willRetry === true) entry.retrying = true;
      break;
    case "auto_retry_start":
      entry.running = true;
      entry.retrying = true;
      break;
    case "auto_retry_end":
      entry.running = true;
      entry.retrying = false;
      break;
    default:
      return;
  }
  // A non-blocking UI notification (or a close for an unknown request) must not
  // leave an empty entry behind.
  if (!entry.running && entry.pending.size === 0 && entry.tools.size === 0 && !entry.input && entry.queuedCount === 0) {
    registry.delete(id);
    return;
  }
  commit(id, entry, now);
}

/**
 * Before re-subscribing to a session: clear transient state and mute frames.
 * Pending UI requests and running tools are replayed by the wrapper on subscribe.
 */
export function beginRunActivityReconcile(sessionId: string): void {
  const id = String(sessionId || "");
  if (!id) return;
  reconciling.add(id);
  const entry = registry.get(id);
  if (!entry) return;
  // Re-attached entry from before a reload: its input line may be the only gap the
  // replay cannot refill (user messages are not replayed).
  seedInputFromHistory(entry);
  entry.running = true;
  entry.tools.clear();
  entry.pending.clear();
  entry.streaming = false;
  entry.compacting = false;
  entry.retrying = false;
}

/** After the replay: publish one frame for the reconciled state. */
export function endRunActivityReconcile(sessionId: string, now: number = Date.now()): void {
  const id = String(sessionId || "");
  if (!id) return;
  reconciling.delete(id);
  const entry = registry.get(id);
  if (!entry) return;
  commit(id, entry, now);
}

/** Session ended or wrapper destroyed: drop the entry and tell clients. */
export function dropRunActivity(sessionId: string): void {
  const id = String(sessionId || "");
  if (!id) return;
  const had = registry.has(id) || timers.has(id) || sent.has(id);
  reconciling.delete(id);
  registry.delete(id);
  if (!had) return; // nothing to clean: do not spam a gone frame
  publishGone(id);
}

/** Snapshot for `GET /run-activity`. */
export function snapshotRunActivities(): RunActivityView[] {
  return [...registry.values()].map(runActivityView);
}

/** Drop entries whose session is no longer running (reload can miss the end callback). */
export function pruneRunActivities(runningIds: Iterable<string>): void {
  const keep = new Set([...runningIds].map(String));
  for (const id of [...registry.keys()]) {
    if (keep.has(id)) continue;
    registry.delete(id);
    const timer = timers.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.delete(id);
    }
    sent.delete(id);
  }
}

export function bindRunActivityPublisher(fn: ((type: string, data: Record<string, unknown>) => void) | null): void {
  publishFn = fn;
}

/** Bind the last-user-message lookup (session index); unbind on shutdown. */
export function bindRunActivityInputSource(fn: ((sessionId: string) => string) | null): void {
  inputSource = fn;
}

/** Shutdown / reload: drop the publisher and pending timers, keep the registry. */
export function resetRunActivityBusState(): void {
  publishFn = null;
  inputSource = null;
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  sent.clear();
  reconciling.clear();
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS;
}

/** Tests: interval injection (reset by resetRunActivityBusState). */
export function __setRunActivityMinIntervalForTest(ms: number): void {
  minIntervalMs = Math.max(0, ms);
}

/** Tests: clear everything. */
export function __resetRunActivityForTest(): void {
  inputSource = null;
  registry.clear();
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  sent.clear();
  reconciling.clear();
  publishFn = null;
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS;
}

/** Tests: read one entry. */
export function __peekRunActivity(sessionId: string): RunActivityView | undefined {
  const entry = registry.get(sessionId);
  return entry ? runActivityView(entry) : undefined;
}
