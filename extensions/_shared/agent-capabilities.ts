/**
 * Agent capability vocabulary (pure data, no enforcement).
 *
 * One list of the keys an agent backend may declare on its SessionHandle, plus the
 * handle method each key is backed by. Extensions and the host both read this list;
 * nothing validates against it at runtime or compile time by design (manual audit).
 *
 * The host's `SessionCapabilities` (aiti-ai lib/session/types.ts) remains the
 * runtime contract. Keys marked "extension-declared" are real capabilities that
 * the host type has not absorbed yet.
 */

export const AGENT_CAPABILITY_KEYS = [
  // ---- lifecycle / chat ----
  "steer",
  "followUp",
  "getMessages",
  "contextUsage",
  "setModel",
  "gateway",
  "setThinkingLevel",
  "fork",
  "forkSession",
  "forkFileBranch",
  "forkRebindHandoff",
  "renameSession",
  "compact",
  "executeBash",
  "listTools",
  "setActiveTools",
  "navigateTree",
  "deleteSession",
  "getCommands",
  "respondPermission",
  "respondInteraction",
  "respondProviderHeaders",
  "customUiResult",
  "customUiMessage",
  "extensionUiInput",
  "getUsage",
  "listModels",
  "fileAttachments",
  "setPermissionMode",
  "steerQueueManage",
  "queueManage",
  // ---- extension-declared (host type not yet updated) ----
  "subagents",
  "taskList",
  "argumentCompletions",
] as const;

export type AgentCapabilityKey = (typeof AGENT_CAPABILITY_KEYS)[number];

/** `gateway` carries a posture string; every other key is a boolean. */
export type AgentCapabilityValue = boolean | "none" | "env-restart" | "rpc";

/** Loose declaration shape: deliberately no key-level type enforcement. */
export type AgentCapabilities = Partial<Record<AgentCapabilityKey, AgentCapabilityValue>>;

/** A capability that is off unless a probe/feature says otherwise. */
export type AgentCapabilityGate = {
  key: AgentCapabilityKey;
  /** One user-facing line explaining why the capability is unavailable. */
  reason: string;
  /** Probe or feature id that decides it, when one exists. */
  probe?: string;
};

/**
 * Handle method(s) that back a capability. An empty list means the capability has no
 * standalone handle method (host-side semantics, launch posture, or a prompt parameter).
 */
export const CAPABILITY_TO_HANDLE_METHOD: Record<AgentCapabilityKey, readonly string[]> = {
  steer: ["steer"],
  followUp: ["followUp"],
  getMessages: ["getMessages"],
  contextUsage: ["getContextUsage"],
  setModel: ["setModel"],
  gateway: [], // launch posture (none | env-restart | rpc), not a method
  setThinkingLevel: ["setThinkingLevel"],
  fork: ["fork"],
  forkSession: ["forkSession"],
  forkFileBranch: [], // host executes the file-level branch copy
  forkRebindHandoff: [], // semantics of fork(reset), not a method
  renameSession: ["setSessionName"],
  compact: ["compact"],
  executeBash: ["executeBash"],
  listTools: ["getAllTools", "getTools", "send"],
  setActiveTools: ["setActiveTools"],
  navigateTree: ["navigateTree"],
  deleteSession: ["deleteSession"],
  getCommands: ["getCommands"],
  respondPermission: ["respondPermission"],
  respondInteraction: ["respondInteraction"],
  respondProviderHeaders: ["respondProviderHeaders"],
  customUiResult: ["customUiResult"],
  customUiMessage: ["customUiMessage"],
  extensionUiInput: ["handleExtensionUiInput"],
  getUsage: ["getUsage"],
  listModels: ["getAvailableModels"],
  fileAttachments: [], // prompt images parameter surface
  setPermissionMode: ["setPermissionMode"],
  steerQueueManage: ["queueManage"], // queue mutation flag, served by the queue surface
  queueManage: ["queueManage"],
  subagents: [], // observes/forwards child agents, no standalone method
  taskList: ["taskList"],
  argumentCompletions: [], // protocol surface (CLI argument completion); host UI reads it as data
};

/**
 * Keys scheduled to disappear once the interaction unification lands
 * (permission_request/respondPermission -> interaction_request/respondInteraction).
 */
export const LEGACY_CAPABILITY_KEYS = ["respondPermission"] as const;
