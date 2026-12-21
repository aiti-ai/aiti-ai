/**
 * Canonical directory resolution for pi-web extensions, deploy tools, plugins and
 * maintenance scripts.
 *
 * Why this module exists: every directory that pi-web or an extension writes to is
 * overridable through an environment variable (see the public "environment
 * variables" guide). Re-implementing `homedir() + ".pi"` at each call site made
 * those overrides silently ineffective in some places — an isolated instance would
 * still write into the real home. All directory access must go through here.
 *
 * Contract (tables mirrored from lib/ext/data-dir.ts; keep both in sync, the host
 * consistency test asserts they agree):
 *
 *   agentDir        PI_CODING_AGENT_DIR (pi's normalizePath)   > ~/.pi/agent
 *   webRoot         PI_WEB_DEV_DIST=1 ? ~/.pi/<devSuffix>      : ~/.pi/web
 *   devSuffix       PI_WEB_DEV_DIR ? `web-${PI_WEB_DEV_DIR}`   : "web-dev"
 *   extensionsRoot  PI_WEB_EXTENSIONS_DIR                      > <webRoot>/extensions
 *   dataRoot        PI_WEB_DATA_DIR                            > <webRoot>/data
 *   jitiCacheDir    PI_WEB_JITI_CACHE_DIR                      > <webRoot>/.cache/jiti
 *   pkgDir          PI_WEB_PKG_DIR                             > process.cwd()
 *   bridgeDataDir   AITI_BRIDGE_DATA_DIR > <dataRoot>/aiti-bridge > ~/.pi/aiti-bridge
 *
 * Extension runtime code with a ctx must still prefer ctx.configDir / ctx.stateDir /
 * ctx.cacheDir — those are the host-injected, per-extension directories. This module
 * is for code without a ctx (spawned scripts, daemons, deploy tools) and for the
 * agent-level paths the host does not inject.
 *
 * Every function takes an optional env and home so tests can exercise the matrix
 * without mutating process.env or the real home.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type DirEnv = Record<string, string | undefined>;

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

/** The home directory Node itself would use (USERPROFILE on Windows, HOME elsewhere). */
export function homeDir(): string {
  return homedir();
}

/**
 * pi's `normalizePath()` for user-supplied paths: Windows shell drive paths, then
 * `~`, then `file:` URLs. A value is returned unchanged when none of those apply
 * (relative paths stay relative, as pi keeps them). Not trimmed — callers that want
 * trimming do it before calling, matching pi's behavior.
 */
export function normalizeUserPath(
  input: string,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  let configured = input;
  if (platform === "win32") configured = windowsShellPath(configured);
  if (configured === "~") return home;
  if (configured.startsWith("~/") || (platform === "win32" && configured.startsWith("~\\"))) {
    return join(home, configured.slice(2));
  }
  if (/^file:\/\//.test(configured)) {
    // fileURLToPath rejects a URL this platform cannot express (a POSIX path on Windows).
    // Returning the value unchanged keeps a bad setting from throwing out of a resolver.
    try {
      return fileURLToPath(configured);
    } catch {
      return configured;
    }
  }
  return configured;
}

/** pi's `normalizeWindowsShellPath()`: `/c/x`, `/mnt/c/x`, `/cygdrive/c/x` → `C:\x`. */
function windowsShellPath(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return path;
  const match = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return path;
  return `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
}

/**
 * Comparison key for a filesystem path string. On Windows both `/` and `\` separate
 * components and the filesystem is case-insensitive, so separators collapse to `/` and the
 * key is lowercased; elsewhere only `/` separates and case matters (a backslash is a legal
 * filename character and must stay literal). Trailing separators are dropped.
 */
export function pathCompareKey(p: string, platform: NodeJS.Platform = process.platform): string {
  let s = String(p ?? "");
  if (platform === "win32") s = s.replace(/\\/g, "/").toLowerCase();
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/**
 * Whether `child` is `parent` itself or lies under it, compared the way the platform's
 * filesystem compares paths (separators + case, see pathCompareKey). Use this instead of
 * `child.startsWith(parent + "/")`, which silently fails on Windows paths that mix `/` and
 * `\` (git always reports `/`, Node's path APIs return `\`). Empty inputs never match.
 */
export function pathIsWithin(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = pathCompareKey(parent, platform);
  const b = pathCompareKey(child, platform);
  if (!a || !b) return false;
  if (b === a) return true;
  return b.startsWith(a.endsWith("/") ? a : a + "/");
}

/** pi agent directory (sessions, credentials, settings). */
export function agentDir(env: DirEnv = process.env, home: string = homedir()): string {
  const configured = env.PI_CODING_AGENT_DIR;
  return configured ? normalizeUserPath(configured, home) : join(home, ".pi", "agent");
}

/** `~/.pi` — the parent every default directory lives under. */
export function piRoot(home: string = homedir()): string {
  return join(home, ".pi");
}

/** Dev directory suffix: `web-dev`, or `web-<PI_WEB_DEV_DIR>` for side-by-side dev instances. */
export function devRootSuffix(env: DirEnv = process.env): string {
  const tag = nonEmpty(env.PI_WEB_DEV_DIR);
  return tag ? `web-${tag}` : "web-dev";
}

/** Active web root: `~/.pi/web` in production, `~/.pi/<devSuffix>` when PI_WEB_DEV_DIST=1. */
export function webRoot(env: DirEnv = process.env, home: string = homedir()): string {
  return env.PI_WEB_DEV_DIST === "1"
    ? join(home, ".pi", devRootSuffix(env))
    : join(home, ".pi", "web");
}

/** The production web root (`~/.pi/web`), independent of PI_WEB_DEV_DIST. */
export function prodWebRoot(home: string = homedir()): string {
  return join(home, ".pi", "web");
}

/** The dev root regardless of PI_WEB_DEV_DIST (deploy tools write both layers). */
export function devWebRoot(env: DirEnv = process.env, home: string = homedir()): string {
  return join(home, ".pi", devRootSuffix(env));
}

/** Deployed extension layer. */
export function extensionsRoot(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.PI_WEB_EXTENSIONS_DIR) ?? join(webRoot(env, home), "extensions");
}

/** Host and extension runtime data root (each extension owns `<dataRoot>/<id>/{config,state,cache}`). */
export function dataRoot(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.PI_WEB_DATA_DIR) ?? join(webRoot(env, home), "data");
}

/** jiti transpile cache (safe to delete wholesale). */
export function jitiCacheDir(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.PI_WEB_JITI_CACHE_DIR) ?? join(webRoot(env, home), ".cache", "jiti");
}

/** Program directory of the installed package (fallback: current working directory). */
export function pkgDir(env: DirEnv = process.env): string {
  return nonEmpty(env.PI_WEB_PKG_DIR) ?? process.cwd();
}

/** Extensions shipped inside the package (lowest-priority layer). */
export function bundledExtensionsRoot(env: DirEnv = process.env): string {
  return nonEmpty(env.PI_WEB_BUNDLED_EXTENSIONS_DIR) ?? join(pkgDir(env), "extensions");
}

/**
 * Extra extension roots (middle tier), comma-separated in
 * PI_WEB_EXTRA_EXTENSIONS_DIRS. Listing order is priority; duplicates are
 * deduplicated after resolve; known limitation: commas cannot be escaped.
 */
export function extraExtensionsRoots(env: DirEnv = process.env): string[] {
  const raw = env.PI_WEB_EXTRA_EXTENSIONS_DIRS ?? "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const resolved = resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/**
 * Root whose node_modules is the shared dependency root (the reconcile marker lives
 * under it). Mirrors lib/ext/bundled-reconcile.ts and bin/bundled-extensions-reconcile.js:
 * PI_WEB_EXTENSIONS_ROOT → its parent; PI_WEB_EXTENSIONS_DIR → its parent; else webRoot.
 */
export function reconcileRoot(env: DirEnv = process.env, home: string = homedir()): string {
  const layout = nonEmpty(env.PI_WEB_EXTENSIONS_ROOT);
  if (layout) return resolve(layout, "..");
  const explicit = nonEmpty(env.PI_WEB_EXTENSIONS_DIR);
  if (explicit) return resolve(explicit, "..");
  return webRoot(env, home);
}

/**
 * Standalone bridge data directory (message/session store, pair file relay).
 * AITI_BRIDGE_DATA_DIR wins; otherwise it follows the pi-web data root, so setting
 * PI_WEB_DATA_DIR isolates the bridge together with the host; the last resort keeps
 * the historical `~/.pi/aiti-bridge`.
 */
export function bridgeDataDir(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.AITI_BRIDGE_DATA_DIR) ?? join(dataRoot(env, home), "aiti-bridge");
}

/** Trash root for deleted sessions (PI_WEB_TRASH_DIR > $XDG_DATA_HOME/Trash > ~/.local/share/Trash). */
export function trashRoot(env: DirEnv = process.env, home: string = homedir()): string {
  const explicit = nonEmpty(env.PI_WEB_TRASH_DIR);
  if (explicit) return explicit;
  const xdg = nonEmpty(env.XDG_DATA_HOME);
  return xdg ? join(xdg, "Trash") : join(home, ".local", "share", "Trash");
}

/** Per-extension data directories (mirrors ctx.configDir / stateDir / cacheDir). */
export function extDir(id: string, env: DirEnv = process.env, home: string = homedir()): {
  config: string;
  state: string;
  cache: string;
} {
  const root = join(dataRoot(env, home), id);
  return { config: join(root, "config"), state: join(root, "state"), cache: join(root, "cache") };
}

/** pi model registry path (PI_MODELS_JSON > PI_MODELS_CONFIG_PATH > <agentDir>/models.json). */
export function modelsJsonPath(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.PI_MODELS_JSON) ?? nonEmpty(env.PI_MODELS_CONFIG_PATH) ?? join(agentDir(env, home), "models.json");
}

/** TUI bridge registry (live session → socket map). */
export function bridgeRegistryPath(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.PI_BRIDGE_REGISTRY) ?? join(agentDir(env, home), "bridge-registry.json");
}

/** agent-starter state directory. */
export function agentStarterDir(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.PI_AGENT_STARTER_DIR) ?? join(agentDir(env, home), "agent-starter");
}

/** External-agent per-session model state. */
export function extModelStateDir(env: DirEnv = process.env, home: string = homedir()): string {
  return nonEmpty(env.EXT_MODEL_STATE_DIR) ?? join(agentDir(env, home), "ext-agents");
}
