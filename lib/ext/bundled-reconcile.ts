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
 */
import { readFileSync } from "fs";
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
 * The install in flight, or null. Present only while npm runs — the reconcile
 * deletes the file on every terminal outcome (the result marker replaces it),
 * so its existence IS the "still installing" signal.
 */
export function readBundledReconcileProgress(root: string = bundledReconcileRoot()): BundledReconcileProgress | null {
  const progress = join(root, "node_modules", ".bundled-reconcile-progress.json");
  try {
    const parsed = JSON.parse(readFileSync(progress, "utf8")) as Record<string, unknown>;
    if (!parsed || parsed.state !== "running") return null;
    return { state: "running", ...(parsed as Omit<BundledReconcileProgress, "state">) };
  } catch {
    return null;
  }
}
