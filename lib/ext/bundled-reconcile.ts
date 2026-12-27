/**
 * Bundled-extension dependency reconcile — host-side reader for the fingerprint
 * marker written by `bin/bundled-extensions-reconcile.js`.
 *
 * Why: the reconcile runs fire-and-forget at boot (npm install of the bundled
 * extensions' dependency union). When that install fails — e.g. a clean Linux box
 * without `make`/`g++` for node-pty — every extension that imports a missing
 * package is skipped by the best-effort bundled tier, and the UI silently loses
 * those extensions. The marker carries the npm output tail, so the host can
 * surface a single actionable entry in the extension error indicator (bottom-left
 * ⚠) instead of leaving users with a half-empty UI and a stderr line they never see.
 *
 * Marker: <webRoot>/node_modules/.bundled-reconcile.json
 *   { fingerprint, at, count, reused, pkg }            — success
 *   { fingerprint, failed: true, at, error }           — failure
 *
 * Progress marker (the boot gate's "installing" signal):
 * <webRoot>/node_modules/.bundled-reconcile-progress.json
 *   { state: "running", at, startedAt, pid, host, count, packages, specs, registry, root }
 * It is trusted only while its writer is alive on this host and it is younger than
 * the reconcile's npm spawn cap (see progressMarkerStale) — a killed process never
 * removes it, and a marker nobody can vouch for must not keep the UI waiting.
 */
import { existsSync, readFileSync } from "fs";
import { hostname } from "os";
import { dirname, join, resolve } from "path";
import { webRoot } from "./data-dir.ts";

/**
 * Root the reconcile writes its marker under (its webRoot: the directory whose
 * node_modules is the shared root). Mirrors bin/bundled-extensions-reconcile.js:
 *   PI_WEB_EXTENSIONS_ROOT (explicit reconcile layout, e.g. the docker entrypoint)
 *   → parent of that directory;
 *   PI_WEB_EXTENSIONS_DIR (host-dir override, set as a docker ENV)
 *   → parent of that directory;
 *   otherwise the host webRoot (~/.pi/web, or ~/.pi/web-dev in dev).
 */
export function bundledReconcileRoot(): string {
  const custom = process.env.PI_WEB_EXTENSIONS_ROOT?.trim();
  if (custom) return dirname(resolve(custom));
  const extDir = process.env.PI_WEB_EXTENSIONS_DIR?.trim();
  if (extDir) return dirname(resolve(extDir));
  return webRoot();
}

/** Where the reconcile script lives and the package root whose bundled extensions it
 *  reconciles. Most installs keep both in one directory (`appDir === pkgDir`); the
 *  Docker images keep the compiled app under `/opt/aiti/app` and the deployed
 *  extensions (with their `node_modules` and manifest) under `/opt/aiti`, which is
 *  the same split the entrypoint uses when it invokes the reconcile script directly. */
export interface BundledReconcileTarget {
  appDir: string;
  pkgDir: string;
}

export function resolveBundledReconcileTarget(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): BundledReconcileTarget | null {
  const hasScript = (dir: string): boolean => existsSync(join(dir, "bin", "bundled-extensions-reconcile.js"));
  const hasExtensions = (dir: string): boolean => existsSync(join(dir, "extensions"));
  const fromEnv = env.PI_WEB_PKG_DIR?.trim();
  const appDirs = [fromEnv, cwd].filter((dir): dir is string => Boolean(dir));
  for (const candidate of appDirs) {
    const appDir = resolve(candidate);
    if (!hasScript(appDir)) continue;
    if (hasExtensions(appDir)) return { appDir, pkgDir: appDir };
    // Separated layout (docker core/full and the ghcr thin image): the app dir
    // has the script but no extensions/; the reconcile root is the parent of the
    // configured extensions root, or the app's sibling directory. Never fall
    // back to the home web root here — that is the user tier, not the bundled tree.
    const roots: string[] = [];
    const customRoot = env.PI_WEB_EXTENSIONS_ROOT?.trim();
    if (customRoot) roots.push(dirname(resolve(customRoot)));
    const deployed = env.PI_WEB_EXTENSIONS_DIR?.trim();
    if (deployed) roots.push(dirname(resolve(deployed)));
    roots.push(dirname(resolve(appDir)));
    for (const pkgDir of roots) {
      if (pkgDir !== appDir && hasExtensions(pkgDir)) return { appDir, pkgDir };
    }
  }
  return null;
}

export function bundledReconcileMarkerPath(root: string = bundledReconcileRoot()): string {
  return join(root, "node_modules", ".bundled-reconcile.json");
}

export interface BundledReconcileStatus {
  failed: boolean;
  /** ISO timestamp of the marked run. */
  at?: string;
  /** npm output tail (last lines) when failed. */
  error?: string;
  fingerprint?: string;
  /** Number of extensions whose dependencies were reconciled. */
  count?: number;
  /** Number of dependencies reused from the main package instead of installed. */
  reused?: number;
  /** Main package version the fingerprint was computed for. */
  pkg?: string;
  /** Registry the failed install was pointed at (absent on markers from older builds). */
  registry?: string;
}

export function readBundledReconcileStatus(root: string = bundledReconcileRoot()): BundledReconcileStatus | null {
  const marker = bundledReconcileMarkerPath(root);
  try {
    const parsed = JSON.parse(readFileSync(marker, "utf8")) as Record<string, unknown>;
    return {
      failed: parsed.failed === true,
      at: typeof parsed.at === "string" ? parsed.at : undefined,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
      fingerprint: typeof parsed.fingerprint === "string" ? parsed.fingerprint : undefined,
      count: typeof parsed.count === "number" ? parsed.count : undefined,
      reused: typeof parsed.reused === "number" ? parsed.reused : undefined,
      pkg: typeof parsed.pkg === "string" ? parsed.pkg : undefined,
      registry: typeof parsed.registry === "string" ? parsed.registry : undefined,
    };
  } catch {
    return null;
  }
}

function platformFixHint(): string {
  if (process.platform === "linux") {
    return "Install build tools for native modules (`sudo apt-get install -y build-essential python3`, or the equivalent for your distro).";
  }
  if (process.platform === "darwin") {
    return "Install the Xcode command line tools (`xcode-select --install`).";
  }
  return "Install the native build tools for your platform (Visual Studio Build Tools on Windows).";
}

/**
 * Which fix the npm output actually asks for. A native-module build failure wants
 * build tools; a version that the registry does not serve (ETARGET on a mirror that
 * has not caught up with npmjs yet, unreachable registry, ...) wants a registry fix.
 * Telling a mirror-lag failure to install Visual Studio Build Tools sends users down
 * the wrong path, so the hint is chosen from the tail rather than assumed.
 */
function failureHint(error: string, registry: string | undefined): string {
  if (/gyp ERR!|node-gyp|prebuild-install|MSBuild|Visual Studio|not found: make/i.test(error)) {
    return platformFixHint();
  }
  if (/\bETARGET\b|\bE404\b|notarget|No matching version|\bE(?:NOTFOUND|AI_AGAIN|TIMEDOUT|CONNREFUSED|CONNRESET|INTEGRITY|403|401)\b|ERR_SOCKET/i.test(error)) {
    const where = registry ? ` from ${registry}` : " from the configured registry";
    return `npm could not resolve the packages${where} — that registry (often a mirror) serves no matching version or was unreachable.`
      + " Check the network and `npm config get registry`, or install from another registry"
      + " (`AITI_NPM_MIRROR=https://registry.npmjs.org/`, or `NPM_CONFIG_REGISTRY`) and retry.";
  }
  return `Check the npm output below: native modules need build tools (${platformFixHint()}), and a stale or unreachable registry fails version resolution.`;
}

/**
 * Synthetic manifest failure entry for the extension error indicator. Returns null
 * when the last reconcile succeeded (or never ran).
 *
 * The message is deliberately actionable: it names the failing packages (npm tail),
 * the fix the output actually asks for (build tools vs a registry that serves no
 * matching version) and the retry entry point. Both the hint and the retry URL are
 * what turns the old "silently missing extensions" state into a self-service fix.
 */
export function bundledReconcileFailure(root: string = bundledReconcileRoot()): { id: string; error: string } | null {
  const status = readBundledReconcileStatus(root);
  if (!status?.failed) return null;
  const when = status.at ? ` at ${status.at}` : "";
  const detail = status.error?.trim() || "no npm output recorded";
  return {
    id: "pi-web:bundled-reconcile",
    error:
      `Bundled extension dependency install failed${when}. Extensions that need the missing packages were skipped, so parts of the UI may be unavailable.\n`
      + `${failureHint(detail, status.registry)}\n`
      + `Then retry the dependency install: POST /api/extensions/reconcile-deps (or restart pi-web).\n`
      + `--- npm output ---\n${detail}`,
  };
}

/** Live progress of a running bundled-dependency install (written by the reconcile). */
export interface BundledReconcileProgress {
  state: "running";
  /** ISO start time of this install. */
  at?: string;
  /** Epoch ms start time (same instant as `at`; survives clock-format parsing issues). */
  startedAt?: number;
  /** Process that wrote the marker (the pi-web server running the install). */
  pid?: number;
  /** Host of that process: a shared web root can be read from another machine. */
  host?: string;
  /** Main package version the run was computed for. */
  pkg?: string;
  /** Number of packages being installed. */
  count?: number;
  /** Number reused from the main package instead of installed. */
  reused?: number;
  /** The package names (no ranges) the install covers. */
  packages?: string[];
  /** The exact `name@range` specs npm was invoked with (parallel to `packages`). */
  specs?: string[];
  /** Registry npm was pointed at for this run. */
  registry?: string;
  /** Directory whose `node_modules` is the install prefix (`npm install --prefix`). */
  root?: string;
}

/**
 * Longest a reconcile can legitimately run: its npm spawn is capped at 10 minutes,
 * plus slack for the terminal marker write. Older markers are stale by definition.
 */
export const MAX_RECONCILE_RUN_MS = 15 * 60_000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether a progress marker can no longer describe a live install.
 *
 * The reconcile removes the marker on its own terminal outcomes, but a killed
 * process (SIGKILL, `taskkill /F`, container stop, machine reboot) never reaches
 * that cleanup. Its marker would otherwise say "installing" forever: the boot gate
 * keeps waiting, every refresh shows the same overlay, and the fingerprint-match
 * path never runs an install that would overwrite it. So the marker is trusted only
 * while its writer is alive (same host) and it is younger than the spawn cap.
 *
 * Mirrored by `progressStale()` in bin/bundled-extensions-reconcile.js (that script
 * is CommonJS outside the bundle and cannot import this module). Keep them in sync.
 */
export function progressMarkerStale(marker: Record<string, unknown>, now: number = Date.now()): boolean {
  const startedAt = typeof marker.startedAt === "number"
    ? marker.startedAt
    : Date.parse(typeof marker.at === "string" ? marker.at : "");
  if (!Number.isFinite(startedAt)) return true;
  const age = now - startedAt;
  if (age > MAX_RECONCILE_RUN_MS) return true;
  // Far-future timestamps mean clock skew, not a run we can trust.
  if (age < -60_000) return true;
  const pid = marker.pid;
  const host = marker.host;
  // Liveness is only meaningful on the host that wrote it; a marker seen over a
  // shared home from another machine falls back to the age cap above.
  if (typeof pid === "number" && pid > 0 && (typeof host !== "string" || host === hostname())) {
    return !isProcessAlive(pid);
  }
  return false;
}

/**
 * The install in flight, or null. The reconcile deletes the file on every terminal
 * outcome (the result marker replaces it), so a fresh marker with a live writer IS
 * the "still installing" signal; a stale one (killed process, capped age) is not.
 */
export function readBundledReconcileProgress(root: string = bundledReconcileRoot()): BundledReconcileProgress | null {
  const progress = join(root, "node_modules", ".bundled-reconcile-progress.json");
  try {
    const parsed = JSON.parse(readFileSync(progress, "utf8")) as Record<string, unknown>;
    if (!parsed || parsed.state !== "running") return null;
    if (progressMarkerStale(parsed)) return null;
    return { state: "running", ...(parsed as Omit<BundledReconcileProgress, "state">) };
  } catch {
    return null;
  }
}
