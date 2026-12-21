import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { PiPluginUpdateOutcome, PiPluginsStatus, PluginScope } from "./api-types.ts";
import { errorMessage } from "./errors.ts";
import { isPiOffline } from "./pi-offline.ts";
import { checkPluginUpdates, toPluginScope } from "./plugin-updates.ts";
import { getProjectTrustStatus } from "./project-trust.ts";

// pi plugin updates for the update center (third category).
//
// Checking reuses `checkPluginUpdates` (npm view / git ls-remote — the same
// verdicts Settings → Plugins shows) with a bounded concurrency and a short
// cache, so the new-session pill does not spawn a dozen npm children on every
// page.
//
// Updating goes through the official package manager, which is exactly what
// `pi update --extensions` and Settings → Plugins do: DefaultPackageManager
// matches a configured source by package identity, reconciles the install and
// leaves pinned versions alone (those are reported as `unsupported` by the
// check and never become targets).

const CHECK_TTL_MS = 5 * 60_000;
// A npm spawn per checkable package: a wider window finishes the scan in one
// batch instead of queueing behind four children at a time.
const CHECK_CONCURRENCY = 8;

interface CheckCache {
  cwd: string;
  at: number;
  value: PiPluginsStatus;
}

function cacheSlot(): { value: CheckCache | null } {
  const global = globalThis as unknown as { __piPluginCheckCache?: { value: CheckCache | null } };
  return global.__piPluginCheckCache ??= { value: null };
}

// One in-flight check per project folder: the new-session pill and the update
// dialog (force) can ask simultaneously, and two identical npm/git scans only
// compete for the same child processes and registry connections.
function inflightSlot(): Map<string, Promise<PiPluginsStatus>> {
  const global = globalThis as unknown as { __piPluginCheckInflight?: Map<string, Promise<PiPluginsStatus>> };
  return global.__piPluginCheckInflight ??= new Map();
}

export async function collectPiPlugins(cwd: string): Promise<PiPluginsStatus> {
  try {
    const entries = await checkPluginUpdates(cwd, undefined, { concurrency: CHECK_CONCURRENCY });
    return {
      checkedAt: new Date().toISOString(),
      stale: false,
      total: entries.length,
      updatable: entries.filter((entry) => entry.state === "update-available").length,
      entries,
    };
  } catch (error) {
    return {
      checkedAt: new Date().toISOString(),
      stale: false,
      total: 0,
      updatable: 0,
      entries: [],
      error: errorMessage(error),
    };
  }
}

/** Cached per project folder (the check reads that folder's settings + .npmrc). */
export async function checkPiPlugins(cwd: string, options: { force?: boolean } = {}): Promise<PiPluginsStatus> {
  const slot = cacheSlot();
  const cached = slot.value;
  if (!options.force && cached && cached.cwd === cwd && Date.now() - cached.at < CHECK_TTL_MS) {
    return { ...cached.value, stale: false };
  }
  const inflight = inflightSlot();
  const pending = inflight.get(cwd);
  if (pending) return await pending;
  const task = collectPiPlugins(cwd).finally(() => { inflight.delete(cwd); });
  inflight.set(cwd, task);
  const value = await task;
  slot.value = { cwd, at: Date.now(), value };
  return value;
}

/** Drop the cached verdict (after an update run). */
export function forgetPiPluginChecks(): void {
  cacheSlot().value = null;
  // A check that started before the run must not be adopted by the next ask.
  inflightSlot().clear();
}

/** The subset of DefaultPackageManager the update runner needs (injectable for tests). */
export interface PiPackageManagerLike {
  listConfiguredPackages(): Array<{ source: string; scope: "user" | "project" | "global"; installedPath?: string }>;
  update(source?: string): Promise<void>;
}

function readInstalledVersion(installedPath: string | undefined): string | undefined {
  if (!installedPath || !existsSync(installedPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(installedPath, "package.json"), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

export interface PiPluginUpdateOptions {
  /** Packages to reconcile; omitted = every configured package. */
  targets?: Array<{ source: string; scope: PluginScope }>;
  packageManager?: PiPackageManagerLike;
}

/**
 * Reconcile the given pi packages to the registry state (official package
 * manager semantics). One failed package never stops the others; the caller
 * decides what to do with the failures.
 */
export async function updatePiPlugins(
  cwd: string,
  options: PiPluginUpdateOptions = {},
): Promise<{ updated: PiPluginUpdateOutcome[] }> {
  if (isPiOffline()) throw new Error("plugin updates are disabled while PI_OFFLINE is set");

  let packageManager = options.packageManager;
  if (!packageManager) {
    const agentDir = getAgentDir();
    const projectTrust = getProjectTrustStatus(cwd, agentDir);
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: projectTrust.trusted });
    packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager }) as PiPackageManagerLike;
  }

  const configured = packageManager.listConfiguredPackages();
  const wanted = options.targets?.length
    ? configured.filter((pkg) => options.targets?.some(
      (target) => target.source === pkg.source && target.scope === toPluginScope(pkg.scope),
    ))
    : configured;

  const updated: PiPluginUpdateOutcome[] = [];
  // Sequential on purpose: npm installs share the package directory and the
  // settings file; parallel writers are not worth the risk for a handful of
  // packages (the official CLI does the same).
  for (const pkg of wanted) {
    const from = readInstalledVersion(pkg.installedPath);
    try {
      await packageManager.update(pkg.source);
      const after = packageManager.listConfiguredPackages()
        .find((entry) => entry.source === pkg.source && entry.scope === pkg.scope);
      const to = readInstalledVersion(after?.installedPath ?? pkg.installedPath);
      if (!to) {
        // update() resolves for sources it cannot reconcile (pi skips a pin to an
        // unpublished version with a warning), so a package that is still absent
        // is a failure, not a success.
        updated.push({
          source: pkg.source,
          scope: toPluginScope(pkg.scope),
          ok: false,
          ...(from ? { from } : {}),
          error: "package is still not installed after the update (the configured version may not exist on the registry)",
        });
      } else {
        updated.push({
          source: pkg.source,
          scope: toPluginScope(pkg.scope),
          ok: true,
          ...(from ? { from } : {}),
          to,
        });
      }
    } catch (error) {
      updated.push({
        source: pkg.source,
        scope: toPluginScope(pkg.scope),
        ok: false,
        ...(from ? { from } : {}),
        error: errorMessage(error),
      });
    }
  }
  return { updated };
}
