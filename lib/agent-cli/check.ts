/**
 * Check orchestration: from aggregated CLI groups to one snapshot each.
 *
 * Everything expensive (realpath, stat, --version, release lookup) is injected,
 * so the decision logic is testable without a process or network, and the
 * production wiring lives in defaultCheckDeps.
 */
import { realpath } from "node:fs/promises";
import type { AgentCliCheck, AgentCliReleaseSource } from "./types.ts";
import { AGENT_CLI_LIMITS } from "./types.ts";
import type { CliGroup } from "./resolve.ts";
import { fileStamp, shouldProbe, type VersionCache } from "./stamp.ts";
import { readPackageVersionFromPath } from "./package-version.ts";
import { evaluateCliState } from "./state.ts";
import { probeArgv, runVersionProbe, type ProbeResult, type ProbeSpec } from "./probe.ts";

export interface CheckDeps {
  realpath(path: string): Promise<string | null>;
  stamp(path: string): Promise<string | null>;
  probe(spec: ProbeSpec): Promise<ProbeResult>;
  /** Fallback when the CLI prints no version: its npm package version. */
  packageVersion?(realPath: string): Promise<string | null>;
  latest(source: AgentCliReleaseSource): Promise<string | null>;
  now(): number;
  versionCache: VersionCache;
  force?: boolean;
}

/** Production wiring; release lookup and cache come from the route layer. */
export function defaultCheckDeps(
  versionCache: VersionCache,
  latest: (source: AgentCliReleaseSource) => Promise<string | null>,
  opts: { force?: boolean; now?: () => number } = {},
): CheckDeps {
  return {
    realpath: async (path) => {
      try {
        return await realpath(path);
      } catch {
        return null;
      }
    },
    stamp: fileStamp,
    probe: runVersionProbe,
    packageVersion: readPackageVersionFromPath,
    latest,
    now: opts.now ?? Date.now,
    versionCache,
    ...(opts.force ? { force: true } : {}),
  };
}

/** A counting semaphore: each --version starts a runtime, so only a few run at once. */
export function createSemaphore(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const wake = (): void => {
    active--;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      wake();
    }
  };
}

export async function checkCliGroup(group: CliGroup, deps: CheckDeps): Promise<AgentCliCheck> {
  const checkedAt = deps.now();
  const base: AgentCliCheck = {
    id: group.key,
    program: group.program,
    ...(group.programArgs.length ? { programArgs: [...group.programArgs] } : {}),
    providerTypes: [...group.providerTypes],
    managed: group.managed,
    ...(group.installHint ? { installHint: group.installHint } : {}),
    ...(group.release ? { release: group.release } : {}),
    state: "unknown",
    checkedAt,
  };
  if (group.managed) return { ...base, state: "managed" };
  const realPath = await deps.realpath(group.program);
  if (!realPath) return { ...base, state: "not-installed" };
  const stamp = await deps.stamp(realPath);
  const argv = probeArgv(group);
  const cacheKey = `${realPath}\u0000${argv.join("\u0000")}`;
  const entry = deps.versionCache.get(cacheKey);
  const now = deps.now();
  let version = entry?.version ?? null;
  let error: string | undefined;
  if (shouldProbe(entry, stamp, now, { force: deps.force })) {
    const result = await deps.probe({
      program: group.program,
      programArgs: group.programArgs,
      versionArgs: group.versionArgs,
      parseVersion: group.parseVersion,
    });
    version = result.version ?? (await deps.packageVersion?.(realPath).catch(() => null)) ?? null;
    if (result.error) error = result.error;
    deps.versionCache.set(cacheKey, { stamp: stamp ?? "", version, at: now });
  }
  const latestVersion = group.release ? await deps.latest(group.release) : null;
  const { state, behind } = evaluateCliState({
    managed: false,
    realPath,
    installedVersion: version,
    latestVersion,
  });
  return {
    ...base,
    id: realPath,
    realPath,
    installedVersion: version,
    latestVersion,
    behind,
    state,
    checkedAt: now,
    ...(error ? { error } : {}),
  };
}

/** Check every group, at most `limit` probes at once; a failing group never fails the rest. */
export async function checkCliGroups(
  groups: readonly CliGroup[],
  deps: CheckDeps,
  limit: number = AGENT_CLI_LIMITS.maxProbesAtOnce,
): Promise<AgentCliCheck[]> {
  const run = createSemaphore(limit);
  return Promise.all(
    groups.map((group) =>
      run(() =>
        checkCliGroup(group, deps).catch((error: unknown) => ({
          id: group.key,
          program: group.program,
          providerTypes: [...group.providerTypes],
          managed: group.managed,
          state: "unknown" as const,
          checkedAt: deps.now(),
          error: error instanceof Error ? error.message : String(error),
        })),
      ),
    ),
  );
}
