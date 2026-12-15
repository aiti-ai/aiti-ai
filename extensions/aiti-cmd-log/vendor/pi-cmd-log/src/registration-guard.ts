/**
 * registration-guard — load-time duplicate-registration guard for the pi-cmd-log plugin.
 *
 * pi can load the same plugin through more than one channel:
 *   ① settings.json `packages[]` — npm specs or local dirs, loaded via the package's
 *      own `package.json` → `pi.extensions` (the same package may even be listed twice,
 *      e.g. an npm pin plus a local dev checkout);
 *   ② the agent pi-plugins dir / bundled extra extension paths (`additionalExtensionPaths`).
 * Hitting two channels registers every hook and `cmd_log_list` twice: the bash call is
 * tee-wrapped twice and indexed twice, and pi reports `Tool "cmd_log_list" conflicts with …`.
 *
 * pi offers no load-time self-inspection: `pi.getAllTools()` is a throwing stub until the
 * runner binds (only `registerTool()` works while loading). The decision is therefore made
 * from the filesystem + settings, which is safe at any time:
 *
 *   authority 1: the first settings `packages` entry naming this plugin (settings order is
 *                the user's precedence order). Only that copy registers; every other copy
 *                stands down — regardless of which one pi loaded first.
 *   authority 2: no settings entry → a process-global marker picks the first copy that
 *                registers, so an unexplained duplicate (e.g. the same dir symlinked twice)
 *                still yields a single registration.
 *
 * This module is dependency-free (Node builtins only) and ships inside the published package.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Package names this plugin has been published/installed under. */
export const PI_PLUGIN_NAMES = new Set(["@aiti-ai/pi-cmd-log", "pi-cmd-log"]);

/** Set to 1 to load every copy anyway (debugging). */
export const GUARD_FORCE_ENV = "AITI_PLUGIN_DUP_FORCE";

const MARKER = Symbol.for("aiti-ai/pi-cmd-log#registration");

interface DuplicateOptions {
  selfUrl: string;
  settingsFiles?: string[];
  agentDir?: string;
  force?: boolean;
  env?: Record<string, string | undefined>;
}

export interface DuplicateCheckResult {
  standDown: boolean;
  selfDir: string;
  winner: string | null;
  reason: string | null;
}

type PluginMeta = Record<string, unknown> | null;

/** Default settings files pi reads: agent scope, then project scope. */
export function defaultSettingsFiles({ agentDir, cwd = process.cwd() }: { agentDir: string; cwd?: string }): string[] {
  return [join(agentDir, "settings.json"), join(cwd, ".pi", "settings.json")];
}

/** Resolve the pi agent dir the same way pi does (PI_CODING_AGENT_DIR wins, `~` expanded). */
export function defaultAgentDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR;
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/") || configured.startsWith("~\\")) return join(homedir(), configured.slice(2));
  return configured;
}

/** Strip the version suffix of an npm spec, keeping the leading scope `@`. */
export function npmSpecName(source: string): string {
  return source.slice("npm:".length).replace(/@[^@/]+$/, "");
}

function readJsonSafe(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Walk up from a file until the plugin's own package.json (max a few levels; src/ only). */
export function resolvePluginRoot(fromPath: string): { dir: string; meta: PluginMeta } {
  let dir = dirname(fromPath);
  for (let i = 0; i < 4; i++) {
    const meta = readJsonSafe(join(dir, "package.json"));
    if (meta && PI_PLUGIN_NAMES.has(String(meta.name))) return { dir, meta };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { dir: dirname(fromPath), meta: null };
}

/**
 * Find the settings-level registration of this plugin.
 * Stale entries (path gone / npm package not installed) are ignored so a dead settings
 * entry cannot disable every copy.
 */
export function findPluginEntry({
  settingsFiles,
  agentDir = defaultAgentDir(),
}: { settingsFiles?: string[]; agentDir?: string } = {}): { source: string; dir: string | null; settingsFile: string } | null {
  for (const settingsFile of settingsFiles || []) {
    const packages = readJsonSafe(settingsFile)?.packages;
    if (!Array.isArray(packages)) continue;
    for (const item of packages) {
      const source = typeof item === "string" ? item : (item as { source?: unknown } | null)?.source;
      if (typeof source !== "string" || !source) continue;
      if (source.startsWith("npm:")) {
        const name = npmSpecName(source);
        if (!PI_PLUGIN_NAMES.has(name)) continue;
        if (!existsSync(join(agentDir, "npm", "node_modules", name, "package.json"))) continue;
        return { source, dir: null, settingsFile };
      }
      // Relative entries are ambiguous: resolve next to the settings file, then against
      // its parent (project root for <root>/.pi/settings.json), then against cwd.
      const candidates = [...new Set([
        resolve(dirname(settingsFile), source),
        resolve(dirname(dirname(settingsFile)), source),
        resolve(source),
      ])];
      for (const dir of candidates) {
        if (!existsSync(join(dir, "package.json"))) continue;
        if (!PI_PLUGIN_NAMES.has(String(readJsonSafe(join(dir, "package.json"))?.name))) continue;
        return { source, dir, settingsFile };
      }
    }
  }
  return null;
}

function isNpmInstalledCopy(dir: string, agentDir: string): boolean {
  const root = join(agentDir, "npm", "node_modules");
  return (dir + sep).startsWith(realpathOrSelf(root) + sep) || (dir + sep).startsWith(root + sep);
}

/**
 * Decide whether this loaded copy must stand down because another copy is authoritative.
 */
export function checkDuplicateRegistration(opts: DuplicateOptions): DuplicateCheckResult {
  const env = opts.env || process.env;
  const agentDir = opts.agentDir || defaultAgentDir(env);
  const self = resolvePluginRoot(fileURLToPath(opts.selfUrl));
  const selfDir = realpathOrSelf(self.dir);
  const settingsFiles = opts.settingsFiles || defaultSettingsFiles({ agentDir, cwd: process.cwd() });
  const force = opts.force === true || env[GUARD_FORCE_ENV] === "1";
  const result: DuplicateCheckResult = { standDown: false, selfDir, winner: null, reason: null };

  if (force) {
    (globalThis as Record<symbol, unknown>)[MARKER] = { dir: selfDir };
    return result;
  }

  const entry = findPluginEntry({ settingsFiles, agentDir });
  // Settings authority only applies to a copy we can identify as this plugin's package
  // (package.json name match). A copy without that manifest falls through to the process
  // marker below: blocking it on a package entry could leave the session with no plugin.
  if (entry && self.meta) {
    if (entry.dir) {
      const winnerDir = realpathOrSelf(entry.dir);
      result.winner = winnerDir;
      if (winnerDir !== selfDir) {
        result.standDown = true;
        result.reason = `another copy is registered as the pi package (${winnerDir})`;
      }
    } else {
      result.winner = entry.source;
      if (!isNpmInstalledCopy(selfDir, agentDir)) {
        result.standDown = true;
        result.reason = `the plugin is installed from npm (${entry.source}); this copy is not that install`;
      }
    }
    if (result.standDown) return result;
  }

  // Whatever happens above, only one copy may claim the process marker: a second copy that
  // slipped through resolves to "already registered" instead of colliding tool names.
  const occupant = (globalThis as Record<symbol, { dir?: string } | undefined>)[MARKER];
  if (occupant?.dir && occupant.dir !== selfDir && existsSync(occupant.dir)) {
    result.standDown = true;
    result.winner = occupant.dir;
    result.reason = `the plugin is already loaded from ${occupant.dir}`;
    return result;
  }
  (globalThis as Record<symbol, unknown>)[MARKER] = { dir: selfDir };
  return result;
}
