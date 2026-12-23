import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { NextResponse } from "next/server";
import type { AppInstallInfo, AppUpdateResponse } from "@/lib/api-types";
import { buildInstallInfo, getPiWebUpdateGuideUrl, isNewerStableVersion } from "@/lib/app-update";
import { createRefreshingCache } from "@/lib/refreshing-cache";
import { errorMessage } from "@/lib/errors";
import { isPiOffline } from "@/lib/pi-offline";
import { getRuntimeRequire } from "@/lib/runtime-require";

export const dynamic = "force-dynamic";

/** Version of the package that is ACTUALLY installed.
 *
 *  NEXT_PUBLIC_APP_VERSION is inlined at build time, so any path that changes the version
 *  without rebuilding (replacing the tarball, promoting an older build, a hotfix) makes
 *  this endpoint report a version that is not what runs — which is how the footer ended up
 *  claiming "up to date" for a different version than the upgrade panel was looking at.
 *  The installed package.json is the ground truth; the build-time constant is only a
 *  fallback for layouts where no package.json is reachable. */
function readInstalledVersion(): string | null {
  for (const dir of [process.env.PI_WEB_PKG_DIR, process.cwd()]) {
    if (!dir) continue;
    try {
      const raw = readFileSync(join(dir, "package.json"), "utf8");
      const v = (JSON.parse(raw) as { name?: string; version?: string }).version;
      if (v) return v;
    } catch { /* try the next candidate */ }
  }
  return null;
}
const CURRENT_VERSION = readInstalledVersion() ?? process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0";

/** Registry for the version query, same precedence the extension-side check uses:
 *  an explicit mirror wins, then npm's own setting, then the public registry. Without
 *  this, a host configured against a private/staging registry was told "up to date" by
 *  the footer while the upgrade panel (which honours the configured registry) saw an
 *  update — two answers to one question. */
function resolveLatestUrl(): string {
  const explicit = (process.env.AITI_NPM_MIRROR || "").trim();
  const npmSetting = (process.env.NPM_CONFIG_REGISTRY || process.env.npm_config_registry || "").trim();
  const base = explicit || npmSetting || "https://registry.npmjs.org/";
  const normalized = base.endsWith("/") ? base : `${base}/`;
  return `${normalized}@aiti-ai%2Fpi-web/latest`;
}
const NPM_LATEST_URL = resolveLatestUrl();
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SKIP_VERSION_CHECK = process.env.PI_WEB_SKIP_VERSION_CHECK === "1" || isPiOffline();
const DEFAULT_RELEASE_REPO = "aiti-ai/aiti-ai";

// RELEASE.txt is only written into release-archive installs (install.sh /
// install.ps1 channel); npm installs never ship it. Same channel marker as
// bin/pi-web-update.js.
const IS_ARCHIVE_INSTALL = existsSync(join(process.cwd(), "RELEASE.txt"));

// App dir as the launcher sees it: startServer injects PI_WEB_PKG_DIR; direct
// `next dev` runs (systemd etc.) fall back to cwd.
const PKG_DIR = process.env.PI_WEB_PKG_DIR || process.cwd();

// bin/pi-web-update.js is plain CJS and holds the npm-kind detection we reuse
// (findNpmInvocation / getInstallKind). Loaded once per process through
// getRuntimeRequire so the Next bundler neither traces nor stubs it.
interface BinUpdateModule {
  findNpmInvocation: (args: string[]) => { command: string; args: string[] } | null;
  getInstallKind: (options: { pkgDir: string; npmRoot: string | null; bunRoot?: string | null }) => "global" | "bun-global" | "npx" | "other";
  /** bun's global node_modules (BUN_INSTALL-aware); null when bun never installed globally. */
  getGlobalBunRoot?: (options?: { env?: NodeJS.ProcessEnv }) => string | null;
  /** Baseline env for npm children (Windows: npm's stock `prefix=${APPDATA}\npm`
   *  needs APPDATA, which scrubbed/service envs lack — without it `npm root -g`
   *  resolves a bogus prefix and the install shape misclassifies as "other"). */
  npmChildEnv?: (extraEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

let binUpdateModule: BinUpdateModule | null | undefined;
function loadBinUpdateModule(): BinUpdateModule | null {
  if (binUpdateModule !== undefined) return binUpdateModule;
  try {
    binUpdateModule = getRuntimeRequire(join(PKG_DIR, "package.json"))("./bin/pi-web-update.js") as BinUpdateModule;
  } catch {
    binUpdateModule = null; // non-standard layouts just fall through to "other"
  }
  return binUpdateModule;
}

const execFileAsync = promisify(execFile);

// `npm root -g` costs a process spawn; resolve once per server process.
let npmRootPromise: Promise<string | null> | undefined;
function getNpmRootAsync(): Promise<string | null> {
  npmRootPromise ??= (async () => {
    const invocation = loadBinUpdateModule()?.findNpmInvocation(["root", "-g"]);
    if (!invocation) return null;
    try {
      const { stdout } = await execFileAsync(invocation.command, invocation.args, {
        windowsHide: true,
        timeout: 30_000,
        env: binUpdateModule?.npmChildEnv?.() ?? undefined,
      });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  })();
  return npmRootPromise;
}

async function detectInstallInfo(): Promise<AppInstallInfo> {
  const hasReleaseTxt = existsSync(join(PKG_DIR, "RELEASE.txt"));
  const hasDockerEnv = existsSync("/.dockerenv");
  const hasGitDir = existsSync(join(PKG_DIR, ".git"));
  let npmKind: "global" | "bun-global" | "npx" | "other" = "other";
  if (!hasReleaseTxt && !hasDockerEnv && !hasGitDir) {
    const npmRoot = await getNpmRootAsync();
    const binUpdate = loadBinUpdateModule();
    npmKind = binUpdate?.getInstallKind({ pkgDir: PKG_DIR, npmRoot, bunRoot: binUpdate?.getGlobalBunRoot?.() ?? null }) ?? "other";
  }
  return buildInstallInfo({ hasReleaseTxt, hasDockerEnv, hasGitDir, npmKind });
}

// The release endpoints and aiti.pw/releases.json return different shapes — callers
// narrow via generics; the annotation only guards the shared fetch behaviour.
async function fetchJson<T = { tag_name?: unknown; assets?: unknown }>(url: string): Promise<T> {
  const response = await fetch(url, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`release source returned HTTP ${response.status}`);
  return response.json();
}

// Release-archive channel: GitHub releases primary, Gitee mirror fallback
// (same source chain as the installers and `pi-web update`). Staged channels:
// resolve the tag from aiti.pw/releases.json first (stable by default;
// AITI_CHANNEL=next opts into the testing build) and pin the registry query
// with it — the registries' own latest is only the fallback when aiti.pw is
// unreachable (it equals stable after promotion).
function archiveSources(tag = "") {
  const ghRepo = process.env.AITI_RELEASE_REPO || DEFAULT_RELEASE_REPO;
  const geRepo = process.env.AITI_GITEE_REPO || DEFAULT_RELEASE_REPO;
  const mirror = (process.env.AITI_MIRROR || "auto").toLowerCase();
  const suffix = tag ? `/tags/${tag}` : "/latest";
  if (mirror === "github") return [`https://api.github.com/repos/${ghRepo}/releases${suffix}`];
  if (mirror === "gitee") return [`https://gitee.com/api/v5/repos/${geRepo}/releases${suffix}`];
  return [
    `https://api.github.com/repos/${ghRepo}/releases${suffix}`,
    `https://gitee.com/api/v5/repos/${geRepo}/releases${suffix}`,
  ];
}

async function resolveChannelTag(): Promise<{ tag: string; channel: string } | null> {
  const channel = String(process.env.AITI_CHANNEL || "stable").toLowerCase();
  let data: { channels?: { stable?: { tag?: string }; next?: { tag?: string } } };
  try {
    data = await fetchJson<{ channels?: { stable?: { tag?: string }; next?: { tag?: string } } }>(
      "https://aiti.pw/releases.json",
    );
  } catch {
    return null; // aiti.pw unreachable → registry latest fallback
  }
  const entry = channel === "next" ? data?.channels?.next : data?.channels?.stable;
  const tag = typeof entry?.tag === "string" ? entry.tag : "";
  return tag.startsWith("v") ? { tag, channel } : null;
}

async function fetchArchiveLatestRelease() {
  let lastError: unknown;
  const pick = async (url: string): Promise<string> => {
    const release = await fetchJson(url);
    const tag = typeof release.tag_name === "string" ? release.tag_name : "";
    if (!tag.startsWith("v")) throw new Error("release payload missing tag_name");
    return tag;
  };
  const channel = await resolveChannelTag();
  if (channel) {
    for (const url of archiveSources(channel.tag)) {
      try {
        return await pick(url);
      } catch (error) {
        lastError = error;
      }
    }
    if (channel.channel === "next") {
      // Opted into the testing build — do not silently downgrade to stable.
      throw lastError ?? new Error(`next channel (${channel.tag}) not found on any release source`);
    }
    // stable fell through (aiti.pw may cache a tag the registries don't expose yet) → plain latest
  }
  for (const url of archiveSources()) {
    try {
      return await pick(url);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("no release source configured");
}

async function fetchLatestVersion(): Promise<AppUpdateResponse> {
  if (IS_ARCHIVE_INSTALL) {
    const tag = await fetchArchiveLatestRelease();
    const latestVersion = tag.slice(1);
    return {
      currentVersion: CURRENT_VERSION,
      latestVersion,
      updateAvailable: isNewerStableVersion(latestVersion, CURRENT_VERSION),
      releaseUrl: getPiWebUpdateGuideUrl(latestVersion) ?? "",
    };
  }

  const response = await fetch(NPM_LATEST_URL, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);

  const body = await response.json() as { version?: unknown };
  const latestVersion = typeof body.version === "string" ? body.version : "";
  const releaseUrl = getPiWebUpdateGuideUrl(latestVersion);
  if (!releaseUrl) throw new Error("npm registry returned an invalid version");

  return {
    currentVersion: CURRENT_VERSION,
    latestVersion,
    updateAvailable: isNewerStableVersion(latestVersion, CURRENT_VERSION),
    releaseUrl,
  };
}

const loadUpdateStatus = createRefreshingCache("pi-web:app-update", CACHE_TTL_MS, fetchLatestVersion);

export async function GET(request: Request) {
  const install = await detectInstallInfo();
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json({
      currentVersion: CURRENT_VERSION,
      latestVersion: CURRENT_VERSION,
      updateAvailable: false,
      releaseUrl: "",
      install,
    } satisfies AppUpdateResponse);
  }
  // ?force=1 bypasses the 12 h registry cache: an explicit re-check (the update
  // center's "check again" / row refresh button) must re-ask the registry, not
  // replay a verdict that can be half a day old.
  const force = new URL(request.url).searchParams.get("force") === "1";
  try {
    const payload = await loadUpdateStatus(force ? { force: true } : undefined);
    // Temporary probe: expose what the query actually used (registry resolved at runtime,
    // installed version read from disk) to diagnose a host that reports a stale latest.
    return NextResponse.json({
      ...payload,
      install,
      ...(process.env.AITI_UPDATER_DEBUG
        ? { debug: { url: NPM_LATEST_URL, current: CURRENT_VERSION, archive: IS_ARCHIVE_INSTALL } }
        : {}),
    });
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 502 },
    );
  }
}
