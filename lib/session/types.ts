/**
 * Session handle abstraction — the seam between pi-web's UI/API layer and
 * whatever actually drives an agent session.
 *
 * Design borrowed from two production multi-agent systems:
 *
 * - cc-connect (Go): minimal mandatory Agent/AgentSession interfaces plus a
 *   large set of OPTIONAL capability interfaces probed via type assertion at
 *   runtime. Proven across 16 agent backends (claude code, codex, gemini,
 *   cursor, kimi, pi, ...).
 *
 * - DSH (TypeScript): explicit `SubagentCapabilities` objects declared by each
 *   provider, with the "fail loud, no silent degradation" rule — a request
 *   needing an unsupported capability is rejected with a typed error rather
 *   than accepted-then-ignored.
 *
 * We take cc-connect's minimal core + capability breadth and express it in
 * DSH's declarative style: each SessionHandle publishes a `capabilities`
 * object up front. Callers check capabilities before calling; calling an
 * unsupported method throws {@link UnsupportedCapabilityError}. UI layers read
 * `capabilities` to hide or disable the corresponding controls.
 *
 * Layers:
 *
 *   Layer 3  API routes / React UI          — depends only on SessionHandle
 *   Layer 2  SessionHandle + Capabilities   — this file
 *   Layer 1  Providers (local/attach/spawn) — createSession() factories
 */

// ============================================================================
// Capabilities
// ============================================================================

/**
 * What a session backend can do, declared up front (DSH style).
 *
 * Every flag maps to one or more SessionHandle methods. A `false` flag means
 * the corresponding method throws {@link UnsupportedCapabilityError} and the
 * UI should hide/disable the control.
 *
 * Capability vocabulary follows cc-connect's optional-interface set where a
 * counterpart exists:
 *
 *   cc-connect interface        → capability flag
 *   ─────────────────────────────────────────────────
 *   ModelSwitcher               → setModel
 *   ReasoningEffortSwitcher     → setThinkingLevel
 *   ContextUsageReporter        → contextUsage
 *   ContextCompressor           → compact
 *   AgentSessionCanceller       → abort (always true in our core)
 *   HistoryProvider             → getMessages
 *   SessionDeleter              → deleteSession
 *   ToolAuthorizer              → setActiveTools
 *   CommandProvider/SkillProvider → getCommands
 */
export interface SessionCapabilities {
  /** Queue a steering message mid-run (pi: steering queue). */
  steer: boolean;
  /** Queue a follow-up message for after the current run. */
  followUp: boolean;
  /** Read the full message list / entries of the session. */
  getMessages: boolean;
  /** Report live context usage for the active model. */
  contextUsage: boolean;
  /** Switch the active model at runtime. */
  setModel: boolean;
  /**
   * Model Gateway (aiti-model-gateway) posture for this backend:
   *   "none"        — not wired (no pi-model entries, no env injection);
   *   "env-restart" — gateway env is injected at spawn; switching gateway models needs a
   *                   restart of the session (the env is process-scoped);
   *   "rpc"         — the backend forwards the new gateway model ref per request
   *                   (setModel hot-switch works without a restart).
   * Absent = "none" (older extensions keep their behavior).
   */
  gateway?: "none" | "env-restart" | "rpc";
  /** Switch thinking level (clamped to model capability). */
  setThinkingLevel: boolean;
  /** Fork the session from an entry into a new session file. */
  fork: boolean;
  /**
   * Copy the WHOLE session into a new backend session (the composer's Fork) — for
   * backends whose store is not a pi session file. The backend returns the child's
   * composite id; the host creates the child's placeholder row. Capability name ==
   * method name. Intentionally not in FULL_CAPABILITIES: a backend without the
   * method must not advertise it.
   */
  forkSession?: boolean;
  /**
   * `fork` / `fork_branch` are a FILE-level branch copy, executed by the host: the
   * branch up to the target is written to a new session file and the backend process
   * is never asked (it keeps running on the source). pi spawn: its RPC fork moves the
   * subprocess to a NEW session file while the wrapper registry (key, socket, systemd
   * unit) keeps the SOURCE id — reopening the source was then refused as "already
   * hosted", and the copy could get a second agent on the same file.
   */
  forkFileBranch?: boolean;
  /**
   * fork(reset) — the "edit from here" fork — rebinds the hosted record to a branched
   * child session and reports the new id via newSessionFile (pi spawn: the RPC fork moves
   * the subprocess to a new session file, so the old id would keep reading the stale
   * pre-edit file on disk). The frontend must switch the shell over to that id and hand
   * the edited message to it. Absent/false = the fork keeps the current record id and
   * continues in place (zcode-shaped backends rebuild under the old key).
   */
  forkRebindHandoff?: boolean;
  /** Set the display name of the session. */
  renameSession: boolean;
  /** Compact (summarize) the conversation context. */
  compact: boolean;
  /** Execute a bash command inside the session context. */
  executeBash: boolean;
  /** List configured tools. */
  listTools: boolean;
  /** Enable/disable tools by name. */
  setActiveTools: boolean;
  /** Navigate the session tree to another entry. */
  navigateTree: boolean;
  /** Delete the session permanently. */
  deleteSession: boolean;
  /** List available slash commands (extension commands/templates/skills). */
  getCommands: boolean;

  // ---- Advanced capabilities (cc-connect parity) ──────────────────────────────────
  /** Respond to an agent tool-permission request (cc-connect RespondPermission; e.g. CC's can_use_tool). */
  respondPermission: boolean;
  /**
   * Respond to an agent interaction-primitive request (interaction_request events:
   * plan approval / question prompts). External backend adapters map their native
   * ask/approve protocols (e.g. ExitPlanMode / AskUserQuestion) onto the
   * interaction_request event plus this method; the frontend renders uniform
   * approval/question cards.
   */
  respondInteraction: boolean;
  /**
   * Respond to a start-plan captcha request (provider_runtime_headers_request event →
   * respond_provider_headers command; plan sign-up flow: the frontend runs the official
   * AliyunCaptcha SDK and returns captchaVerifyParam, and the backend re-upserts with
   * the headers attached).
   */
  respondProviderHeaders: boolean;
  /** rpc-ui-bridge: claimed card's done(value) over the backend's own channel. */
  customUiResult: boolean;
  /** rpc-ui-bridge: a card's send(message) → the extension's onMessage. */
  customUiMessage: boolean;
  /** rpc-ui-bridge: ANSI-panel keystrokes for an unclaimed custom. */
  extensionUiInput: boolean;
  /** Query account/model usage and cost (cc-connect UsageReporter). */
  getUsage: boolean;
  /** List models selectable on this backend (cc-connect AvailableModels; data source for the model picker). */
  listModels: boolean;
  /** Send file attachments alongside a message (block-level PDF/document support; plain images don't count — those go through images). */
  fileAttachments: boolean;
  /** Switch the permission mode at runtime (cc-connect ModeSwitcher; e.g. CC's set_permission_mode). */
  setPermissionMode: boolean;
  /**
   * Are steering entries manageable (recall/move/convert/clear)? True for the local
   * pi session and pi-protocol backends (their remote queue reinjects on change);
   * absent/false for CLI backends whose steer entries were already injected into the
   * peer process — the protocol can't take them back, so the queue panel shows those
   * rows read-only. Only meaningful together with `steer`.
   */
  steerQueueManage?: boolean;
}

/**
 * Convenience preset: everything supported. Local in-process sessions use this.
 */
export const FULL_CAPABILITIES: SessionCapabilities = {
  steer: true,
  followUp: true,
  getMessages: true,
  contextUsage: true,
  setModel: true,
  setThinkingLevel: true,
  fork: true,
  // forkRebindHandoff stays unset for local sessions (they rewind via navigateTree, not fork).
  renameSession: true,
  compact: true,
  executeBash: true,
  listTools: true,
  setActiveTools: true,
  navigateTree: true,
  deleteSession: true,
  getCommands: true,
  respondPermission: false, // not applicable to local sessions (permissions go through the TUI/extension UI)
  respondInteraction: false, // not applicable to local sessions (interactions go through the TUI/extension UI)
  respondProviderHeaders: false, // not applicable to local sessions
  customUiResult: false,
  customUiMessage: false,
  extensionUiInput: false,
  // getUsage: the handle has no backend-owned getUsage; the handle-adapter's
  // pi-family fallback answers with the session provider's account quota from
  // the usage-adapter registry (plan: pi-web-pi-session-provider-quota §4-A3/A4).
  getUsage: true,
  listModels: true,
  fileAttachments: false,
  setPermissionMode: false,
  steerQueueManage: true,
};

/** Build a partial capability set with everything unspecified = false. */
export function capabilities(partial: Partial<SessionCapabilities>): SessionCapabilities {
  return { ...FULL_CAPABILITIES, ...partial };
}

// ============================================================================
// Core value types (transport-neutral)
// ============================================================================

/** Minimal model identity used across backends. */
export type HandleModel = {
  id: string;
  provider: string;
};

/** Image attachment for prompts. Base64-encoded data URLs payloads. */
export type HandleImage = {
  type: "image";
  data: string;
  mimeType: string;
};

export type PromptOptions = {
  images?: HandleImage[];
  /** File attachments (PDF/documents etc.). @capability fileAttachments */
  files?: HandleFileAttachment[];
  /** How to queue when streaming: interrupt vs wait. Requires steer/followUp capability. */
  streamingBehavior?: "steer" | "followUp";
};

/**
 * What the backend did with a prompt.
 *
 * `queued: true` — the message waits in the backend's queue and starts no turn of
 * its own (the run it joins will deliver it). A caller that assumed it started a
 * run must not keep showing it as a sent message; the queue rows are its home
 * until the backend delivers it.
 */
export type PromptSubmission = { queued?: boolean };

/** Bash execution outcome, normalized across backends. */
export type HandleBashResult = {
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
};

/** Slash command info, normalized across backends. */
export type HandleCommandInfo = {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
};

/** The user's decision on a tool-permission request (mirrors cc-connect's PermissionResult). */
export type PermissionDecision = {
  behavior: "allow" | "deny";
  /** On allow, may carry corrected tool input arguments. */
  updatedInput?: Record<string, unknown>;
  /** Reason when denying. */
  message?: string;
  /**
   * Answer precisely against the host's option table (permission_request event
   * options[].optionId, e.g. ACP's allow_always = "always allow"). When optionId is
   * present the handle treats it as authoritative; behavior is only fallback semantics.
   */
  optionId?: string;
};

/**
 * Interaction-primitive request (the unified shape of handle events with
 * type="interaction_request").
 *
 * Interaction primitives: the agent pauses mid-turn to ask the user for a decision —
 *   - kind="plan_approval": plan approval (e.g. ExitPlanMode; plan = full plan text)
 *   - kind="ask_user": question prompts (e.g. AskUserQuestion; questions = questions + option groups)
 *   - kind="permission": tool permission (reserved; redundant alternate view of permission_request)
 *   - kind="open_url": OAuth login link (e.g. omp login; url/launchUrl fields, one-way, no answer expected)
 *   - kind="generic": anything else in free form (prompt + input only)
 * Backends map their native protocols onto this shape; the convention that consumers
 * ignore unknown kinds gracefully keeps older frontends safe.
 */
export type InteractionRequestEvent = {
  type: "interaction_request";
  /** Unique request id (addressing key for respondInteraction). */
  requestId: string;
  kind: "plan_approval" | "ask_user" | "permission" | "open_url" | "generic";
  /** Originating tool name (e.g. "ExitPlanMode" / "AskUserQuestion"). */
  toolName?: string;
  /** Request description (the agent's one-line rationale/context). */
  prompt?: string;
  /** plan_approval: full plan text (markdown). */
  plan?: string;
  /** open_url: full login/authorization URL (for opening in a browser). */
  url?: string;
  /** open_url: local short link (proxy/redirect wrapper for long OAuth URLs; prefer it for copy-paste). */
  launchUrl?: string;
  /** ask_user: question groups (question is the addressing key — answers are filled in by it). */
  questions?: Array<{
    header?: string;
    question: string;
    multiSelect?: boolean;
    options?: Array<{ label: string; description?: string }>;
  }>;
  /** Raw request payload (backend-defined; the frontend's generic card renders it as a fallback). */
  input?: unknown;
};

/** The user's answer to an interaction-primitive request (input to SessionHandle.respondInteraction). */
export type InteractionAnswer = {
  /** accept = approve/submit the selection; decline = reject. */
  action: "accept" | "decline";
  /** ask_user: answers keyed by question text; single-select = string (option label), multi-select = string array. */
  answers?: Record<string, string | string[]>;
  /** Feedback text when declining a plan_approval (backends should relay it to the agent as the rejection reason so the plan can be revised). */
  message?: string;
};

/**
 * File attachment (aligned with cc-connect Send's FileAttachment).
 * data is base64; backends map it to their protocol's attachment blocks by
 * mimeType (e.g. CC: image/* → image block, application/pdf etc. → document block).
 */
export type HandleFileAttachment = {
  /** Base64-encoded file content. */
  data: string;
  mimeType: string;
  filename?: string;
};

/** A permission mode a backend declares (the composer dropdown's list). */
export type PermissionModeInfo = {
  /** CC-family mode id (default/acceptEdits/plan/dontAsk/bypassPermissions/auto). */
  id: string;
  /** Display name; the frontend falls back to a label per known id. */
  name?: string;
  description?: string;
};

/** Selectable model (mirrors cc-connect's ModelOption: name+desc+alias). */
export type HandleModelOption = {
  id: string;
  provider: string;
  /** Display name (display_name; defaults to id). */
  label?: string;
  /** Short alias (e.g. "sonnet" → full id) for quick /model switching. */
  alias?: string;
  /** Server marked the model unavailable (quota/plan state); rendered greyed, not selectable. */
  disabled?: boolean;
  /** Locale-keyed pill tag from catalog metadata ("New" / "Free" / off-peak promo); host localizes. */
  badge?: { en: string; zh: string };
};

/** Account-level quota bucket (main allowance / add-on packs / org packs etc.). */
export type UsageBucket = {
  name: string;
  total?: number;
  used?: number;
  remaining?: number;
  /** 0-100; used as-is when the backend provides it, otherwise the caller derives it from total/used. */
  usedPercent?: number;
  limitReached?: boolean;
};

/** Usage/cost snapshot (simplified cc-connect UsageReporter, normalized across backends). */
export type UsageReport = {
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  /** Current turn number (filled when the backend knows it). */
  numTurns?: number;
  /** Plan name ("free" | "pro" | ..., filled when the backend knows it). */
  plan?: string;
  /** Account-level quota buckets (aligned with qoder's user_quota/add_on_quota/org_resource_package). */
  buckets?: UsageBucket[];
  /** Credits balance (backends billed in credits; e.g. the qoder quota API). */
  credits?: { remaining?: number; used?: number; usedPercent?: number; unit?: string; expiresAt?: number };
  /** Whether the quota is exhausted. */
  quotaExceeded?: boolean;
};

// ============================================================================
// Errors (fail loud, DSH rule)
// ============================================================================

/** Thrown when calling a method whose capability flag is false. */
export class UnsupportedCapabilityError extends Error {
  readonly capability: string;
  readonly source: string;

  constructor(capability: string, source: string) {
    super(`Capability "${capability}" is not supported by session backend "${source}"`);
    this.name = "UnsupportedCapabilityError";
    this.capability = capability;
    this.source = source;
  }
}

/** The registry claims ownership but the backend is unreachable — callers must fail rather than fall back to opening locally (single-writer invariant). */
export class BridgeOccupiedError extends Error {
  readonly sessionFile: string;
  constructor(sessionFile: string, detail: string) {
    // Actionable, not an internal invariant: the session is reachable, just not from
    // this host process at this moment (another pi process or a cold-starting wrapper
    // owns it). "Refusing to open locally" only told the user that something
    // happened; a reload/retry actually attaches to the live owner.
    super(`This session is hosted by a separate pi process (${detail}). Reload the page to attach to it, or try again in a few seconds.`);
    this.name = "BridgeOccupiedError";
    this.sessionFile = sessionFile;
  }
}

/** Thrown when the backend process/connection is gone. */
export class SessionDeadError extends Error {
  constructor(source: string, detail?: string) {
    super(detail ?? `Session backend "${source}" is no longer alive`);
    this.name = "SessionDeadError";
  }
}

// ============================================================================
// Events
// ============================================================================

/**
 * Transport-normalized agent event.
 *
 * Backends map their native event vocabulary onto `type` strings that the
 * frontend already understands (the same event names pi-web renders today:
 * message_start/update/end, tool_execution_*, agent_start/end/settled,
 * turn_start/end, model_select, ...). Backend-specific extras may add fields;
 * unknown types must be ignored gracefully by consumers.
 */
export type HandleEvent = {
  type: string;
  [key: string]: unknown;
};

export type HandleEventListener = (event: HandleEvent) => void;

// ============================================================================
// SessionHandle — the mandatory core (cc-connect minimalism)
// ============================================================================

/**
 * Uniform handle over one running agent session, regardless of backend.
 *
 * The four members prompt/abort/subscribe/dispose are MANDATORY — every
 * backend implements them (cc-connect's Send/Events/Close equivalent).
 * Everything else is gated by `capabilities`.
 */
export interface SessionHandle {
  /** Stable session identifier (backend-scoped). */
  readonly id: string;

  /**
   * Which backend created this handle: "local" | "attach" | "spawn" | ...
   * Used for UI badges and error messages.
   */
  readonly source: string;

  /** Whether idle reaping may dispose this handle's process (E6/E13). Default false. */
  readonly reapable?: boolean;

  /** Declared capability set. Checked before calling optional methods. */
  readonly capabilities: SessionCapabilities;

  // ---- mandatory core ----------------------------------------------------

  /**
   * Send a user message. Triggers a turn when idle; queues per opts when running.
   * Returns a disposition when the backend queued the message instead of starting
   * a turn (`{ queued: true }`) — backends with a plain `void` answer never do.
   */
  prompt(text: string, options?: PromptOptions): Promise<void | PromptSubmission>;

  /** Optional raw command channel (attach/socket backends): send a JSONL command frame and resolve its response data. */
  send?(command: Record<string, unknown>): Promise<unknown>;

  /** Cancel the current run (or pending work). Never kills the session itself. */
  abort(): Promise<void>;

  /** Subscribe to normalized agent events. Returns unsubscribe function. */
  subscribe(listener: HandleEventListener): () => void;

  /** Release resources. Idempotent. Does NOT necessarily delete the session file. */
  dispose(): Promise<void>;

  // ---- state queries (cheap, always available in some form) ---------------

  /** Whether the underlying process/connection is alive. */
  alive(): boolean;

  /** Whether the agent is currently streaming/running a turn. */
  isRunning(): boolean;

  /** Current model, if known. */
  getModel(): HandleModel | undefined;

  /**
   * Current reasoning level of the backend's agent, when the backend reports one
   * (pi spawn/attach: the child's live level). Returns undefined when unknown — the
   * state read then leaves the field out so the page keeps the level derived from the
   * session transcript instead of being told a made-up `off`.
   */
  getThinkingLevel?(): string | undefined;

  /** Working directory of the session (backend-provided; empty string if unknown). */
  readonly cwd: string;

  /**
   * Last activity time (epoch ms). External agent sessions appear in the sidebar as
   * placeholder-file (uuid) rows; the placeholder file is a static anchor with no
   * conversation, so its `modified` freezes at creation time. After the conversation
   * continues the handle has activity but the placeholder row never updates on its
   * own — /api/sessions uses this method to overlay the live activity time from an
   * alive handle onto the placeholder row's modified. Returns undefined when not
   * implemented (behavior unchanged).
   */
  getLastActivity?(): number | undefined;

  // ---- optional operations (capability-gated) -----------------------------

  /** @capability steer */
  steer?(text: string, images?: unknown[]): Promise<void>;
  /** @capability followUp */
  followUp?(text: string, images?: unknown[]): Promise<void>;
  /** @capability getMessages */
  getMessages?(): Promise<unknown[]>;
  /**
   * The assistant reply being streamed right now, as a partial message with the
   * content blocks produced so far (thinking / text / tool calls). The SSE
   * reconnect snapshot reads it, so a page that reloads mid-reply keeps what has
   * already streamed — thinking exists only in the live stream, so without it a
   * refresh loses that block. Backends that do not keep an in-flight segment omit
   * this; the host adapter then rebuilds a partial message from the events it saw
   * since the stream opened.
   */
  getStreamingMessage?(): unknown;
  /** Optional: replace this handle's in-memory history with a fuller snapshot
   *  captured from the previous hosting process (switch/session restart). */
  restoreHistory?(messages: unknown[]): void;
  /** @capability contextUsage */
  getContextUsage?():
    | { percent: number | null; contextWindow: number; tokens: number | null }
    | undefined;
  /** @capability setModel */
  setModel?(model: HandleModel): Promise<boolean>;
  /** @capability setThinkingLevel */
  setThinkingLevel?(level: string): void;
  /** @capability fork */
  fork?(entryId: string, opts?: { reset?: boolean; editEntryId?: string }): Promise<{ cancelled: boolean; newSessionFile?: string }>;
  /** @capability forkSession */
  forkSession?(): Promise<{ sessionId: string }>;
  /** @capability renameSession */
  setSessionName?(name: string): void;
  /** @capability compact */
  compact?(customInstructions?: string): Promise<unknown>;
  /** @capability executeBash */
  executeBash?(
    command: string,
    onChunk?: (chunk: string) => void,
  ): Promise<HandleBashResult>;
  /** @capability listTools */
  getAllTools?(): Promise<Array<{ name: string; description: string }>> | Array<{ name: string; description: string }>;
  /** @capability setActiveTools */
  setActiveTools?(names: string[]): void;
  /** @capability navigateTree */
  navigateTree?(
    targetId: string,
    options?: { summarize?: boolean },
  ): Promise<{ cancelled: boolean }>;
  /** @capability deleteSession */
  deleteSession?(): Promise<void>;
  /** @capability getCommands */
  getCommands?(): Promise<HandleCommandInfo[]>;
  /**
   * Command argument completions executed inside the backend (pi spawn: the rpc-ui-bridge
   * plugin answers over its UI socket; local wrappers answer directly).
   */
  getArgumentCompletions?(name: string, prefix: string): Promise<Array<{ value: string; label: string; description?: string }> | null>;
  /**
   * Backend-side queue management primitive (adapter for the queue keeper; local
   * sessions keep their own mirror in the wrapper and never take this path).
   * When unimplemented the adapter's queue command family stays a no-op
   * (backward compatible).
   * @capability queueManage
   */
  queueManage?(req: {
    action: "list" | "clear" | "move" | "convert" | "remove" | "recall" | "requeue";
    kind?: "steer" | "followUp";
    from?: number;
    to?: number;
    index?: number;
    targetKind?: "steer" | "followUp";
    text?: string;
    /** requeue only: image attachments of the edited entry (requeue_at keeps them, same as the in-process wrapper path). */
    images?: Array<{ type?: unknown; data: string; mimeType: string }>;
  }): Promise<{
    steering: string[];
    followUp: string[];
    /** Parallel attachment markers (same indexes as the arrays above) — queue-row icons. */
    steeringHasImages?: boolean[];
    followUpHasImages?: boolean[];
    entry?: { text: string };
    removed?: { id: string; kind: string; text: string; hasImages: boolean; queuedAt: number };
  }>;
  /**
   * Full live queue WITH images (the queue panel's attachment viewer fetches entry
   * images through the export_queue command). Absent → the adapter answers null
   * (the viewer then shows nothing for backends that cannot serve images).
   */
  queueExport?(): Promise<{ live: unknown[]; recovery: unknown[] } | null>;
  /**
   * Task-list snapshot (read-only mirror of the agent session's working plan; the
   * real-data source for get_state, probed by method presence — same pattern as
   * queueManage. The protocol has no write methods → no mutation primitives).
   * @capability taskList
   */
  taskList?(): Promise<{
    todos: Array<{ content: string; status: "pending" | "in_progress" | "completed"; priority?: string }>;
  }>;
  /**
   * Respond to a pending tool-permission request (the request behind
   * type="permission_request" in the event stream).
   * @capability respondPermission
   */
  respondPermission?(requestId: string, decision: PermissionDecision): Promise<boolean>;
  /**
   * Respond to a pending interaction-primitive request (the request behind
   * type="interaction_request" in the event stream).
   * Returns false when the request is stale/no longer exists (timed out and
   * cleaned up, turn ended, etc.).
   * @capability respondInteraction
   */
  respondInteraction?(requestId: string, answer: InteractionAnswer): Promise<boolean>;
  /** rpc-ui-bridge: a claimed card's done(value). Returns false when stale. @capability customUiResult */
  customUiResult?(requestId: string, value: unknown): Promise<boolean>;
  /** rpc-ui-bridge: a card's send(message) → the extension's onMessage. @capability customUiMessage */
  customUiMessage?(requestId: string, message: unknown): Promise<boolean>;
  /** rpc-ui-bridge: ANSI-panel keystrokes for an unclaimed custom. @capability extensionUiInput */
  handleExtensionUiInput?(requestId: string, data: string): Promise<boolean>;
  /**
   * Respond to a start-plan captcha-solving request (event stream type=
   * "provider_runtime_headers_request"). On success carries captchaVerifyParam
   * (plus optional region); on cancel/failure carries cancel/error.
   * Returns false = the request is stale.
   * @capability respondProviderHeaders
   */
  respondProviderHeaders?(requestId: string, answer: {
    captchaVerifyParam?: string;
    region?: string;
    error?: string;
    cancel?: boolean;
  }): Promise<boolean>;
  /** Usage/cost snapshot of the most recent turn; credits-billed account backends (e.g. qoder) query an API and may return a Promise. @capability getUsage */
  getUsage?(): UsageReport | undefined | Promise<UsageReport | undefined>;
  /**
   * Full session statistics from the backend's own runtime: per-role message counts,
   * tokens, cost, and the session file path. Preferred over getUsageTotals (which
   * cannot express per-role counts or a file path, so the stats panel stayed all
   * zeros / "In-memory" for disk-persisted external sessions). pi's RPC wire protocol
   * carries get_session_stats (session.getSessionStats()), so spawn handles forward
   * it directly. Shape mirrors pi's SessionStats with every field optional so a
   * partial backend degrades field-by-field; the adapter folds in getContextUsage()
   * and a computed tokens.total when absent. When unimplemented (or the read
   * fails) the adapter falls back to getUsageTotals + zeros (behavior unchanged).
   */
  getSessionStats?(): Promise<{
    sessionFile?: string;
    sessionId?: string;
    userMessages?: number;
    assistantMessages?: number;
    toolCalls?: number;
    toolResults?: number;
    totalMessages?: number;
    tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
    cost?: number;
    credits?: number;
    /** No token accounting at all (credits-billed backends): token zeros are "unknown". */
    tokensUnreported?: boolean;
    contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null };
  } | undefined>;
  /**
   * Session-cumulative usage (accumulated per turn while the handle's process is
   * alive; reset on process restart, not a persistent metric). The data source that
   * turns get_session_stats from hardcoded all-zeros into real totals for external
   * backends. Superseded by getSessionStats when the backend implements it. When
   * unimplemented the stats panel stays all zeros (behavior unchanged).
   */
  getUsageTotals?(): {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
    /** Credits consumed by the session (backends billed in credits, e.g. qoder). */
    credits?: number;
    turns?: number;
    /** No token accounting at all (credits-billed backends): token zeros are "unknown". */
    tokensUnreported?: boolean;
  } | undefined;
  /** Models selectable on this backend. @capability listModels */
  getAvailableModels?(): Promise<HandleModelOption[]>;
  /**
   * Switch the permission mode at runtime (e.g. "default"/"acceptEdits"/"plan"/"bypassPermissions").
   * @capability setPermissionMode
   */
  setPermissionMode?(mode: string): Promise<boolean>;
  /**
   * Permission modes this backend declares (the UI's mode list). Presence-based, not
   * capability-gated: a backend that can switch modes but knows only its own ids still
   * answers with them; absent = the frontend falls back to its static list.
   * Ids are CC-family names (default/acceptEdits/plan/dontAsk/bypassPermissions/auto) —
   * ACP-family backends map their own modeIds at the extension boundary.
   */
  getPermissionModes?(): PermissionModeInfo[];
  /**
   * The mode in effect right now, if the backend knows it (spawn args, last set_mode echo).
   * Presence-based like getPermissionModes: the frontend's dropdown label reads it, and a
   * backend without it keeps showing the default label.
   */
  getPermissionMode?(): string | undefined;
}

// ============================================================================
// Capability-guard helper
// ============================================================================

/**
 * Guard for optional methods: throws the typed error when the capability is
 * absent. Implementations call this at the top of every optional method.
 *
 * ```ts
 * async setModel(model: HandleModel) {
 *   guard(this, "setModel");
 *   ...
 * }
 * ```
 */
export function guard(
  handle: Pick<SessionHandle, "source"> & { capabilities: SessionCapabilities },
  capability: keyof SessionCapabilities,
): void {
  if (!handle.capabilities[capability]) {
    throw new UnsupportedCapabilityError(capability, handle.source);
  }
}
