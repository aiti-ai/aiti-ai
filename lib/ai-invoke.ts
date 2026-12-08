/**
 * ai-invoke — the generic "AI invocation" (invokeAI) the core exposes to extensions.
 *
 * Design (2026-08 architecture consolidation): the core **only** provides the lowest-level
 * model call and assembles no business logic.
 *   Input: arbitrary system + messages (or an append to the last message) + optional model/
 *   sampling parameters
 *   Output: { text, usage } — no completion/voice/context/project-snapshot/statistics (all of
 *   those belong to extensions)
 *   Accounting: extensions do their own bookkeeping once they receive usage (writing their
 *   own token ledger).
 *
 * Model: an independent ModelRuntime (reads ~/.pi/agent/models.json only, refreshOnCreate:false,
 * no persistence, zero network). The caller specifies the provider/modelId; the default is the
 * cheapest non-reasoning model globally.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { piModelsJsonPath } from "./pi-agent-dir.ts";

/** Text, or a multimodal part list (images are base64 + mimeType, forwarded verbatim). */
export type InvokeAIContent =
  | string
  | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
export interface InvokeAIMessage { role: "system" | "user" | "assistant"; content: InvokeAIContent }
export interface InvokeAIUsage { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface InvokeAIInput {
  /** Model: provider/modelId (e.g. "opencode-go-2" / "deepseek-v4-pro"); defaults to the cheapest non-reasoning model globally */
  provider?: string;
  modelId?: string;
  /** Caller extension id (merged in core accounting; auto-filled by the core injection layer) */
  caller?: string;
  /** Session id initiating the call (best-effort from the caller; the session panel filters "this session" usage by it) */
  sessionId?: string;
  system?: string;
  messages: InvokeAIMessage[];
  maxTokens?: number;
  temperature?: number;
  /** Reasoning level (e.g. "off"); only effective when the provider supports it */
  reasoning?: string;
}
export interface InvokeAIResult {
  text: string;
  provider: string;
  model: string;
  usage?: InvokeAIUsage;
}

// Docker normalization S2 (docker-image plan, appendix C A1): env takes priority; behavior unchanged when unset.
// Resolution goes through pi-agent-dir so `~` / file: / Windows drive paths behave like pi.
const MODELS_PATH = piModelsJsonPath();

let runtimePromise: Promise<ModelRuntime> | null = null;
let runtimeError: unknown = null;
function getRuntime(): Promise<ModelRuntime> {
  if (runtimeError) return Promise.reject(runtimeError);
  if (runtimePromise) return runtimePromise;
  runtimePromise = ModelRuntime.create({ modelsPath: MODELS_PATH, refreshOnCreate: false, allowModelNetwork: false })
    .catch((err) => { runtimeError = err; runtimePromise = null; throw err; });
  return runtimePromise;
}

type ModelLike = { provider: string; id: string; reasoning?: boolean; cost?: { input?: number } };

/**
 * Providers whose endpoint only exists inside the pi runtime's composer plugin
 * (models.json `combo: true`; baseUrl is a placeholder such as `http://combo.pmc.invalid/`).
 * A core-side ModelRuntime call can never reach them, so they must never be picked as the
 * default model — and callers that retry should skip them too.
 */
export function comboProviderIds(modelsPath: string = MODELS_PATH): Set<string> {
  const ids = new Set<string>();
  try {
    const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as {
      providers?: Record<string, { combo?: boolean }>;
    };
    for (const [id, provider] of Object.entries(raw.providers ?? {})) {
      if (provider?.combo) ids.add(id);
    }
  } catch {
    // models.json unavailable/partial: no filter (the call itself will report the real error).
  }
  return ids;
}

/** Cheapest-first ranking shared by the default pick and the retry candidates: non-reasoning
 *  before reasoning, then input cost, then a stable id tiebreak. Providers that cannot serve a
 *  core call are dropped: combo providers (no core-side endpoint) and providers without working
 *  credentials (built-in catalogs the user never configured). */
function rankedModels(all: ModelLike[], comboProviders: Set<string>, configured: Set<string>): ModelLike[] {
  return all
    .filter((m) => !comboProviders.has(m.provider) && configured.has(m.provider))
    .sort((a, b) => {
      const ra = a.reasoning ? 1 : 0, rb = b.reasoning ? 1 : 0;
      if (ra !== rb) return ra - rb;
      return ((a.cost?.input ?? 0) - (b.cost?.input ?? 0)) || a.id.localeCompare(b.id);
    });
}

/**
 * Providers with working credentials (models.json key / env / OAuth).
 *
 * Measured in this runtime setup: `ModelRuntime.create({ allowModelNetwork: false })` reports
 * nothing for models.json-literal keys through `getAvailable()`/`hasConfiguredAuth()` (0 of
 * 1705), while the sync per-provider auth status is right — so that is the filter used here.
 * Unknown providers count as unconfigured (a call would answer "Provider is not configured").
 */
function configuredProviderIds(reg: ModelRegistry): Set<string> {
  const ids = new Set<string>();
  for (const model of reg.getAll()) {
    const provider = model.provider;
    if (ids.has(provider)) continue;
    try {
      if (reg.getProviderAuthStatus(provider)?.configured) ids.add(provider);
    } catch {
      // Unknown/broken provider: leave it out.
    }
  }
  return ids;
}

/**
 * Ordered one-shot candidates (cheapest first, combo providers skipped) for callers that
 * retry: a provider can be configured yet unable to serve a particular request — a
 * plan-scoped endpoint like ark-plan answers 404 "The requested model does not support the
 * agent plan feature" for a plain completion.
 */
export async function listInvokeCandidates(limit = 3): Promise<Array<{ provider: string; modelId: string }>> {
  const runtime = await getRuntime();
  const reg = new ModelRegistry(runtime);
  const ranked = rankedModels(reg.getAll() as unknown as ModelLike[], comboProviderIds(), configuredProviderIds(reg));
  return ranked.slice(0, limit).map((m) => ({ provider: m.provider, modelId: m.id }));
}

async function resolveModel(provider?: string, modelId?: string): Promise<{ runtime: ModelRuntime; model: ModelLike }> {
  const runtime = await getRuntime();
  const reg = new ModelRegistry(runtime);
  const all = reg.getAll();
  if (provider && modelId) {
    const m = all.find((x) => x.provider === provider && x.id === modelId);
    if (m) return { runtime, model: m as unknown as ModelLike };
    throw new Error(`model-not-found:${provider}/${modelId}`);
  }
  // Default: cheapest non-reasoning within the provider → then globally. Providers that cannot
  // serve a core call are dropped (see rankedModels/configuredProviderIds).
  const available = reg.getAll() as unknown as ModelLike[];
  const pool = provider ? available.filter((m) => m.provider === provider) : available;
  const best = rankedModels(pool, comboProviderIds(), configuredProviderIds(reg))[0];
  if (!best) throw new Error("no-models");
  return { runtime, model: best };
}

function toUsage(u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined): InvokeAIUsage | undefined {
  if (!u) return undefined;
  return { input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0 };
}

// ---------- token accounting (core infrastructure, not business logic; centralized ledger) ----------
export interface AiUsageRow { at: number; caller: string; provider: string; model: string; in: number; out: number; cacheRead: number; cacheWrite: number; sessionId?: string }
// usages hangs off globalThis: next dev turbopack duplicates this module (each route holds its
// own copy), so a module-level array would keep separate ledgers — sharing via globalThis
// guarantees invokeAI accounting and ai-usage queries see the same data.
const usages: AiUsageRow[] = (globalThis as unknown as { __aiInvokeUsage?: AiUsageRow[] }).__aiInvokeUsage ??= [];
function recordUsage(r: Omit<AiUsageRow, "at">) {
  usages.push({ at: Date.now(), ...r });
  if (usages.length > 2000) usages.splice(0, usages.length - 2000);
}
export interface AiUsageSummary {
  totals: { in: number; out: number; cacheRead: number; cacheWrite: number; calls: number };
  byCaller: Record<string, number>;
  recent: AiUsageRow[];
}
/**
 * Query AI usage. When sessionId is given, only that session's calls are counted (byCaller
 * filtered accordingly), plus a global section (all sessions over the process lifetime) so
 * the panel can distinguish the two scopes; behavior is unchanged without sessionId.
 */
export function aiUsage(totalOnly = false, sessionId?: string): AiUsageSummary & { global?: AiUsageSummary["totals"] } {
  const scoped = sessionId ? usages.filter((u) => u.sessionId === sessionId) : usages;
  const agg = (rows: AiUsageRow[]) => {
    const byCaller: Record<string, number> = {};
    const totals = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
    for (const u of rows) {
      totals.in += u.in; totals.out += u.out; totals.cacheRead += u.cacheRead; totals.cacheWrite += u.cacheWrite; totals.calls++;
      byCaller[u.caller || "?"] = (byCaller[u.caller || "?"] || 0) + u.in;
    }
    return { totals, byCaller };
  };
  if (!sessionId) {
    const { totals, byCaller } = agg(usages);
    return { totals, byCaller, recent: totalOnly ? [] : usages.slice(-20) };
  }
  const { totals, byCaller } = agg(scoped);
  return { totals, byCaller, recent: totalOnly ? [] : scoped.slice(-20), global: agg(usages).totals };
}

export async function invokeAI(input: InvokeAIInput): Promise<InvokeAIResult> {
  const { runtime, model } = await resolveModel(input.provider, input.modelId);
  const registry = new ModelRegistry(runtime);
  const opts: Record<string, unknown> = {};
  if (input.maxTokens) opts.maxTokens = input.maxTokens;
  if (input.temperature != null) opts.temperature = input.temperature;
  if (input.reasoning) opts.reasoning = input.reasoning;
  // One-shot calls get a fresh per-request session id: OpenCode-class providers
  // require a per-conversation routing header derived from it (pi-ai's
  // withOpenCodeSessionHeader) and reject requests without one (400
  // MissingSessionID). Same fresh-id semantics as session-title's one-shot path.
  opts.sessionId = randomUUID();
  const assistant = await registry.complete(model as never, {
    systemPrompt: input.system,
    // String content stays byte-identical; part lists are passed through for vision models.
    messages: input.messages.map((m) => ({ role: m.role, content: m.content as never, timestamp: 0 })) as never,
  }, opts as never);
  if (assistant.stopReason === "error") {
    // Fail-loud diagnostics without changing the API contract: provider errors
    // (auth, missing headers, quota) would otherwise surface as silent empty
    // text. Callers still receive the empty result as before.
    console.error(`[invokeAI] ${model.provider}/${model.id} request failed:`, assistant.errorMessage || assistant.stopReason);
  }
  const text = (assistant.content ?? [])
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text).join("");
  const usage = toUsage(assistant.usage);
  // Core centralized accounting (infrastructure; samples shared by everyone); sessionId is
  // passed best-effort so the session panel can filter per session
  if (usage) recordUsage({ caller: input.caller || "?", provider: model.provider, model: model.id, in: usage.input, out: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, sessionId: input.sessionId });
  return { text, provider: model.provider, model: model.id, usage };
}