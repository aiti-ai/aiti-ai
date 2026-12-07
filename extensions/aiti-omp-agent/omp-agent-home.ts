/**
 * omp-agent-home — managed agent dir + model catalog for omp sessions.
 *
 * Why this exists
 * ---------------
 * omp (Oh My Pi, a pi fork) resolves its model universe from `<agentDir>/models.yml`
 * plus a built-in catalog. pi-web offers two model families to an omp session:
 *
 *   1. the models the user configured for omp (models.yml providers + the built-in
 *      catalog: ds / openrouter / …), and
 *   2. pi-web's own models, reverse-proxied by aiti-model-gateway.
 *
 * omp reads exactly ONE models.yml, so both families have to live in the same file.
 * Rewriting the user's own file is not acceptable and a bare redirected home would
 * drop the user's providers. This module maintains a managed agent dir instead: every
 * entry of the user's agent dir is linked through (sessions, config.yml, mcp.json,
 * models.db …), while models.yml is regenerated as a merge of the user's providers
 * plus one `aiti-gateway` provider pointing at the local gateway.
 *
 * Measured against omp 18.16 (2026-12-07), all three details matter:
 *   - `<agentDir>/models.json` is IGNORED (providers declared there never showed up);
 *     `models.yml` is the authoritative user-provider config.
 *   - a leading "pi: " in a model name is stripped by the CLI, so generated names use
 *     "pi · " instead; names must also stay unique (the fork indexes by name too).
 *   - a full `get_available_models` RPC response exceeds omp's v1 transport limit
 *     (1MB) once the catalog is large, hence the CLI probe below is the reliable read.
 */

import { execFile } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
// `yaml` ships a CJS entry whose named exports Node's ESM lexer does not see: import the
// namespace through the interop default (works under jiti and plain Node ESM alike).
import YAML from "yaml";
import type { PiForkSpec } from "./fork-rpc/spec.ts";
import { resolveForkCli } from "./fork-rpc/cli-resolve.ts";

/** Provider key reserved for pi models served by aiti-model-gateway. */
export const GATEWAY_PROVIDER_ID = "aiti-gateway";

/** Picker entry contract shared with the host (SessionProvider.listModels). */
export interface OmpPickerModel {
  id: string;
  provider: string;
  label?: string;
  hint?: string;
  badge?: { en: string; zh: string };
}

/** One chat model from `omp models --json`. */
export interface OmpCatalogModel {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: string[];
}

/** A provider block for `<agentDir>/models.yml` (omp shape). */
export interface OmpModelsYmlProvider extends Record<string, unknown> {
  api: string;
  baseUrl: string;
  apiKey: string;
  models: Array<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * The user's own omp agent dir. `PI_CODING_AGENT_DIR` wins when set (omp is a pi fork
 * and honours it); otherwise `~/.omp/agent` (or the profile-scoped variant).
 */
export function ompUserAgentDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.PI_CODING_AGENT_DIR?.trim();
  if (explicit) return explicit;
  const profile = (env.OMP_PROFILE || env.PI_PROFILE || "").trim();
  const root = join(env.HOME?.trim() || homedir(), ".omp");
  return profile ? join(root, "profiles", profile, "agent") : join(root, "agent");
}

/** Managed home for this pi-web instance (set at startup from the instance dir). */
let managedHome: string | null = null;

/**
 * Point the module at this instance's private data dir (dev and prod can share one
 * `ctx.cacheDir` — `.pi/web/data` is shared by design — and each has its own gateway
 * token/base path, so the managed home MUST be per instance).
 */
export function setManagedAgentHome(instanceDir: string | null | undefined): void {
  managedHome = instanceDir ? join(instanceDir, "agent-home") : null;
}

/** Managed home (null until the extension startup has run). */
export function managedAgentHome(): string | null {
  return managedHome;
}

// ---------------------------------------------------------------------------
// models.yml merge
// ---------------------------------------------------------------------------

/**
 * Merge `provider` into an existing models.yml text under `providers.<GATEWAY_PROVIDER_ID>`.
 * Everything else in the file is preserved (the caller writes the result into the managed
 * home, never into the user's file). Returns null when the existing text is not valid YAML
 * — the caller then keeps the user's home untouched instead of guessing.
 */
export function mergeGatewayProviderIntoModelsYml(existing: string | null, provider: OmpModelsYmlProvider): string | null {
  let doc: Record<string, unknown> = {};
  if (existing && existing.trim()) {
    try {
      const parsed = YAML.parse(existing) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      doc = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  const providers =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? (doc.providers as Record<string, unknown>)
      : {};
  providers[GATEWAY_PROVIDER_ID] = provider;
  doc.providers = providers;
  try {
    return YAML.stringify(doc, { lineWidth: 0 });
  } catch {
    return null;
  }
}

/**
 * Model fields omp's models.yml schema accepts and we need.
 *
 * Deliberately narrow: pi's `compat` block carries values omp rejects (measured:
 * `compat.thinkingFormat: "deepseek"` fails validation and DISABLES every custom provider
 * in the file, so a session silently falls back to the built-in catalog and loses the
 * user's own providers), and `cost`/`samplingParams` are irrelevant for a gateway model.
 */
export function gatewayModelFields(m: any): Record<string, unknown> {
  return {
    ...(Number.isFinite(m?.contextWindow) ? { contextWindow: Number(m.contextWindow) } : {}),
    ...(Number.isFinite(m?.maxTokens) ? { maxTokens: Number(m.maxTokens) } : {}),
    ...(m?.reasoning === true ? { reasoning: true } : {}),
    ...(Array.isArray(m?.input) ? { input: m.input.map(String) } : {}),
  };
}

/**
 * Build the `aiti-gateway` provider block for a managed home.
 *
 * ids keep the full pi ref (`provider/modelId`) so the gateway resolves exactly what pi
 * would have used; names must be unique (the fork also indexes by name) and use "pi · "
 * because a leading "pi: " is stripped by the CLI.
 */
export function gatewayModelsYmlProvider(opts: {
  baseUrl: string;
  token: string;
  models: Array<{ provider: string; id: string; raw: any }>;
}): OmpModelsYmlProvider {
  return {
    api: "openai-completions",
    baseUrl: `${opts.baseUrl.replace(/\/+$/, "")}/v1`,
    apiKey: opts.token,
    models: opts.models.map((m) => {
      const id = `${m.provider}/${m.id}`;
      return { id, ...gatewayModelFields(m.raw), name: `pi · ${id}` };
    }),
  };
}

/** Remove a path without following a symlink (a stale link must never be written through). */
function unlinkIfSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
  } catch {
    /* absent */
  }
}

function ensureLinked(target: string, link: string): void {
  if (existsSync(link)) return;
  const isDir = (() => {
    try {
      return statSync(target).isDirectory();
    } catch {
      return false;
    }
  })();
  try {
    symlinkSync(target, link, process.platform === "win32" && isDir ? "junction" : isDir ? "dir" : "file");
    return;
  } catch {
    /* Windows file symlinks need a privilege; hard links work on NTFS without one */
  }
  if (!isDir) {
    try {
      linkSync(target, link);
    } catch {
      /* give up silently: a missing settings file is better than a failed spawn */
    }
  }
}

function writeIfChanged(path: string, content: string, mode = 0o600): void {
  try {
    if (readFileSync(path, "utf8") === content) return;
  } catch {
    /* absent */
  }
  writeFileSync(path, content, { encoding: "utf8", mode });
  // The file carries the gateway token: enforce the mode explicitly (an existing file
  // keeps its old permissions on overwrite; umask differences must not loosen it).
  try {
    chmodSync(path, mode);
  } catch {
    /* non-POSIX filesystem */
  }
}

/**
 * Build/refresh the managed agent dir:
 *   - every entry of the user's dir is linked through (models.yml excepted);
 *   - `models.yml` = user providers + the gateway provider (when `gateway` is given),
 *     or a plain link to the user's file (when it is not).
 *
 * Returns false when the user's models.yml cannot be merged (invalid YAML): the caller
 * then keeps the native home so the user's config still wins.
 */
export function syncOmpAgentHome(opts: {
  home: string;
  userAgentDir: string;
  gateway: OmpModelsYmlProvider | null;
}): boolean {
  const { home, userAgentDir, gateway } = opts;
  mkdirSync(home, { recursive: true });
  try {
    chmodSync(home, 0o700); // models.yml carries the gateway token — owner-only
  } catch {
    /* non-POSIX filesystem */
  }

  let entries: string[] = [];
  try {
    entries = readdirSync(userAgentDir);
  } catch {
    entries = [];
  }
  for (const name of entries) {
    if (name === "models.yml") continue; // ours wins
    ensureLinked(join(userAgentDir, name), join(home, name));
  }

  const modelsPath = join(home, "models.yml");
  unlinkIfSymlink(modelsPath); // never write through a link into the user's file
  if (!gateway) {
    // A previously generated copy must not shadow the user's file after the gateway is gone.
    try {
      if (existsSync(modelsPath) && !lstatSync(modelsPath).isSymbolicLink()) unlinkSync(modelsPath);
    } catch {
      /* absent */
    }
    if (existsSync(join(userAgentDir, "models.yml"))) ensureLinked(join(userAgentDir, "models.yml"), modelsPath);
    return true;
  }
  let existing: string | null = null;
  try {
    existing = readFileSync(join(userAgentDir, "models.yml"), "utf8");
  } catch {
    existing = null;
  }
  const merged = mergeGatewayProviderIntoModelsYml(existing, gateway);
  if (merged === null) return false;
  writeIfChanged(modelsPath, merged);
  return true;
}

// ---------------------------------------------------------------------------
// Catalog (`omp models --json`)
// ---------------------------------------------------------------------------

interface CatalogCacheEntry {
  at: number;
  stamp: string;
  models: OmpCatalogModel[];
}

const catalogCache = new Map<string, CatalogCacheEntry>();
const catalogInflight = new Map<string, Promise<OmpCatalogModel[]>>();
const CATALOG_TTL_MS = 60_000;

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Parse `omp models --json` output (exported for tests). Tolerates extra fields. */
export function parseOmpModelsJson(text: string): OmpCatalogModel[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (doc as { models?: unknown })?.models;
  if (!Array.isArray(list)) return [];
  const out: OmpCatalogModel[] = [];
  for (const raw of list) {
    const m = raw as Record<string, unknown>;
    if (!m || typeof m !== "object") continue;
    if (typeof m.kind === "string" && m.kind !== "chat") continue;
    const provider = typeof m.provider === "string" ? m.provider : "";
    const id = typeof m.id === "string" ? m.id : "";
    if (!provider || !id) continue;
    out.push({
      provider,
      id,
      ...(typeof m.name === "string" && m.name ? { name: m.name } : {}),
      ...(Number.isFinite(m.contextWindow) ? { contextWindow: Number(m.contextWindow) } : {}),
      ...(Number.isFinite(m.maxTokens) ? { maxTokens: Number(m.maxTokens) } : {}),
      ...(m.reasoning === true ? { reasoning: true } : {}),
      ...(Array.isArray(m.input) ? { input: m.input.map(String) } : {}),
    });
  }
  return out;
}

/**
 * Read the live catalog for an agent dir through the CLI (`omp models --json`).
 *
 * The RPC route (`get_available_models`) is not used here: with a large catalog its
 * response exceeds omp's v1 frame limit (1MB) and comes back as an error, which is why
 * the picker used to render empty. The CLI reads the same registry and is not bounded.
 *
 * Cached per agent dir (60s TTL + models.yml/models.db mtime), single-flight.
 */
export async function readOmpCatalog(opts: {
  spec: PiForkSpec;
  agentDir?: string;
  cwd?: string;
  force?: boolean;
  timeoutMs?: number;
}): Promise<OmpCatalogModel[]> {
  const resolved = resolveForkCli(opts.spec);
  if (!resolved) return [];
  const agentDir = opts.agentDir || ompUserAgentDir();
  const stamp = `${mtimeOf(join(agentDir, "models.yml"))}:${mtimeOf(join(agentDir, "models.db"))}`;
  const cached = catalogCache.get(agentDir);
  if (!opts.force && cached && cached.stamp === stamp && Date.now() - cached.at < CATALOG_TTL_MS) {
    return cached.models;
  }
  const inflight = catalogInflight.get(agentDir);
  if (inflight && !opts.force) return inflight;

  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir } as Record<string, string>;
  const task = new Promise<OmpCatalogModel[]>((resolve) => {
    execFile(
      resolved.runner,
      [...resolved.args, "models", "--json"],
      {
        cwd: opts.cwd || tmpdir(),
        env,
        timeout: opts.timeoutMs ?? 30_000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout) => {
        const models = err ? [] : parseOmpModelsJson(String(stdout ?? ""));
        if (models.length > 0) {
          catalogCache.set(agentDir, { at: Date.now(), stamp, models });
        } else if (err) {
          console.warn(`[aiti-omp-agent] catalog probe failed: ${String((err as Error).message || err).slice(0, 160)}`);
        }
        resolve(models);
      },
    );
  });
  catalogInflight.set(agentDir, task);
  // Drop the entry only if it is still ours: a forced refresh can install a newer probe
  // while this one is still running, and the old settle must not evict it.
  void task.finally(() => {
    if (catalogInflight.get(agentDir) === task) catalogInflight.delete(agentDir);
  });
  return task;
}

/** Drop cached catalogs (model refresh button / home regeneration). */
export function invalidateOmpCatalog(agentDir?: string): void {
  if (agentDir) catalogCache.delete(agentDir);
  else catalogCache.clear();
}

// ---------------------------------------------------------------------------
// Picker mapping
// ---------------------------------------------------------------------------

/**
 * Catalog → picker rows. Native providers keep catalog order (user providers first,
 * then the built-in catalog); the gateway group goes last so a new session's default
 * stays a model omp itself owns. Gateway rows carry a "pi" badge and the underlying
 * pi ref as hint.
 */
export function toPickerEntries(models: OmpCatalogModel[]): OmpPickerModel[] {
  const gateway = models.filter((m) => m.provider === GATEWAY_PROVIDER_ID);
  const native = models.filter((m) => m.provider !== GATEWAY_PROVIDER_ID);
  const rows: OmpPickerModel[] = [];
  const push = (m: OmpCatalogModel) => {
    const isGateway = m.provider === GATEWAY_PROVIDER_ID;
    rows.push({
      id: m.id,
      provider: m.provider,
      label: m.name || m.id,
      ...(isGateway ? { hint: "pi", badge: { en: "pi", zh: "pi" } } : {}),
    });
  };
  for (const m of native) push(m);
  for (const m of gateway) push(m);
  return rows;
}

/**
 * Normalize a model selection coming from the host:
 *   - legacy `gateway:<provider>/<id>` ids (cached pickers from the first gateway build)
 *     → provider aiti-gateway;
 *   - provider "gateway" (the old models.json provider key) → aiti-gateway.
 */
export function normalizeOmpModelRef(
  model: { provider?: string; id?: string } | undefined | null,
): { provider: string; id: string } | undefined {
  const id = typeof model?.id === "string" ? model.id : "";
  if (!id) return undefined;
  const provider = typeof model?.provider === "string" ? model.provider : "";
  const gatewayPrefix = "gateway:";
  if (id.startsWith(gatewayPrefix)) return { provider: GATEWAY_PROVIDER_ID, id: id.slice(gatewayPrefix.length) };
  if (provider === "gateway") return { provider: GATEWAY_PROVIDER_ID, id };
  return { provider, id };
}
