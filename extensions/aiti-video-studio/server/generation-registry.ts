/**
 * generation-registry — the generation model list for aiti-video-studio.
 *
 * pi's models.json only models chat models (its schema has no `type`/`output`;
 * `input: ["text","image"]` means *input* modality, not what the model emits),
 * and there is no pi-level video generation abstraction. Until pi supports
 * generation models upstream, Video Studio maintains its own registry:
 *
 *   <configDir>/generation-providers.json
 *
 * A scene then names one entry — `generation.model: "zhipu/cogview-3-flash"` —
 * and the registry supplies baseUrl / credential source / adapter. Keys are
 * aliases (`apiKeyVault`) resolved at call time, never literals.
 *
 * Config (not state) directory on purpose: this is author configuration that
 * the config-backup extension should carry, exactly like workspaces.json.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Adapters Video Studio implements (Cloudflare/ModelScope stay scene-level in v1). */
export const GENERATION_ADAPTERS = ["mock", "openai", "zhipu", "pollinations", "cloudflare"] as const;
export type GenerationAdapter = (typeof GENERATION_ADAPTERS)[number];

export type GenerationKind = "image" | "video";

export interface RegistryModel {
  id: string;
  kind: GenerationKind;
  /** Which implementation talks to the provider; defaults to the provider id. */
  adapter?: GenerationAdapter;
  /** Display name (panel). */
  name?: string;
  /** Per-model size hint (`1024x1024`, `16:9`, …). */
  size?: string;
}

export interface RegistryProvider {
  baseUrl?: string;
  /** Preferred: a secret-vault alias (`alias` or `vault:alias`). */
  apiKeyVault?: string;
  /** Fallback: env var name. */
  apiKeyEnv?: string;
  accountId?: string;
  timeoutMs?: number;
  models?: RegistryModel[];
}

export interface GenerationRegistry {
  version: 1;
  providers: Record<string, RegistryProvider>;
}

export const REGISTRY_FILE = "generation-providers.json";

/** Shape the generation pipeline consumes, whatever the source. */
export interface ResolvedGeneration {
  /** "registry" when resolved from generation.model, "scene" for legacy generation.* fields. */
  source: "registry" | "scene";
  /** Registry provider id, or the adapter name for legacy scene config. */
  provider: string;
  modelId: string;
  kind: GenerationKind;
  adapter: GenerationAdapter;
  baseUrl?: string;
  apiKeyVault?: string;
  apiKeyEnv?: string;
  accountId?: string;
  timeoutMs?: number;
  size?: string;
  /** Provider chain from the registry entry (or scene.generation.fallback). */
  fallback?: string[];
}

export function registryPath(configDir: string): string {
  return join(configDir, REGISTRY_FILE);
}

const emptyRegistry = (): GenerationRegistry => ({ version: 1, providers: {} });

interface CacheEntry {
  mtimeMs: number;
  size: number;
  data: GenerationRegistry;
}
const cache = new Map<string, CacheEntry>();

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeKind(v: unknown): GenerationKind | null {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "image" || s === "video" ? s : null;
}

function normalizeProvider(id: string, raw: unknown): RegistryProvider | null {
  if (!isRecord(raw)) return null;
  const models: RegistryModel[] = [];
  if (Array.isArray(raw.models)) {
    for (const m of raw.models) {
      if (!isRecord(m)) continue;
      const modelId = String(m.id ?? "").trim();
      const kind = normalizeKind(m.kind);
      if (!modelId || !kind) continue;
      const adapter = String(m.adapter ?? "").trim() as GenerationAdapter;
      // An explicit unknown adapter is a config error: drop the model rather
      // than silently defaulting it to the provider id.
      if (adapter && !GENERATION_ADAPTERS.includes(adapter)) continue;
      models.push({
        id: modelId,
        kind,
        ...(GENERATION_ADAPTERS.includes(adapter) ? { adapter } : {}),
        ...(typeof m.name === "string" && m.name.trim() ? { name: m.name.trim() } : {}),
        ...(typeof m.size === "string" && m.size.trim() ? { size: m.size.trim() } : {}),
      });
    }
  }
  const timeout = Number(raw.timeoutMs);
  const provider: RegistryProvider = {
    ...(typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
    // `vault:alias` and `alias` mean the same thing; store the bare alias so the
    // panel, the CLI and resolveVaultSecret all read one spelling.
    ...(typeof raw.apiKeyVault === "string" && raw.apiKeyVault.trim()
      ? { apiKeyVault: raw.apiKeyVault.trim().replace(/^vault:/i, "") }
      : {}),
    ...(typeof raw.apiKeyEnv === "string" && raw.apiKeyEnv.trim() ? { apiKeyEnv: raw.apiKeyEnv.trim() } : {}),
    ...(typeof raw.accountId === "string" && raw.accountId.trim() ? { accountId: raw.accountId.trim() } : {}),
    ...(Number.isFinite(timeout) && timeout >= 1000 ? { timeoutMs: Math.min(600000, Math.round(timeout)) } : {}),
    models,
  };
  void id;
  return provider;
}

/** Read the registry (mtime-cached; a missing file reads as empty). */
export function readRegistry(configDir: string): GenerationRegistry {
  if (!configDir) return emptyRegistry();
  const file = registryPath(configDir);
  let st: { mtimeMs: number; size: number };
  try {
    const s = statSync(file);
    st = { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    cache.delete(file);
    return emptyRegistry();
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
  let data = emptyRegistry();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (isRecord(raw) && isRecord(raw.providers)) {
      const providers: Record<string, RegistryProvider> = {};
      for (const [id, value] of Object.entries(raw.providers)) {
        const p = normalizeProvider(id, value);
        if (p) providers[id] = p;
      }
      data = { version: 1, providers };
    }
  } catch {
    // A malformed registry behaves as empty: explicit generation.model lookups
    // then fail loudly instead of silently generating with wrong settings.
  }
  cache.set(file, { ...st, data });
  return data;
}

/** Write the registry atomically (tmp + rename), creating configDir if needed. */
export function writeRegistry(configDir: string, data: GenerationRegistry): void {
  const file = registryPath(configDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
  cache.delete(file);
}

/** One model entry (`provider/model`), adapter defaulted to the provider id. */
export function findRegistryModel(configDir: string, ref: string, kind?: GenerationKind): ResolvedGeneration | null {
  const raw = String(ref || "").trim();
  const slash = raw.indexOf("/");
  if (slash <= 0) return null;
  const providerId = raw.slice(0, slash);
  const modelId = raw.slice(slash + 1);
  const entry = readRegistry(configDir).providers[providerId];
  if (!entry) return null;
  const model = (entry.models || []).find((m) => m.id === modelId);
  if (!model) return null;
  if (kind && model.kind !== kind) return null;
  const adapter = (model.adapter || providerId) as GenerationAdapter;
  if (!GENERATION_ADAPTERS.includes(adapter)) return null;
  return {
    source: "registry",
    provider: providerId,
    modelId,
    kind: model.kind,
    adapter,
    ...(model.size ? { size: model.size } : {}),
    ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
    ...(entry.apiKeyVault ? { apiKeyVault: entry.apiKeyVault } : {}),
    ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
    ...(entry.accountId ? { accountId: entry.accountId } : {}),
    ...(entry.timeoutMs ? { timeoutMs: entry.timeoutMs } : {}),
  };
}

export interface RegistryModelRow extends ResolvedGeneration {
  name?: string;
  ref: string;
}

/** Every model in the registry, optionally filtered by kind (panel / `/ai/models`). */
export function listRegistryModels(configDir: string, kind?: GenerationKind): RegistryModelRow[] {
  const out: RegistryModelRow[] = [];
  const reg = readRegistry(configDir);
  for (const [providerId, entry] of Object.entries(reg.providers)) {
    for (const m of entry.models || []) {
      if (kind && m.kind !== kind) continue;
      const adapter = (m.adapter || providerId) as GenerationAdapter;
      if (!GENERATION_ADAPTERS.includes(adapter)) continue;
      out.push({
        source: "registry",
        ref: `${providerId}/${m.id}`,
        provider: providerId,
        modelId: m.id,
        kind: m.kind,
        adapter,
        ...(m.name ? { name: m.name } : {}),
        ...(m.size ? { size: m.size } : {}),
        ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
        ...(entry.apiKeyVault ? { apiKeyVault: entry.apiKeyVault } : {}),
        ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
        ...(entry.accountId ? { accountId: entry.accountId } : {}),
        ...(entry.timeoutMs ? { timeoutMs: entry.timeoutMs } : {}),
      });
    }
  }
  return out;
}

/** Everything a config edit needs: the registry plus the file that backs it. */
export function registryStatus(configDir: string): {
  path: string;
  exists: boolean;
  providers: number;
  models: number;
  /** Models present in the file but not usable (no resolvable adapter / kind). */
  skipped: Array<{ ref: string; reason: string }>;
} {
  const file = registryPath(configDir);
  const reg = readRegistry(configDir);
  let models = 0;
  for (const p of Object.values(reg.providers)) models += p.models?.length || 0;
  const usable = new Set(listRegistryModels(configDir).map((m) => m.ref));
  const skipped: Array<{ ref: string; reason: string }> = [];
  for (const [providerId, entry] of Object.entries(reg.providers)) {
    for (const m of entry.models || []) {
      const ref = `${providerId}/${m.id}`;
      if (usable.has(ref)) continue;
      const adapter = m.adapter || providerId;
      skipped.push({ ref, reason: `unknown adapter "${adapter}" (add "adapter" to the model or rename the provider to a known adapter)` });
    }
  }
  return { path: file, exists: existsSync(file), providers: Object.keys(reg.providers).length, models, skipped };
}

/**
 * Credential readiness for every registry provider — booleans only.
 *
 * Never reads or returns a value: a vault alias is looked up in the alias list,
 * an env var is checked for presence. `misconfigured` covers the states that
 * make a provider unusable regardless of credentials.
 */
export interface RegistryCredentialRow {
  provider: string;
  baseUrl?: string;
  /** vault alias configured on the provider (no value). */
  vaultAlias?: string;
  /** True when that alias exists in the secret vault. */
  vaultPresent?: boolean;
  /** env var name configured on the provider. */
  envName?: string;
  /** True when that env var is set in this process. */
  envPresent?: boolean;
  /** Which source would be used at call time. */
  source: "vault" | "env" | "none";
  ready: boolean;
  notes: string[];
}

/** Adapters that need no credential (local mock, anonymous endpoint). */
const KEYLESS_ADAPTERS = new Set(["mock", "pollinations"]);

export function registryCredentialRows(
  configDir: string,
  probe: { vaultAliases?: string[]; env?: Record<string, string | undefined> } = {},
): RegistryCredentialRow[] {
  const env = probe.env ?? process.env;
  const vault = probe.vaultAliases ? new Set(probe.vaultAliases) : null;
  const rows: RegistryCredentialRow[] = [];
  for (const [provider, entry] of Object.entries(readRegistry(configDir).providers)) {
    const notes: string[] = [];
    const alias = String(entry.apiKeyVault || "").replace(/^vault:/i, "");
    const envName = entry.apiKeyEnv || "";
    const vaultPresent = alias && vault ? vault.has(alias) : alias ? undefined : undefined;
    const envPresent = envName ? Boolean(env[envName]) : undefined;
    let source: RegistryCredentialRow["source"] = "none";
    if (alias) source = "vault";
    else if (envName) source = "env";
    let ready = false;
    if (source === "vault") {
      // Undefined = the vault could not be listed; do not claim readiness.
      ready = vaultPresent === true;
      if (vaultPresent === false) notes.push(`vault alias "${alias}" is not in the vault (run /vault add ${alias})`);
      if (vaultPresent === undefined) notes.push("vault alias not verifiable (vault unavailable)");
    } else if (source === "env") {
      ready = envPresent === true;
      if (!ready) notes.push(`environment variable ${envName} is not set in this process`);
    } else {
      // No credential configured: fine when every model runs on a keyless adapter.
      const adapters = (entry.models || []).map((m) => m.adapter || provider);
      const needsKey = adapters.some((a) => !KEYLESS_ADAPTERS.has(a));
      if (!needsKey) {
        ready = true;
        notes.push("no credential needed (anonymous/local)");
      } else {
        notes.push("no credential source (set apiKeyVault or apiKeyEnv)");
      }
    }
    const allKeyless = (entry.models || []).every((m) => KEYLESS_ADAPTERS.has(m.adapter || provider));
    if (!entry.baseUrl && !allKeyless) notes.push("no baseUrl");
    rows.push({
      provider,
      ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
      ...(alias ? { vaultAlias: alias, ...(vaultPresent === undefined ? {} : { vaultPresent }) } : {}),
      ...(envName ? { envName, ...(envPresent === undefined ? {} : { envPresent }) } : {}),
      source,
      ready,
      notes,
    });
  }
  return rows;
}

/**
 * Point one provider at a secret-vault alias, dropping its env fallback.
 * Refuses when the alias is not present, so the registry never carries a
 * dangling reference.
 */
export function setProviderVaultAlias(
  configDir: string,
  provider: string,
  alias: string,
  opts: { vaultAliases?: string[] } = {},
): { ok: boolean; error?: string; registry?: GenerationRegistry } {
  const name = String(alias || "").trim().replace(/^vault:/i, "");
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) return { ok: false, error: "alias must match [A-Za-z0-9_.-]{1,64}" };
  const reg = readRegistry(configDir);
  const entry = reg.providers[provider];
  if (!entry) return { ok: false, error: `unknown provider "${provider}"` };
  if (opts.vaultAliases && !opts.vaultAliases.includes(name)) {
    return { ok: false, error: `vault alias "${name}" is not in the vault — run /vault add ${name} first` };
  }
  const next: GenerationRegistry = {
    version: 1,
    providers: {
      ...reg.providers,
      [provider]: { ...entry, apiKeyVault: name, apiKeyEnv: undefined },
    },
  };
  // `undefined` survives JSON.stringify by being dropped; strip explicitly so the
  // entry has exactly one credential source.
  for (const p of Object.values(next.providers)) {
    if (p.apiKeyEnv === undefined) delete (p as { apiKeyEnv?: string }).apiKeyEnv;
  }
  writeRegistry(configDir, next);
  return { ok: true, registry: next };
}
