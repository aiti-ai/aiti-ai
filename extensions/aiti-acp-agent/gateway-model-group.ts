/**
 * gateway-model-group — Model Gateway (aiti-model-gateway) wiring helper (authoritative source).
 *
 * Agent extensions (ACP / claude-code / omp / …) use it for three things:
 *   1. `gatewayModelEntries(models)` — pi model group → model-picker entries
 *      (id prefix `gateway:`; selecting one routes that session through the gateway);
 *   2. `gatewayEnvFor(family)` — the gateway env for a CLI family (OpenAI / anthropic
 *      groups; keys a CLI does not understand are inert, so "both" is safe);
 *   3. `ensureGatewayToken(cacheDir)` — issue/cache an `agent-<ext>` token through the
 *      gateway's admin face (same host, no auth by design). The plaintext only ever
 *      lands in cacheDir; failures are fail-soft (null → caller keeps native behavior).
 *
 * Delivery: this file is the source of truth and is COPIED into each extension
 * (same precedent as external-governance.ts) — the published @aiti-ai/ext-shared
 * package is a released snapshot, so a new subpath would otherwise need a release.
 *
 * Design constraints (docs/aiti-model-gateway-newsession-integration-plan.md):
 *   - every failure is fail-soft: no gateway → empty entries, null env, native behavior;
 *   - entry ids use `gateway:<provider>/<model>`; the host forwards them verbatim to
 *     createSession options.model.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Entry id prefix (host picker → createSession options.model.id). */
export const GATEWAY_MODEL_PREFIX = "gateway:";

export interface GatewayModelEntry {
  id: string;
  provider: "gateway";
  label: string;
  hint?: string;
  badge?: { en: string; zh: string };
}

export function isGatewayModel(id: string | undefined | null): boolean {
  return typeof id === "string" && id.startsWith(GATEWAY_MODEL_PREFIX);
}

/** `gateway:provider/model` → `provider/model`; non-gateway ids pass through. */
export function gatewayModelRef(id: string): string {
  return isGatewayModel(id) ? id.slice(GATEWAY_MODEL_PREFIX.length) : id;
}

/**
 * pi model group entries (model picker).
 *
 * `models` accepts the host models.json providers shape ({ providers: { p: { models } } })
 * or a flat [{provider,id}] list; chat-only (image/classifier entries are skipped).
 */
export function gatewayModelEntries(models: unknown): GatewayModelEntry[] {
  const flat: Array<{ provider: string; id: string; name?: string }> = [];
  const push = (provider: string, model: any) => {
    const id = String(model?.id ?? "");
    if (!id || provider === "gateway") return;
    if (model?.type && model.type !== "chat") return;
    flat.push({ provider, id, ...(model?.name ? { name: String(model.name) } : {}) });
  };
  const src = models as any;
  if (Array.isArray(src)) {
    for (const m of src) {
      if (m?.provider && m?.id) push(String(m.provider), m);
    }
  } else if (src && typeof src === "object") {
    const providers = src.providers && typeof src.providers === "object" ? src.providers : src;
    for (const [provider, cfg] of Object.entries(providers as Record<string, any>)) {
      const list = Array.isArray(cfg?.models) ? cfg.models : [];
      for (const model of list) push(provider, model);
    }
  }
  const seen = new Set<string>();
  const out: GatewayModelEntry[] = [];
  for (const m of flat) {
    const ref = `${m.provider}/${m.id}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push({
      id: GATEWAY_MODEL_PREFIX + ref,
      provider: "gateway",
      label: `pi: ${m.name || m.id}`,
      hint: ref,
      badge: { en: "pi", zh: "pi" },
    });
  }
  return out;
}

/** Env families: which auth/base-url key group a CLI understands. */
export type GatewayEnvFamily = "anthropic" | "openai" | "both";

export interface GatewayEnvOptions {
  /** Gateway extension base URL WITHOUT a version suffix (e.g. http(s)://host/dev/api/extensions/aiti-model-gateway). */
  baseUrl: string;
  token: string;
  /** The pi model ref for this session (provider/modelId). */
  modelRef?: string;
  /** Advanced metadata for modelRef (window / output cap / reasoning / modalities). */
  meta?: GatewayModelMeta | null;
  family?: GatewayEnvFamily;
}

/**
 * Gateway env (CLIs carry the model per request, so modelRef only affects "initial model" envs).
 *
 * anthropic group: claude family (`ANTHROPIC_*`). The base MUST NOT include `/v1` —
 * the anthropic SDK appends `/v1/messages` itself (verified: including it produced
 * `/v1/v1/messages` 404s).
 * openai group: codex / opencode / other OpenAI-compatible CLIs (base also without
 * `/v1`; each CLI appends its own path — the gateway accepts both forms).
 */
export function gatewayEnvFor(opts: GatewayEnvOptions): Record<string, string> {
  const family = opts.family ?? "both";
  const base = opts.baseUrl.replace(/\/+$/, "");
  const env: Record<string, string> = {};
  if (family === "anthropic" || family === "both") {
    env.ANTHROPIC_BASE_URL = base;
    env.ANTHROPIC_AUTH_TOKEN = opts.token;
    // Declared limits are the ONE correct path: without them Claude Code assumes an
    // unknown model is 200k/8k (a silent downgrade). Its gateway model discovery only
    // yields ids/display names (no window), so we do not rely on it.
    if (opts.meta?.contextWindow) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(opts.meta.contextWindow);
    if (opts.meta?.maxTokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(opts.meta.maxTokens);
    if (opts.modelRef) {
      // Claude Code routes by tier internally; point every tier at the chosen pi model.
      env.ANTHROPIC_MODEL = opts.modelRef;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = opts.modelRef;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = opts.modelRef;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = opts.modelRef;
    }
  }
  if (family === "openai" || family === "both") {
    env.OPENAI_BASE_URL = base + "/v1";
    env.OPENAI_API_KEY = opts.token;
  }
  return env;
}

export interface GatewayTokenOptions {
  /** Gateway base URL WITHOUT /v1 (admin routes live beside it). */
  baseUrl: string;
  cacheDir: string;
  /** Token name; defaults to the caller's ext id. */
  name?: string;
  /** Usage subject: "agent" for token-journalling CLIs (no double count), "external" otherwise. */
  subject?: "agent" | "external";
  timeoutMs?: number;
}

/**
 * Read-or-create the gateway token for this extension (same-host admin face is
 * unauthenticated by design — it trusts the host-layer login).
 * Returns null on any failure (fail-soft: caller falls back to native credentials).
 */
export async function ensureGatewayToken(opts: GatewayTokenOptions): Promise<string | null> {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const file = join(opts.cacheDir, "gateway-token.json");
  try {
    if (existsSync(file)) {
      const cached = JSON.parse(readFileSync(file, "utf8")) as { token?: string; at?: number; base?: string };
      // Cached token stays valid across restarts; refresh every 24h in case it was revoked.
      if (cached?.token && cached.base === base && Date.now() - Number(cached.at ?? 0) < 24 * 3600 * 1000) {
        return cached.token;
      }
    }
  } catch { /* corrupt cache → recreate */ }

  try {
    const res = await fetch(`${base}/admin/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: opts.name ?? "agent", subject: opts.subject ?? "agent" }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { token?: string };
    if (!data?.token) return null;
    try {
      mkdirSync(opts.cacheDir, { recursive: true });
      writeFileSync(file, JSON.stringify({ token: data.token, at: Date.now(), base }, null, 2), "utf8");
    } catch { /* cache write failure is non-fatal */ }
    return data.token;
  } catch {
    return null; // gateway not reachable → native behavior
  }
}

/**
 * Claude-family isolation: `~/.claude/settings.json` carries its own `env` block which
 * WINS over process env (verified: a Zhipu-pointed settings.json overrode an injected
 * ANTHROPIC_BASE_URL, so the request still went to Zhipu). Writing an isolated
 * CLAUDE_CONFIG_DIR whose settings.json contains exactly our env makes the gateway
 * authoritative without touching the user's config.
 *
 * Returns the config dir to pass as CLAUDE_CONFIG_DIR (or null when unwritable).
 */
export function prepareClaudeGatewayConfigDir(cacheDir: string, env: Record<string, string>): string | null {
  try {
    const dir = join(cacheDir, "claude-gateway-config");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ env, includeCoAuthoredBy: false }, null, 2) + "\n",
      "utf8",
    );
    return dir;
  } catch {
    return null;
  }
}

/** Advanced model metadata pi knows and external CLIs need (window, output cap, reasoning). */
export interface GatewayModelMeta {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: string[];
  cost?: unknown;
}

/** Look up a model ref ("provider/modelId") in the pi catalog (models.json shape or flat list). */
export function gatewayModelMeta(models: unknown, ref: string): GatewayModelMeta | null {
  const wanted = String(ref || "").trim();
  if (!wanted) return null;
  const src = models as any;
  const match = (provider: string, model: any): GatewayModelMeta | null => {
    if (!model || `${provider}/${model.id}` !== wanted) return null;
    return {
      ...(Number.isFinite(model.contextWindow) ? { contextWindow: Number(model.contextWindow) } : {}),
      ...(Number.isFinite(model.maxTokens) ? { maxTokens: Number(model.maxTokens) } : {}),
      ...(model.reasoning === true ? { reasoning: true } : {}),
      ...(Array.isArray(model.input) ? { input: model.input.map(String) } : {}),
      ...(model.cost && typeof model.cost === "object" ? { cost: model.cost } : {}),
    };
  };
  if (Array.isArray(src)) {
    for (const m of src) {
      const hit = m?.provider && m?.id ? match(String(m.provider), m) : null;
      if (hit) return hit;
    }
    return null;
  }
  if (src?.providers && typeof src.providers === "object") {
    for (const [provider, cfg] of Object.entries(src.providers as Record<string, any>)) {
      for (const model of ((cfg as any)?.models ?? [])) {
        const hit = match(provider, model);
        if (hit) return hit;
      }
    }
  }
  return null;
}
