import { execFile } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { promisify } from "util";
import {
  DefaultPackageManager,
  getAgentDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { gt, maxSatisfying, rcompare, valid, validRange } from "semver";
import type { PluginScope, PluginUpdateResult } from "@/lib/api-types";
import { nodeCliInvocation } from "./node-cli.ts";
import { parseNpmSource } from "./npm-source.ts";
import { isPiOffline } from "./pi-offline.ts";
import { sanitizeProjectCommandEnvironment } from "./project-command-env.ts";
import { getProjectTrustStatus } from "./project-trust.ts";
import { errorMessage } from "./errors.ts";

const execFileAsync = promisify(execFile);

type ConfiguredPackage = {
  source: string;
  scope: "user" | "project";
  installedPath?: string;
};

type CommandRunner = (
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
) => Promise<string>;

type CheckOptions = {
  packages?: ConfiguredPackage[];
  npmCommand?: string[];
  runCommand?: CommandRunner;
  /** In-flight checks per batch (default: all at once, the pre-existing behaviour). */
  concurrency?: number;
};

/** `project` stays `project`; anything else is a global package. */
export function toPluginScope(scope: unknown): PluginScope {
  return scope === "project" ? "project" : "global";
}

/** The ref a git source is pinned to, after the first `@` of its path as pi reads it: it may hold a `/`. */
export function gitSourceRef(source: string): string | undefined {
  const value = source.startsWith("git:") ? source.slice(4).trim() : source.trim();
  let path = value.match(/^git@[^:]+:(.+)$/)?.[1];
  if (path === undefined && value.includes("://")) {
    try {
      path = new URL(value).pathname;
    } catch {
      return undefined;
    }
  }
  path ??= value.slice(value.indexOf("/") + 1);
  const at = path.indexOf("@");
  return at < 0 ? undefined : path.slice(at + 1) || undefined;
}

export function isPluginSourceCheckable(source: string): boolean {
  const npm = parseNpmSource(source);
  if (npm) return valid(npm.version ?? "") === null;
  if (source.startsWith("git:") || /^(https?|ssh|git):\/\//i.test(source)) {
    return gitSourceRef(source) === undefined;
  }
  return false;
}

function result(
  pkg: ConfiguredPackage,
  state: PluginUpdateResult["state"],
  message?: string,
  versions?: { current?: string; latest?: string },
): PluginUpdateResult {
  const npm = parseNpmSource(pkg.source);
  return {
    source: pkg.source,
    scope: toPluginScope(pkg.scope),
    displayName: npm?.name ?? pkg.source,
    type: npm ? "npm" : "git",
    state,
    ...(message ? { message } : {}),
    ...(versions?.current ? { currentVersion: versions.current } : {}),
    ...(versions?.latest ? { latestVersion: versions.latest } : {}),
  };
}

/**
 * The environment of an update check's `npm view` / `git` child: the host's
 * without `PORT`, `NODE_ENV`, `NEXT_*` and `PI_WEB_PASSWORD` (ADR 0001). npm
 * runs in the project folder and reads its `.npmrc`, which expands `${VAR}`
 * from this environment into the registry it names, auth tokens included.
 */
export function updateCheckEnvironment(
  overrides?: NodeJS.ProcessEnv,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return sanitizeProjectCommandEnvironment(overrides ? { ...base, ...overrides } : base);
}

async function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<string> {
  // A bare `npm` resolves to `npm.cmd` on Windows, which `execFile` cannot
  // spawn (CVE-2024-27980); run the bundled `npm-cli.js` through `node`.
  const invocation = command === "npm" ? nodeCliInvocation("npm", args) : { command, args };
  const { stdout } = await execFileAsync(invocation.command, invocation.args, {
    windowsHide: true,
    cwd: options.cwd,
    env: updateCheckEnvironment(options.env),
    encoding: "utf8",
    timeout: 10_000,
  });
  return stdout;
}

function readInstalledVersion(installedPath: string): string {
  const parsed = JSON.parse(readFileSync(join(installedPath, "package.json"), "utf8")) as {
    version?: unknown;
  };
  if (typeof parsed.version !== "string" || !valid(parsed.version)) {
    throw new Error("Installed package version is unavailable.");
  }
  return parsed.version;
}

function readLatestVersion(stdout: string, range?: string): string {
  const parsed = JSON.parse(stdout.trim()) as unknown;
  if (typeof parsed === "string" && valid(parsed)) return parsed;
  if (Array.isArray(parsed)) {
    const versions = parsed.filter((value): value is string => typeof value === "string" && valid(value) !== null);
    const latest = range ? maxSatisfying(versions, range) : versions.sort(rcompare)[0];
    if (latest) return latest;
  }
  throw new Error("Unexpected response from npm view.");
}

const REGISTRY_TTL_MS = 5 * 60_000;
const METADATA_TIMEOUT_MS = 10_000;
let registryCache: { cwd: string; at: number; base: string | null } | null = null;

/** Registry the project's .npmrc names (one `npm config get` per window).
 *  Runs through the sanitized child environment, so a .npmrc cannot read this
 *  server's own variables while resolving the URL. */
async function npmRegistryBase(
  cwd: string,
  npmCommand: string[] | undefined,
  runner: CommandRunner,
): Promise<string | null> {
  if (registryCache && registryCache.cwd === cwd && Date.now() - registryCache.at < REGISTRY_TTL_MS) {
    return registryCache.base;
  }
  const [command = "npm", ...commandArgs] = npmCommand ?? [];
  let base: string | null = null;
  if (command) {
    try {
      const value = (await runner(command, [...commandArgs, "config", "get", "registry"], { cwd })).trim();
      if (/^https?:\/\//.test(value)) base = value;
    } catch {
      // The npm view fallback resolves the registry on its own.
    }
  }
  registryCache = { cwd, at: Date.now(), base };
  return base;
}

/** Published versions + latest dist-tag over one HTTP metadata GET.
 *  Returns null whenever npm's own auth/proxy handling could be needed
 *  (401/403/5xx, network error) so the caller falls back to `npm view`. */
async function httpPublishedVersions(
  pkgName: string,
  registry: string,
): Promise<{ versions: string[]; latest: string | null } | null> {
  try {
    const path = pkgName.startsWith("@") ? pkgName.replaceAll("/", "%2f") : encodeURIComponent(pkgName);
    const response = await fetch(`${registry.replace(/\/+$/, "")}/${path}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json() as { "dist-tags"?: { latest?: unknown }; versions?: Record<string, unknown> };
    const versions = Object.keys(body.versions ?? {}).filter((value) => valid(value));
    if (!versions.length) return null;
    const latest = typeof body["dist-tags"]?.latest === "string" && valid(body["dist-tags"]?.latest as string)
      ? body["dist-tags"]?.latest as string
      : null;
    return { versions, latest };
  } catch {
    return null;
  }
}

async function checkNpmPackage(
  pkg: ConfiguredPackage,
  cwd: string,
  npmCommand: string[] | undefined,
  runner: CommandRunner,
): Promise<PluginUpdateResult> {
  if (!pkg.installedPath || !existsSync(pkg.installedPath)) {
    return result(pkg, "error", "Package is not installed.");
  }
  const npm = parseNpmSource(pkg.source);
  if (!npm) return result(pkg, "unsupported");
  const [command = "npm", ...commandArgs] = npmCommand ?? [];
  if (!command) return result(pkg, "error", "Invalid npmCommand.");
  const current = readInstalledVersion(pkg.installedPath);
  const range = npm.version ? validRange(npm.version) ?? undefined : undefined;
  // Metadata first: one HTTP GET instead of spawning npm per package. The
  // registry is read from the project's .npmrc exactly like npm would; any
  // answer the HTTP path cannot reproduce (auth, proxy, odd dist-tags) falls
  // through to `npm view` below, so the verdict never degrades.
  const registry = await npmRegistryBase(cwd, npmCommand, runner);
  const published = registry ? await httpPublishedVersions(npm.name, registry) : null;
  const fastLatest = published
    ? range ? maxSatisfying(published.versions, range) : (published.latest ?? published.versions.sort(rcompare)[0])
    : null;
  if (fastLatest) {
    return result(pkg, gt(fastLatest, current) ? "update-available" : "up-to-date", undefined, {
      current,
      latest: fastLatest,
    });
  }
  const stdout = await runner(
    command,
    [...commandArgs, "view", npm.spec, "version", "--json"],
    { cwd },
  );
  const latest = readLatestVersion(stdout, range);
  return result(pkg, gt(latest, current) ? "update-available" : "up-to-date", undefined, {
    current,
    latest,
  });
}

async function checkGitPackage(
  pkg: ConfiguredPackage,
  runner: CommandRunner,
): Promise<PluginUpdateResult> {
  if (!pkg.installedPath || !existsSync(pkg.installedPath)) {
    return result(pkg, "error", "Package is not installed.");
  }
  const options = {
    cwd: pkg.installedPath,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  };
  const local = (await runner("git", ["rev-parse", "HEAD"], options)).trim();
  const upstream = await runner("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], options)
    .then((value) => value.trim())
    .catch(() => "");
  const ref = upstream.startsWith("origin/")
    ? `refs/heads/${upstream.slice("origin/".length)}`
    : "HEAD";
  const remoteOutput = await runner("git", ["ls-remote", "origin", ref], options);
  const remote = remoteOutput.match(/^([0-9a-f]{40,64})\s+/m)?.[1];
  if (!remote) throw new Error(`Failed to determine remote ${ref}.`);
  return result(pkg, local === remote ? "up-to-date" : "update-available", undefined, {
    current: local.slice(0, 7),
    latest: remote.slice(0, 7),
  });
}

/** Ordered map with a bounded number of in-flight tasks (~13 npm spawns at once is wasteful). */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(Math.floor(limit) || 1, items.length)) },
    async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await run(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export async function checkPluginUpdates(
  cwd: string,
  filter?: { source?: string; scope?: PluginScope },
  options: CheckOptions = {},
): Promise<PluginUpdateResult[]> {
  let packages = options.packages;
  let npmCommand = options.npmCommand;
  if (!packages) {
    const agentDir = getAgentDir();
    const projectTrust = getProjectTrustStatus(cwd, agentDir);
    const settingsManager = SettingsManager.create(cwd, agentDir, {
      projectTrusted: projectTrust.trusted,
    });
    packages = new DefaultPackageManager({ cwd, agentDir, settingsManager }).listConfiguredPackages();
    npmCommand ??= settingsManager.getNpmCommand();
  }

  const selected = packages.filter((pkg) => {
    if (!filter?.source) return true;
    return pkg.source === filter.source && toPluginScope(pkg.scope) === filter.scope;
  });
  const runner = options.runCommand ?? runCommand;

  const check = async (pkg: ConfiguredPackage): Promise<PluginUpdateResult> => {
    if (!isPluginSourceCheckable(pkg.source)) {
      return result(pkg, "unsupported", "Pinned or local packages cannot be checked automatically.");
    }
    if (isPiOffline()) {
      return result(pkg, "error", "Update checks are disabled while PI_OFFLINE is set.");
    }
    try {
      return parseNpmSource(pkg.source)
        ? await checkNpmPackage(pkg, cwd, npmCommand, runner)
        : await checkGitPackage(pkg, runner);
    } catch (error) {
      return result(pkg, "error", errorMessage(error));
    }
  };

  return options.concurrency
    ? mapWithConcurrency(selected, options.concurrency, check)
    : Promise.all(selected.map(check));
}
