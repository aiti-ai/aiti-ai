/**
 * Minimal local declarations of the DSH (DeepSeek Harness) Cordis surface —
 * shapes aligned with the installed @deepseek-ai packages (dsh-agent
 * runtime-types, dsh-tools, dsh-commands, dsh-system-prompt, dsh-llm) so the
 * plugin compiles without importing peer types. Runtime dispatch is by event
 * string and structural shape only; peer packages stay external in the bundle.
 */

import type { Registry, RulesSource } from "@aiti-ai/secret-mask-core";

// ---- cordis context surface (structural) ----

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface Disposer {
  (): void;
}

/** Everything the plugin touches on the Cordis context, structurally. */
export interface PluginContext {
  logger: Logger;
  on(event: string, handler: (...args: unknown[]) => unknown): Disposer;
  effect(dispose: () => void, label?: string): unknown;
  get(key: string): unknown;
}

export interface ToolsService {
  register(definition: ToolDefinition): Disposer;
  get(name: string, scope?: unknown): ToolDefinition | undefined;
  schemas(scope?: unknown): ToolSchema[];
}

export interface CommandsService {
  register(definition: CommandDefinition): Disposer;
}

export interface SystemPromptService {
  section(section: PromptSection): Disposer;
}

export type Ctx = PluginContext & {
  tools: ToolsService;
  commands: CommandsService;
  systemPrompt: SystemPromptService;
};

// ---- dsh-llm message shapes ----

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ContentBlock {
  type: string;
  [k: string]: unknown;
}

export interface Message {
  readonly id: string;
  readonly role: "system" | "user" | "assistant";
  readonly content: ContentBlock[];
  readonly source: { kind: string; plugin?: string } & Record<string, unknown>;
}

export interface UserMessage extends Message {
  readonly role: "user";
}

export interface GenerateOptions {
  provider: string;
  model: string;
  messages: Message[];
  system?: string;
  sessionId?: string;
  purpose?: "compaction" | "session-title";
  [k: string]: unknown;
}

// ---- dsh-agent events ----

export interface AgentLike {
  id: string;
  ctx?: Ctx & { tools: ToolsService };
}

export interface PreStepPayload {
  agent: AgentLike;
  messages: UserMessage[];
  turn: number;
  step: number;
  signal: AbortSignal;
}

export type PreStepDecision = { kind: "reject" } | { kind: "enter"; messages: UserMessage[] };

export interface SessionStartPayload {
  agent: AgentLike;
  source?: string;
}

// ---- dsh-tools execution shapes ----

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolOutputDeclaration {
  schema: unknown;
  render: (args: unknown, value: unknown) => ContentBlock[];
  presentationMeta?: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: ToolOutputDeclaration;
  execute: (args: unknown, exec: ToolExecution) => Promise<unknown>;
  finalizeContent?: (exec: ToolExecution, result: unknown) => ContentBlock[];
  timeoutMs?: number;
  isConcurrencySafe?: (args: unknown) => boolean;
  [k: string]: unknown;
}

export interface ToolExecution {
  token: unknown;
  callId: string;
  name: string;
  arguments: unknown;
  signal: AbortSignal;
  agent?: AgentLike;
  parent?: unknown;
}

export interface ToolExecutionResult {
  isError: boolean;
  value?: unknown;
  content: ContentBlock[];
  meta?: unknown;
  additionalContexts?: UserMessage[];
  error?: { message: string; info?: unknown };
}

export type PostToolDecision =
  | { kind: "accept"; content?: ContentBlock[]; additionalContexts?: UserMessage[] }
  | { kind: "accept"; value: unknown; additionalContexts?: UserMessage[] }
  | { kind: "block"; feedback: ContentBlock[]; additionalContexts?: UserMessage[] };

// ---- dsh-commands ----

export interface CommandInvocation {
  commandId: string;
  agent: AgentLike;
  rawInput: string;
  attachments: readonly unknown[];
  signal: AbortSignal;
}

export type CommandResult = { readonly kind: "success"; readonly text?: string } | { readonly kind: "error"; readonly text: string };

export interface CommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly input?: { readonly hint: string; readonly images?: boolean };
  readonly recordInput?: boolean;
  readonly handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>;
}

// ---- dsh-system-prompt ----

export interface PromptSection {
  readonly name: string;
  readonly order: number;
  readonly text: string | ((context: { scope?: unknown; signal?: AbortSignal }) => string);
  readonly complete?: boolean;
}

// ---- plugin-side state ----

/** Session state = the shared core state + nothing DSH-specific. */
/** Instance shape of the installed core's Registry class (bound as a var-class in the dist). */
export type RegistryInstance = InstanceType<typeof Registry>;
/** Instance shape of the installed core's RulesSource class (same var-class binding). */
export type RulesSourceInstance = InstanceType<typeof RulesSource>;

/**
 * Local mirror of core's SecretState (declared type-only in @aiti-ai/secret-mask-core
 * src/commands.ts; the installed dist erases it). Field-aligned with the core source.
 */
export interface SecretState {
  registry: RegistryInstance;
  enabled: boolean;
  salt: string;
  /** Persistence bucket key (usually the workspace/project root). */
  cwd: string;
  /** Legacy flag kept for status display only (no implicit persistence). */
  persisted: boolean;
  /** Per-send wire-payload audit (proof log). */
  audit: boolean;
  /** Summary of the most recent audit scan (set by the host audit hook). */
  lastAudit?: string;
  /** Legacy default snapshot path (deprecated; only used for the migration notice). */
  persistPath: string;
  /** Where per-send audit evidence is appended (host sets it). */
  auditPath: string;
  /** Session-file landing policy (G1). */
  landing: string;
  /** Modes this host can honour (mask: plain+ephemeral; vault: +vault). */
  landingModes?: readonly string[];
  /** Block tool calls that reference unmounted placeholders (G7). */
  guard: boolean;
  /** Refuse (instead of warn) when a side channel would carry raw values. */
  strict: boolean;
  /** Set when another package in the same session supersedes this one. */
  disabledBy?: string;
  /** L1 structured extraction from tool output / write inputs (default on). */
  extract?: boolean;
  /** L2 sensitive-file policy (default "learn"). */
  filePolicy?: "learn" | "block" | "off";
  /** L3 weak candidate handling (default "notify"). */
  weakMode?: "notify" | "auto" | "off";
  /** Latest tool output, bounded by the host (/secret learn last). */
  lastToolOutput?: string;
  /** Custom rules snapshot (host refreshes from RulesSource). */
  rules?: unknown[];
  rulesPath?: string;
  rulesError?: string;
}

export type SessionState = SecretState;

export interface PluginConfig {
  enabled: boolean;
  autoDetect: boolean;
  restoreToolArgs: boolean;
  audit: boolean;
  workspaceDir: string;
  /** Audit evidence file override (default ~/.dsh/secret-mask-audit.log). */
  auditPath?: string;
}
