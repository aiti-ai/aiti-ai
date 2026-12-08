import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gt, satisfies, valid } from "semver";
import type { PiRuntimeSource, PiRuntimeStatus } from "./api-types.ts";
import { errorMessage } from "./errors.ts";
import { isPiOffline } from "./pi-offline.ts";
import { createRefreshingCache } from "./refreshing-cache.ts";
import { getRuntimeRequire } from "./runtime-require.ts";

// pi runtime lookup for the update center.
//
// The pi runtime a `pi --mode rpc` spawn runs is the one resolved by
// aiti-pi-agent's `bundledCli()` tier: PI_WEB_PI_CLI → the SDK shipped inside
// the pi-web install tree → PATH `pi`. That extension resolves it in its own
// process at spawn time; the host only mirrors the same order here so the
// update center can report the truth (the two lists are kept in sync by
// `pi-runtime.test.mjs`, which asserts the candidates against the extension
// source).
//
// Decision D1 (docs/pi-web-unified-update-center-plan.md §0): the runtime is
// versioned with pi-web — the host process imports the same SDK for in-process
// sessions, so flipping it independently is not a supported operation. The
// status therefore reports `policy: "follow-app"` and the UI points at the app
// update.

export const PI_RUNTIME_ENV_VAR = "PI_WEB_PI_CLI";
export const PI_RUNTIME_PACKAGE = "@earendil-works/pi-coding-agent";

const NPM_LATEST_URL = "https://registry.npmjs.org/@earendil-works%2Fpi-coding-agent/latest";
const FETCH_TIMEOUT_MS = 5_000;
const LATEST_TTL_MS = 12 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 8_000;

const execFileAsync = promisify(execFile);

export interface PiRuntimeResolution {
  cliPath: string | null;
  source: PiRuntimeSource;
}

/**
 * Candidate cli.js paths inside a pi-web install tree.
 *
 * MUST match `extensions/aiti-pi-agent/pi-handle.ts#bundledCli()`: the first is
 * a source checkout / release archive (`<pkgDir>/node_modules`), the second an
 * npm install (`<pkgDir>` is `<root>/node_modules/@aiti-ai/pi-web`, the hoisted
 * dependency lives two levels up — also covers npm -g and the npx cache).
 */
export function bundledPiCliCandidates(pkgDir: string, argvEntry?: string): string[] {
  const rel = join("@earendil-works", "pi-coding-agent", "dist", "cli.js");
  const candidates = [
    join(pkgDir, "node_modules", rel),
    join(pkgDir, "..", "..", rel),
    // Docker standalone image: the traced tree lives beside the server entry.
    join(pkgDir, ".next", "standalone", "node_modules", rel),
  ];
  if (argvEntry) candidates.push(join(dirname(argvEntry), "node_modules", rel));
  return candidates;
}

export function resolveBundledPiCli(
  pkgDir: string,
  exists: (path: string) => boolean = existsSync,
): string | null {
  for (const candidate of bundledPiCliCandidates(pkgDir)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * PATH lookup for the pi CLI. Windows: PATHEXT suffixes only (the extensionless
 * file npm writes is a sh shim CreateProcess cannot run); POSIX also requires
 * the executable bit. Same rules as the agent extension's fork resolver.
 */
export function whichExecutable(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const isWin = platform === "win32";
  const dirs = (env.PATH ?? env.Path ?? "").split(isWin ? ";" : ":").filter(Boolean);
  const exts = isWin ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, bin + ext);
      try {
        const stats = statSync(candidate);
        if (!stats.isFile()) continue;
        if (!isWin && (stats.mode & 0o111) === 0) continue;
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** Resolve the CLI a spawn would use; mirrors aiti-pi-agent's tier order. */
export function resolvePiRuntimeCli(options: {
  pkgDir: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  which?: (bin: string) => string | undefined;
}): PiRuntimeResolution {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const which = options.which ?? ((bin: string) => whichExecutable(bin, env));

  const explicit = (env[PI_RUNTIME_ENV_VAR] ?? "").trim();
  if (explicit && exists(explicit)) return { cliPath: explicit, source: "env" };

  const bundled = resolveBundledPiCli(options.pkgDir, exists) ?? resolveBundledPiCliFromArgv(exists);
  if (bundled) return { cliPath: bundled, source: "bundled" };

  const onPath = which("pi");
  if (onPath) return { cliPath: onPath, source: "path" };

  return { cliPath: null, source: "missing" };
}

/** `<pkg>/dist/cli.js` → read `<pkg>/package.json` when it is the pi package. */
export function readPiRuntimeVersion(
  cliPath: string,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): string | null {
  let dir = dirname(cliPath);
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      const parsed = JSON.parse(readFile(join(dir, "package.json"))) as { name?: unknown; version?: unknown };
      if (parsed.name === PI_RUNTIME_PACKAGE && typeof parsed.version === "string" && valid(parsed.version)) {
        return parsed.version;
      }
    } catch {
      // keep walking up (a bin shim is not next to the package manifest)
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function parseVersionOutput(stdout: string): string | null {
  for (const token of stdout.split(/\s+/)) {
    const cleaned = token.trim().replace(/^v/i, "");
    if (cleaned && valid(cleaned)) return cleaned;
  }
  return null;
}

/** `pi --version` fallback for installs whose package.json is not next to the CLI (PATH shims). */
export async function probePiRuntimeVersion(cliPath: string): Promise<string | null> {
  const isJs = /\.(mjs|cjs|js)$/i.test(cliPath);
  const command = isJs ? process.execPath : cliPath;
  const args = isJs ? [cliPath, "--version"] : ["--version"];
  try {
    const { stdout } = await execFileAsync(command, args, {
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
      shell: !isJs && process.platform === "win32",
      encoding: "utf8",
    });
    return parseVersionOutput(stdout);
  } catch {
    return null;
  }
}

type VersionCache = Map<string, string | null>;

function versionCache(): VersionCache {
  const global = globalThis as unknown as { __piRuntimeVersionCache?: VersionCache };
  return global.__piRuntimeVersionCache ??= new Map();
}

/** Read the runtime version, falling back to a `--version` probe; cached per path per process. */
export async function resolvePiRuntimeVersion(cliPath: string): Promise<string | null> {
  const cache = versionCache();
  if (cache.has(cliPath)) return cache.get(cliPath) ?? null;
  const version = readPiRuntimeVersion(cliPath) ?? await probePiRuntimeVersion(cliPath);
  cache.set(cliPath, version);
  return version;
}

function resolveBundledPiCliFromArgv(exists: (path: string) => boolean): string | null {
  const entry = process.argv[1];
  if (!entry) return null;
  const rel = join("@earendil-works", "pi-coding-agent", "dist", "cli.js");
  const candidate = join(dirname(entry), "node_modules", rel);
  return exists(candidate) ? candidate : null;
}

function walkUpToPackageManifest(entry: string): string | null {
  let dir = dirname(entry);
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (parsed.name === PI_RUNTIME_PACKAGE && typeof parsed.version === "string" && valid(parsed.version)) {
        return parsed.version;
      }
    } catch {
      // keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Version the host process imports for in-process sessions. Resolved through
 * the host's own module graph first (covers layouts whose node_modules is not
 * under pkgDir, e.g. the Docker standalone tree), then the install tree.
 */
export function resolveHostPiVersion(pkgDir: string = process.env.PI_WEB_PKG_DIR || process.cwd()): string | null {
  try {
    // getRuntimeRequire, not createRequire: the bundler stubs the latter, which would
    // send this tier into the catch below in every built server (lib/runtime-require.ts).
    // Anchor on pkgDir rather than import.meta.url: the build inlines that URL to the
    // machine that compiled it, so a published package would resolve from a path that
    // does not exist on the user's box.
    const require = getRuntimeRequire(join(pkgDir, "package.json"));
    // Not require.resolve(PI_RUNTIME_PACKAGE): the SDK's exports map has no `require`
    // condition, so Node throws ERR_PACKAGE_PATH_NOT_EXPORTED for the bare id (and for
    // its subpaths). The search paths Node would use are enough — we only need the
    // manifest version, not the module.
    for (const dir of require.resolve.paths(PI_RUNTIME_PACKAGE) ?? []) {
      const found = walkUpToPackageManifest(join(dir, PI_RUNTIME_PACKAGE, "package.json"));
      if (found) return found;
    }
  } catch {
    // fall through to the install tree
  }
  const bundled = resolveBundledPiCli(pkgDir);
  if (bundled) {
    const fromTree = readPiRuntimeVersion(bundled);
    if (fromTree) return fromTree;
  }
  // Build-time stamp from next.config.ts (env inlining): the version this
  // bundle was compiled against — covers layouts whose node_modules the host
  // resolver above cannot see (the Docker standalone tree).
  const buildVersion = (process.env.NEXT_PUBLIC_PI_VERSION ?? "").trim();
  return buildVersion && valid(buildVersion) ? buildVersion : null;
}

async function fetchLatestPiVersion(): Promise<string> {
  if (isPiOffline()) throw new Error("update checks are disabled while PI_OFFLINE is set");
  const response = await fetch(NPM_LATEST_URL, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);
  const body = await response.json() as { version?: unknown };
  if (typeof body.version !== "string" || !valid(body.version)) {
    throw new Error("npm registry returned an invalid pi version");
  }
  return body.version;
}

const loadLatestPiVersion = createRefreshingCache("pi-web:pi-runtime-latest", LATEST_TTL_MS, fetchLatestPiVersion);

/** Version band this build was built and verified against. */
export function supportedPiRange(hostVersion: string | null): string | null {
  return hostVersion ? `~${hostVersion}` : null;
}

/** Pure assembly of the runtime status (unit-tested; the IO lives below). */
export function buildPiRuntimeStatus(input: {
  currentVersion: string | null;
  source: PiRuntimeSource;
  cliPath: string | null;
  hostVersion: string | null;
  latestVersion: string | null;
  error?: string;
}): PiRuntimeStatus {
  const supported = supportedPiRange(input.hostVersion);
  const updateAvailable = Boolean(
    input.currentVersion && input.latestVersion && gt(input.latestVersion, input.currentVersion),
  );
  return {
    currentVersion: input.currentVersion,
    source: input.source,
    cliPath: input.cliPath,
    hostVersion: input.hostVersion,
    latestVersion: input.latestVersion,
    latestSource: "npm",
    updateAvailable,
    policy: "follow-app",
    supported,
    latestOutsideSupported: Boolean(
      input.latestVersion && supported && !satisfies(input.latestVersion, supported),
    ),
    ...(input.error ? { error: input.error } : {}),
  };
}

/** Full runtime status: resolve → version → upstream latest (cached 12h). */
export async function getPiRuntimeStatus(
  pkgDir: string = process.env.PI_WEB_PKG_DIR || process.cwd(),
): Promise<PiRuntimeStatus> {
  const resolution = resolvePiRuntimeCli({ pkgDir });
  const [currentVersion, latest] = await Promise.all([
    resolution.cliPath ? resolvePiRuntimeVersion(resolution.cliPath) : Promise.resolve(null),
    loadLatestPiVersion().then(
      (version) => ({ version }),
      (error: unknown) => ({ error: errorMessage(error) }),
    ),
  ]);
  return buildPiRuntimeStatus({
    currentVersion,
    source: resolution.source,
    cliPath: resolution.cliPath,
    hostVersion: resolveHostPiVersion(pkgDir),
    latestVersion: "version" in latest ? latest.version : null,
    ...("error" in latest ? { error: latest.error } : {}),
  });
}
