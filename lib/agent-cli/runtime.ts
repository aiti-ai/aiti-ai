/**
 * Process-wide runtime for agent CLI checks: one set of caches, one snapshot and
 * one in-flight check shared by every API route and extension in this instance.
 *
 * Shared state (mode, attempts, lock) lives in the agent dir because dev and prod
 * instances must see each other; this runtime's caches are per instance.
 */
import { listProviders } from "../session/providers.ts";
import { groupCliDeclarations, type CliGroup } from "./resolve.ts";
import { VersionCache } from "./stamp.ts";
import { ReleaseCache, fetchReleaseJson, latestRelease } from "./release.ts";
import { checkCliGroups, defaultCheckDeps } from "./check.ts";
import { isAgentCliMode, parseAgentCliSettings } from "./mode.ts";
import { readJsonFile, writeJsonAtomic } from "./json.ts";
import { agentCliCheckCacheFile, agentCliReleaseCacheFile, agentCliSettingsFile } from "./paths.ts";
import { resolveUpdatePlan } from "./plan.ts";
import { findUpdateTools } from "./tools.ts";
import { listAllHandles } from "../session/handle-store.ts";
import { acquireUpdateLock } from "./lock.ts";
import { readAttempts, recordAttempt } from "./attempts.ts";
import { updateCliGroup, type UpdateAnswer } from "./update.ts";
import { runVersionProbe } from "./probe.ts";
import { isBehind } from "./version.ts";
import type { AgentCliCheck, AgentCliMode, AgentCliSettings } from "./types.ts";
import { AGENT_CLI_LIMITS } from "./types.ts";

interface RuntimeState {
  versionCache: VersionCache;
  releaseCache: ReleaseCache;
  snapshot: AgentCliCheck[];
  checkedAt: number;
  inflight: Promise<AgentCliCheck[]> | null;
  settings: AgentCliSettings | null;
  settingsLoading: Promise<AgentCliSettings> | null;
  cachesLoaded: boolean;
}

declare global {
  // Next.js dev/HMR may load this module twice; the caches must stay one.
  var __agentCliRuntime: RuntimeState | undefined;
}

function state(): RuntimeState {
  if (!globalThis.__agentCliRuntime) {
    globalThis.__agentCliRuntime = {
      versionCache: new VersionCache(),
      releaseCache: new ReleaseCache(),
      snapshot: [],
      checkedAt: 0,
      inflight: null,
      settings: null,
      settingsLoading: null,
      cachesLoaded: false,
    };
  }
  return globalThis.__agentCliRuntime;
}

/** Every CLI declaration currently registered by backend extensions. */
export function listCliGroups(): CliGroup[] {
  const declarations = listProviders()
    .filter((provider) => provider.cli)
    .map((provider) => ({ providerType: provider.type, cli: provider.cli! }));
  return groupCliDeclarations(declarations);
}

function filterGroups(groups: CliGroup[], providerTypes?: readonly string[]): CliGroup[] {
  if (!providerTypes?.length) return groups;
  const wanted = new Set(providerTypes);
  return groups.filter((group) => group.providerTypes.some((type) => wanted.has(type)));
}

async function loadCaches(): Promise<void> {
  const current = state();
  if (current.cachesLoaded) return;
  current.cachesLoaded = true;
  const [checkCache, releaseCache] = await Promise.all([
    readJsonFile<{ checkedAt?: number; clis?: AgentCliCheck[]; versions?: unknown }>(agentCliCheckCacheFile()),
    readJsonFile<unknown>(agentCliReleaseCacheFile()),
  ]);
  if (checkCache) {
    current.snapshot = Array.isArray(checkCache.clis) ? checkCache.clis : [];
    current.checkedAt = typeof checkCache.checkedAt === "number" ? checkCache.checkedAt : 0;
    current.versionCache = VersionCache.fromJSON(checkCache.versions ?? {});
  }
  current.releaseCache = ReleaseCache.fromJSON(releaseCache ?? {});
}

/** Last answers without touching a process or the network. */
export function getCliSnapshot(): { clis: AgentCliCheck[]; checkedAt: number } {
  return { clis: state().snapshot, checkedAt: state().checkedAt };
}

/** The snapshot id for a provider, when a check has run; otherwise undefined. */
export function cliIdFor(providerType: string): string | undefined {
  const current = state();
  const hit = current.snapshot.find((cli) => cli.providerTypes.includes(providerType));
  if (hit) return hit.id;
  const group = listCliGroups().find((g) => g.providerTypes.includes(providerType));
  return group?.key;
}

export async function readSettings(): Promise<AgentCliSettings> {
  const current = state();
  if (current.settings) return current.settings;
  if (!current.settingsLoading) {
    current.settingsLoading = readJsonFile<unknown>(agentCliSettingsFile())
      .then((raw) => parseAgentCliSettings(raw))
      .finally(() => {
        current.settingsLoading = null;
      });
  }
  current.settings = await current.settingsLoading;
  return current.settings;
}

export async function writeSettings(value: unknown): Promise<AgentCliSettings> {
  if (!isAgentCliMode(value)) {
    throw new Error("mode must be off, remind or auto");
  }
  const settings: AgentCliSettings = { mode: value };
  await writeJsonAtomic(agentCliSettingsFile(), settings);
  const current = state();
  current.settings = settings;
  return settings;
}

export interface CheckOptions {
  providerTypes?: readonly string[];
  force?: boolean;
}

export interface CheckAnswer {
  ok: boolean;
  clis: AgentCliCheck[];
  checkedAt: number;
  mode: AgentCliMode;
}

/**
 * Check the requested CLIs. Answers are reused for an hour unless forced;
 * concurrent callers share one run. Mode off answers empty unless forced
 * (the management panel's explicit check).
 */
export async function check(opts: CheckOptions = {}): Promise<CheckAnswer> {
  const current = state();
  const settings = await readSettings();
  if (settings.mode === "off" && !opts.force) {
    return { ok: true, clis: [], checkedAt: current.checkedAt, mode: settings.mode };
  }
  const groups = filterGroups(listCliGroups(), opts.providerTypes);
  // A cached answer is fresh only if it covers everything asked for: one
  // backend's check must not make a full check look done for an hour.
  const covered = new Set(current.snapshot.flatMap((cli) => cli.providerTypes));
  const fullyCovered = groups.every((group) => group.providerTypes.every((type) => covered.has(type)));
  if (!opts.force && fullyCovered && current.snapshot.length > 0 && Date.now() - current.checkedAt < AGENT_CLI_LIMITS.checkTtlMs) {
    return { ok: true, clis: filterSnapshot(current.snapshot, opts.providerTypes), checkedAt: current.checkedAt, mode: settings.mode };
  }
  if (current.inflight) {
    const clis = await current.inflight;
    return { ok: true, clis: filterSnapshot(clis, opts.providerTypes), checkedAt: current.checkedAt, mode: settings.mode };
  }
  await loadCaches();
  const deps = defaultCheckDeps(
    current.versionCache,
    (source) => latestRelease(source, current.releaseCache, { fetchJson: fetchReleaseJson, now: Date.now }),
    { force: opts.force },
  );
  current.inflight = checkCliGroups(groups, deps).finally(() => {
    current.inflight = null;
  });
  const checks = await current.inflight;
  const tools = findUpdateTools();
  for (const cli of checks) {
    const group = groups.find((g) => g.providerTypes.some((type) => cli.providerTypes.includes(type)));
    if (!group) continue;
    const plan = resolveUpdatePlan({
      program: group.program,
      programArgs: group.programArgs,
      update: group.update,
      tools,
    });
    if (plan) cli.update = plan;
  }
  current.snapshot = mergeSnapshot(current.snapshot, checks, opts.providerTypes);
  current.checkedAt = Date.now();
  await Promise.all([
    writeJsonAtomic(agentCliCheckCacheFile(), {
      checkedAt: current.checkedAt,
      clis: current.snapshot,
      versions: current.versionCache.toJSON(),
    }),
    writeJsonAtomic(agentCliReleaseCacheFile(), current.releaseCache.toJSON()),
  ]);
  return { ok: true, clis: filterSnapshot(current.snapshot, opts.providerTypes), checkedAt: current.checkedAt, mode: settings.mode };
}

function filterSnapshot(clis: AgentCliCheck[], providerTypes?: readonly string[]): AgentCliCheck[] {
  if (!providerTypes?.length) return clis;
  const wanted = new Set(providerTypes);
  return clis.filter((cli) => cli.providerTypes.some((type) => wanted.has(type)));
}

/** A filtered check replaces only its own entries; the rest of the snapshot stays. */
function mergeSnapshot(
  previous: AgentCliCheck[],
  next: AgentCliCheck[],
  providerTypes?: readonly string[],
): AgentCliCheck[] {
  if (!providerTypes?.length) return next;
  const covered = new Set(next.flatMap((cli) => cli.providerTypes));
  return [...previous.filter((cli) => !cli.providerTypes.some((type) => covered.has(type))), ...next];
}

/** providerType → aggregation id (the checked real path once known, else the program key). */
export function cliIdsByProvider(): Map<string, string> {
  const map = new Map<string, string>();
  for (const group of listCliGroups()) {
    for (const type of group.providerTypes) map.set(type, group.key);
  }
  for (const cli of state().snapshot) {
    for (const type of cli.providerTypes) map.set(type, cli.id);
  }
  return map;
}

/**
 * Update one CLI by aggregation id. Expected refusals come back with a status
 * (409 busy/locked/cooldown, 423 no runnable plan) instead of throwing.
 */
export async function updateCli(cliId: string): Promise<UpdateAnswer> {
  const current = state();
  const groups = listCliGroups();
  const snapshotCli = current.snapshot.find((cli) => cli.id === cliId);
  const group = groups.find((candidate) =>
    snapshotCli
      ? candidate.providerTypes.some((type) => snapshotCli.providerTypes.includes(type))
      : candidate.key === cliId,
  );
  if (!group) {
    return { ok: false, status: 404, cliId, error: "unknown CLI" };
  }
  const inUse = new Set<string>();
  for (const [, handle] of listAllHandles()) {
    if (handle.alive()) inUse.add(handle.source);
  }
  const settings = await readSettings();
  const answer = await updateCliGroup(group, snapshotCli, {
    tools: findUpdateTools(),
    inUseProviderTypes: inUse,
    now: Date.now,
    acquireLock: (info) => acquireUpdateLock(info),
    readAttempts: () => readAttempts(),
    recordAttempt: (attempt) => recordAttempt(attempt),
    probe: runVersionProbe,
    forgetVersion: (id) => {
      for (const key of Object.keys(current.versionCache.toJSON())) {
        if (key.startsWith(`${id}\u0000`)) current.versionCache.delete(key);
      }
    },
    auto: settings.mode === "auto",
  });
  const entry = current.snapshot.find((cli) => cli.id === cliId);
  if (entry && answer.installedAfter !== undefined) {
    entry.installedVersion = answer.installedAfter;
    entry.behind = isBehind(answer.installedAfter, entry.latestVersion);
    entry.state = entry.behind ? "update-available" : answer.installedAfter ? "current" : entry.state;
    entry.checkedAt = Date.now();
  }
  return answer;
}

/** The cached snapshot for one provider type (no probing, no network). */
export function findCliSnapshot(providerType: string): AgentCliCheck | undefined {
  return state().snapshot.find((cli) => cli.providerTypes.includes(providerType));
}
