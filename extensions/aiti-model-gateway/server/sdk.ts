/**
 * pi SDK access for the gateway.
 *
 * Two ways to reach the host SDK:
 *   1. jiti virtualModules — the host injects `@earendil-works/pi-coding-agent`
 *      into every extension's loader, so a bare import resolves to the host's
 *      own instance (no duplicate SDK state).
 *   2. node_modules walk-up from the process cwd — the same fallback
 *      aiti-model-wizard uses; covers hosts whose loader did not inject it.
 *
 * The ModelRuntime reads `~/.pi/agent/models.json` (or PI_MODELS_JSON), no
 * network refresh, no persistence — identical semantics to the host's
 * lib/ai-invoke.ts, so the gateway sees exactly the models the user configured.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { GatewayError } from "./errors.ts";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const MODELS_PATH = process.env.PI_MODELS_JSON || join(AGENT_DIR, "models.json");

interface SdkModule {
  ModelRuntime: any;
  ModelRegistry: any;
}

let sdkPromise: Promise<SdkModule> | null = null;

function findPiPackageDir(): string | null {
  let dir = process.cwd();
  for (let depth = 0; depth < 10; depth++) {
    const candidate = join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function loadSdk(): Promise<SdkModule> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async (): Promise<SdkModule> => {
    // 1) bare specifier: hits the host's jiti virtualModules injection when present.
    try {
      const mod = (await import("@earendil-works/pi-coding-agent")) as unknown as SdkModule;
      if (mod?.ModelRuntime && mod?.ModelRegistry) return mod;
    } catch {
      /* fall through to the package-dir fallback */
    }
    // 2) explicit package dir (host loader missing / non-jiti context).
    const pkgDir = findPiPackageDir();
    if (!pkgDir) {
      throw new GatewayError(503, "pi-coding-agent SDK is not resolvable from this extension (host too old or loader without virtualModules)", {
        type: "server_error",
        code: "sdk_unavailable",
      });
    }
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      exports?: Record<string, string | { import?: string; default?: string }>;
      main?: string;
    };
    const entry = pkg.exports?.["."];
    const rel = typeof entry === "string"
      ? entry
      : entry?.import || entry?.default || pkg.main || "dist/index.js";
    const mod = (await import(pathToFileURL(join(pkgDir, rel)).href)) as unknown as SdkModule;
    if (!mod?.ModelRuntime || !mod?.ModelRegistry) {
      throw new GatewayError(503, "pi-coding-agent SDK loaded but ModelRuntime/ModelRegistry exports are missing", {
        type: "server_error",
        code: "sdk_incompatible",
      });
    }
    return mod;
  })();
  // Allow a later request to retry after a transient failure (e.g. deploy mid-flight).
  sdkPromise.catch(() => { sdkPromise = null; });
  return sdkPromise;
}

let runtimePromise: Promise<any> | null = null;

async function getRuntime(): Promise<any> {
  const sdk = await loadSdk();
  runtimePromise ??= sdk.ModelRuntime.create({
    modelsPath: MODELS_PATH,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  runtimePromise.catch(() => { runtimePromise = null; });
  return runtimePromise;
}

let registryPromise: Promise<any> | null = null;

export async function getRegistry(): Promise<any> {
  if (registryPromise) return registryPromise;
  const sdk = await loadSdk();
  registryPromise = getRuntime().then(async (runtime) => {
    const registry = new sdk.ModelRegistry(runtime);
    // Load local credentials (auth.json + env) so getAvailable() is meaningful.
    // Network model discovery stays off: the catalog is whatever is on disk.
    await registry.refresh({ allowNetwork: false }).catch(() => null);
    return registry;
  });
  registryPromise.catch(() => { registryPromise = null; });
  return registryPromise;
}

function isChatModel(model: any): boolean {
  return model?.type === undefined || model?.type === "chat";
}

/**
 * Chat models, in `provider` / `id` order.
 *
 * `availableOnly` (default) lists models whose provider has usable credentials —
 * pi's built-in catalog contains ~1700 entries, most without auth, and an external
 * agent should not see noise it can never call. If auth could not be loaded at all
 * the filter would hide everything, so it falls back to the full list.
 */
export async function listChatModels(availableOnly = true): Promise<any[]> {
  const registry = await getRegistry();
  const source = availableOnly ? (registry.getAvailable() as any[]) : (registry.getAll() as any[]);
  const models = source.filter(isChatModel).sort(
    (a, b) => String(a.provider).localeCompare(String(b.provider)) || String(a.id).localeCompare(String(b.id)),
  );
  if (!models.length && availableOnly) return listChatModels(false);
  return models;
}

export interface ResolvedModel {
  model: any;
  ref: string;
  aliased: boolean;
}

function cheapest(models: any[]): any | undefined {
  return [...models].sort((a, b) => {
    const ra = a.reasoning ? 1 : 0;
    const rb = b.reasoning ? 1 : 0;
    if (ra !== rb) return ra - rb;
    return ((a.cost?.input ?? 0) - (b.cost?.input ?? 0)) || String(a.id).localeCompare(String(b.id));
  })[0];
}

/**
 * Resolve a requested model name to a configured chat model.
 *
 * Accepted forms:
 *   - `provider/modelId` (modelId may contain slashes, e.g. openrouter/z-ai/glm-5.2:free)
 *   - a bare modelId that is globally unique
 *   - an alias from gateway.json (`{"gpt-4o": "opencode-go/glm-5.3-flash"}`)
 *   - empty / "auto" → the cheapest non-reasoning model
 */
export async function resolveModel(
  requested: string,
  aliases: Record<string, string>,
  fallbackModel?: string,
): Promise<ResolvedModel> {
  // Resolution uses the full catalog: an explicitly requested model may still work
  // even when the host's credential probe does not see it (project-specific env).
  const all = (await listChatModels(false)) as any[];
  // Credentialed providers first: the built-in catalog carries same-named models under
  // providers that are NOT configured (e.g. "opencode" vs "opencode-go" — an upstream
  // 502 "Provider is not configured" is the only signal otherwise).
  let availableKeys = new Set<string>();
  try {
    const registry = await getRegistry();
    availableKeys = new Set(((registry.getAvailable?.() ?? []) as any[]).map((m) => `${m.provider}/${m.id}`));
  } catch { /* availability probe unavailable → keep catalog order */ }
  const rank = (list: any[]) => [...list].sort((a, b) => {
    const ra = availableKeys.has(`${a.provider}/${a.id}`) ? 0 : 1;
    const rb = availableKeys.has(`${b.provider}/${b.id}`) ? 0 : 1;
    return ra - rb || String(a.provider).localeCompare(String(b.provider));
  });
  if (!all.length) {
    throw new GatewayError(503, `no chat models are configured (${MODELS_PATH})`, { type: "server_error", code: "no_models" });
  }
  const raw = String(requested || "").trim();
  const wanted = aliases[raw] || raw;
  const aliased = Boolean(aliases[raw]);

  if (!wanted || wanted === "auto") {
    const model = cheapest(all);
    return { model, ref: `${model.provider}/${model.id}`, aliased: false };
  }

  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const provider = wanted.slice(0, slash);
    const id = wanted.slice(slash + 1);
    const exact = all.find((m) => m.provider === provider && m.id === id);
    if (exact) {
      // CLIs send their own provider names ("qwen-token-plan/…", mangled "opencode/…"):
      // the catalog may contain that provider WITHOUT credentials, which would surface as
      // an opaque upstream "Provider is not configured". Prefer a same-id model that has
      // credentials, then the configured fallback, and only then the unconfigured match.
      if (!availableKeys.has(`${exact.provider}/${exact.id}`)) {
        const better = rank(all.filter((m) => m.id === id && availableKeys.has(`${m.provider}/${m.id}`)));
        if (better.length) return { model: better[0], ref: `${better[0].provider}/${better[0].id}`, aliased };
        if (fallbackModel) return { model: resolveFallback(all, fallbackModel), ref: wanted, aliased: false };
      }
      return { model: exact, ref: wanted, aliased };
    }
    // CLIs rewrite model strings (claude-code-acp turns "opencode-go/glm-5.3-flash" into
    // provider "opencode", id "go/glm-5.3-flash" — or just "glm-5.3-flash"). Before giving
    // up, try the whole string as a bare id, then the tail after the first segment.
    const byWhole = rank(all.filter((m) => m.id === wanted));
    if (byWhole.length >= 1) {
      const pick = byWhole[0];
      if (availableKeys.size && !availableKeys.has(`${pick.provider}/${pick.id}`) && fallbackModel) {
        // Only unconfigured providers carry this id → the configured fallback is the answer.
        return { model: resolveFallback(all, fallbackModel), ref: wanted, aliased: false };
      }
      return { model: pick, ref: `${pick.provider}/${pick.id}`, aliased };
    }
    const tail = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
    const byTail = rank(all.filter((m) => m.id === tail || m.id.endsWith(`/${tail}`)));
    if (byTail.length >= 1) {
      const pick = byTail[0];
      return { model: pick, ref: `${pick.provider}/${pick.id}`, aliased };
    }
    if (fallbackModel) return { model: resolveFallback(all, fallbackModel), ref: wanted, aliased: false };
    throw modelNotFound(wanted, all);
  }

  const byId = all.filter((m) => m.id === wanted);
  if (byId.length === 1) return { model: byId[0], ref: `${byId[0].provider}/${byId[0].id}`, aliased };
  if (byId.length > 1) {
    // External CLIs normalize model strings (claude-code-acp splits "provider/model" and
    // sends only the model id), so a bare id is the normal case rather than a mistake.
    // Deterministic pick (provider-sorted first) keeps those clients working; an explicit
    // "provider/model" ref still resolves exactly.
    const sorted = rank(byId);
    return { model: sorted[0], ref: `${sorted[0].provider}/${sorted[0].id}`, aliased };
  }
  if (fallbackModel) return { model: resolveFallback(all, fallbackModel), ref: wanted, aliased: false };
  throw modelNotFound(wanted, all);
}

/** Resolve the configured fallbackModel (also accepts "auto" = cheapest non-reasoning). */
function resolveFallback(all: any[], fallbackModel: string): any {
  const wanted = String(fallbackModel || "").trim();
  if (!wanted || wanted === "auto") return cheapest(all);
  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const provider = wanted.slice(0, slash);
    const id = wanted.slice(slash + 1);
    const exact = all.find((m) => m.provider === provider && m.id === id);
    if (exact) return exact;
  }
  const byId = all.filter((m) => m.id === wanted);
  if (byId.length === 1) return byId[0];
  throw new GatewayError(500, `gateway.json fallbackModel "${wanted}" is not a configured model`, {
    type: "server_error", code: "fallback_model_invalid",
  });
}

function modelNotFound(wanted: string, all: any[]): GatewayError {
  const sample = all.slice(0, 6).map((m) => `${m.provider}/${m.id}`).join(", ");
  return new GatewayError(
    404,
    `model "${wanted}" is not configured. Use one of the ids from GET /v1/models (e.g. ${sample}) or add an alias in gateway.json`,
    { code: "model_not_found", param: "model" },
  );
}
