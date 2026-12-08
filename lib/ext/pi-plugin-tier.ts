/**
 * pi-plugin tier — discovers Pi Web host extensions shipped inside installed pi
 * packages (docs/agents/pi-plugin-web-tier.md and docs/extensions.md).
 *
 * A pi package opts in with a top-level `piWeb` manifest in its package.json:
 *
 *   "piWeb": {
 *     "protocol": "1.0",
 *     "extensions": ["./web/index.ts"]
 *   }
 *
 * Discovery covers every pi plugin registration location (settings packages /
 * explicit extension paths / auto-discovered extension dirs / the pi-web
 * pi-plugins convention dirs / PI_WEB_PI_PLUGIN_DIRS). It is strictly read-only
 * and never executes extension code: the SDK package manager resolves installed
 * packages (missing ones are skipped, never installed), and only manifest
 * metadata is read here. TUI-only pi extensions are ignored.
 *
 * Candidate ids derive from the package name: our own `@aiti-ai/<name>`
 * packages drop that scope (`aiti-git-trace`), every other name is kept exactly
 * as declared (`@scope/thing` keeps its scope). Request paths resolve the
 * longest loaded id prefix, and data directories nest by id segment. A package
 * that ships several extensions, or whose id differs from its name, uses the
 * object form: `{ "id": "custom-id", "entry": "./web/custom.ts" }`.
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DefaultPackageManager, SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { getProjectTrustStatus } from "../project-trust.ts";
import { defaultAgentDir } from "../pi-agent-dir.ts";
import {
  parsePiWebManifest,
  readPackageJsonFile,
  readProtocolDeclaration,
} from "./pi-web-manifest.ts";

export type PiPluginLocationKind =
  | "project-package"
  | "user-package"
  | "project-extension-entry"
  | "user-extension-entry"
  | "project-auto-extensions"
  | "user-auto-extensions"
  | "cwd-pi-plugins"
  | "user-pi-plugins"
  | "env-root";

/** Priority order inside the tier (lower wins; the whole tier sits between dev and bundled). */
const KIND_ORDER: Record<PiPluginLocationKind, number> = {
  "project-package": 0,
  "user-package": 1,
  "project-extension-entry": 2,
  "user-extension-entry": 3,
  "project-auto-extensions": 4,
  "user-auto-extensions": 5,
  "cwd-pi-plugins": 6,
  "user-pi-plugins": 7,
  "env-root": 8,
};

export interface PiPluginCandidate {
  id: string;
  source: "pi-plugin";
  /** Code directory used for relative paths (client bundle, icons, assets) = entry's directory. */
  dir: string;
  /** Absolute entry file. */
  entry: string;
  /** Package root (package.json location). */
  packageRoot: string;
  packageName?: string;
  version?: string;
  /** Static protocol declaration: piWeb.protocol, falling back to aitiExtProtocol. */
  protocol?: string;
  /** Human-readable discovery location (shown by the extension manager). */
  location: string;
  locationKind: PiPluginLocationKind;
  /** Tier-internal priority (lower wins), used only for root-priority ties. */
  order: number;
}

export interface PiPluginDiagnostic {
  level: "warn" | "info";
  message: string;
  path?: string;
}

export interface PiPluginScanResult {
  enabled: boolean;
  candidates: PiPluginCandidate[];
  /** Scan sources actually consulted (package counts are per location kind, after package dedupe). */
  locations: Array<{ kind: PiPluginLocationKind; path: string; packages: number }>;
  diagnostics: PiPluginDiagnostic[];
}

export interface PiPluginScanOptions {
  enabled?: boolean;
  cwd?: string;
  agentDir?: string;
  /** Extra plugin roots (PI_WEB_PI_PLUGIN_DIRS); each holds `<pkg>/package.json` children. */
  extraRoots?: string[];
  /** Test hook: explicit package roots, bypassing settings/auto discovery. */
  packageRoots?: string[];
}

interface PackageRootRef {
  root: string;
  kind: PiPluginLocationKind;
  location: string;
  order: number;
}

interface PiPackageJson {
  name?: string;
  version?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when PI_WEB_PI_PLUGIN_TIER is not off (default on). */
export function piPluginTierEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.PI_WEB_PI_PLUGIN_TIER ?? "").trim().toLowerCase();
  return raw === "" || !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

function readPackageJson(root: string): PiPackageJson | null {
  const parsed = readPackageJsonFile(root);
  if (!isObject(parsed)) return null;
  return {
    name: typeof parsed.name === "string" ? parsed.name : undefined,
    version: typeof parsed.version === "string" ? parsed.version : undefined,
  };
}

/** Ascend from a resource file to the nearest package.json, never above stopAt. */
function findPackageRoot(fromFile: string, stopAt?: string): string | null {
  const stop = stopAt ? resolve(stopAt) : null;
  let dir = dirname(resolve(fromFile));
  for (;;) {
    if (stop && dir === stop) return null;
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    if (stop && !dir.startsWith(stop + sep)) return null;
    dir = parent;
  }
}

/** A settings package entry disabled via pi's "empty resource lists" form. */
function packageDisabled(settingsManager: SettingsManager, source: string, scope: "user" | "project"): boolean {
  let list: unknown[] = [];
  try {
    list = ((scope === "project" ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings()).packages ?? []) as unknown[];
  } catch {
    return false;
  }
  const entry = list.find((item) => (typeof item === "string" ? item : isObject(item) && typeof item.source === "string" ? item.source : null) === source);
  if (!isObject(entry)) return false;
  const empty = (value: unknown) => Array.isArray(value) && value.length === 0;
  return empty(entry.extensions) && empty(entry.skills) && empty(entry.prompts) && empty(entry.themes);
}

function listChildPackageRoots(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      if (!existsSync(join(dir, "package.json"))) continue;
    } catch {
      continue;
    }
    out.push(dir);
  }
  return out;
}

/**
 * Discover web-capable extensions across every pi plugin registration location.
 * Read-only: never installs, never imports extension code.
 */
export async function discoverPiPluginExtensions(options: PiPluginScanOptions = {}): Promise<PiPluginScanResult> {
  const enabled = options.enabled ?? piPluginTierEnabled();
  if (!enabled) return { enabled: false, candidates: [], locations: [], diagnostics: [] };

  const cwd = resolve(options.cwd ?? process.cwd());
  const agentDir = resolve(options.agentDir ?? safeAgentDir());
  const diagnostics: PiPluginDiagnostic[] = [];
  const refs = new Map<string, PackageRootRef>();

  const addPackageRoot = (root: string, kind: PiPluginLocationKind, location: string): void => {
    const abs = resolve(root);
    let real: string;
    try {
      if (!statSync(abs).isDirectory()) return;
      real = realpathSync(abs);
    } catch {
      return;
    }
    // First occurrence wins: sources are added in priority order.
    if (refs.has(real)) return;
    refs.set(real, { root: real, kind, location, order: KIND_ORDER[kind] });
  };

  // Explicit test hook: package roots only, no settings / auto-discovery.
  if (options.packageRoots?.length) {
    for (const root of options.packageRoots) addPackageRoot(root, "user-package", `explicit: ${root}`);
    return finish(refs, diagnostics);
  }

  let trusted = true;
  try {
    trusted = getProjectTrustStatus(cwd, agentDir).trusted;
  } catch (error) {
    diagnostics.push({ level: "warn", message: `project trust check failed: ${error instanceof Error ? error.message : String(error)}` });
  }

  let settingsManager: SettingsManager | null = null;
  try {
    settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
    const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });

    // 1) Configured packages (npm / git / local paths). Web-only packages (no pi
    //    extension resources at all) are only visible here.
    for (const pkg of packageManager.listConfiguredPackages()) {
      if (pkg.scope === "project" && !trusted) continue;
      if (!pkg.installedPath) continue;
      if (packageDisabled(settingsManager, pkg.source, pkg.scope)) continue;
      addPackageRoot(
        pkg.installedPath,
        pkg.scope === "project" ? "project-package" : "user-package",
        `${pkg.scope} package: ${pkg.source}`,
      );
    }

    // 2) Resolved resources: explicit `extensions[]` paths and auto-discovered
    //    extension dirs. Package-origin resources confirm package roots too.
    try {
      const resolved = await packageManager.resolve(async () => "skip");
      for (const resource of resolved.extensions) {
        const md = resource.metadata;
        if (md.scope === "project" && !trusted) continue;
        if (md.origin === "package") {
          const root = md.packageRoot ?? md.baseDir ?? findPackageRoot(resource.path, md.baseDir);
          if (root) {
            addPackageRoot(
              root,
              md.scope === "project" ? "project-package" : "user-package",
              `${md.scope} package: ${md.source}`,
            );
          }
          continue;
        }
        const stopAt = md.baseDir ?? (md.source === "auto"
          ? join(md.scope === "project" ? join(cwd, ".pi") : agentDir, "extensions")
          : undefined);
        const root = findPackageRoot(resource.path, stopAt);
        if (!root) continue;
        const kind: PiPluginLocationKind = md.source === "auto"
          ? md.scope === "project" ? "project-auto-extensions" : "user-auto-extensions"
          : md.scope === "project" ? "project-extension-entry" : "user-extension-entry";
        addPackageRoot(root, kind, `${kind}: ${md.baseDir ?? root}`);
      }
    } catch (error) {
      diagnostics.push({ level: "warn", message: `package resolution failed: ${error instanceof Error ? error.message : String(error)}` });
    }
  } catch (error) {
    diagnostics.push({ level: "warn", message: `pi settings resolution failed: ${error instanceof Error ? error.message : String(error)}` });
  }

  // 3) pi-plugins convention dirs (also scanned by lib/pi-plugins.ts for agent
  //    sessions) and the two auto-discovered extension dirs, enumerated directly so
  //    a package that only declares piWeb (no pi extension entry) still qualifies.
  for (const [root, kind] of [
    [join(cwd, ".pi", "extensions"), "project-auto-extensions"] as const,
    [join(agentDir, "extensions"), "user-auto-extensions"] as const,
  ]) {
    if (kind === "project-auto-extensions" && !trusted) continue;
    for (const pkgRoot of listChildPackageRoots(root)) addPackageRoot(pkgRoot, kind, `${kind}: ${root}`);
  }
  for (const [root, kind] of [
    [join(cwd, "pi-plugins"), "cwd-pi-plugins"] as const,
    [join(agentDir, "pi-plugins"), "user-pi-plugins"] as const,
  ]) {
    for (const pkgRoot of listChildPackageRoots(root)) addPackageRoot(pkgRoot, kind, `${kind}: ${root}`);
  }

  // 4) Extra roots from PI_WEB_PI_PLUGIN_DIRS (Docker / team layouts).
  const extraRoots = options.extraRoots ?? parseExtraRoots();
  for (const root of extraRoots) {
    const abs = resolve(root);
    if (!existsSync(abs)) {
      diagnostics.push({ level: "info", message: `PI_WEB_PI_PLUGIN_DIRS root does not exist: ${abs}` });
      continue;
    }
    for (const pkgRoot of listChildPackageRoots(abs)) addPackageRoot(pkgRoot, "env-root", `env root: ${abs}`);
  }

  return finish(refs, diagnostics);
}

function finish(refs: Map<string, PackageRootRef>, diagnostics: PiPluginDiagnostic[]): PiPluginScanResult {
  const candidates: PiPluginCandidate[] = [];
  const seenEntries = new Set<string>();
  const perKind = new Map<PiPluginLocationKind, { path: string; count: number }>();
  for (const ref of [...refs.values()].sort((a, b) => a.order - b.order || a.root.localeCompare(b.root))) {
    const pkg = readPackageJson(ref.root);
    if (!pkg) {
      diagnostics.push({ level: "warn", message: "package.json unreadable", path: ref.root });
      continue;
    }
    const raw = readPackageJsonFile(ref.root);
    const parsed = parsePiWebManifest(raw, ref.root);
    if (!parsed) continue;
    for (const message of parsed.diagnostics) {
      diagnostics.push({ level: "warn", message: `${pkg.name ?? ref.root}: ${message}`, path: ref.root });
    }
    if (parsed.entries.length === 0) continue;
    const existing = perKind.get(ref.kind);
    if (existing) existing.count += 1;
    else perKind.set(ref.kind, { path: ref.location, count: 1 });
    for (const entry of parsed.entries) {
      const key = `${ref.root}\0${entry.id}\0${entry.entry}`;
      if (seenEntries.has(key)) continue;
      seenEntries.add(key);
      candidates.push({
        id: entry.id,
        source: "pi-plugin",
        dir: entry.dir,
        entry: entry.entry,
        packageRoot: ref.root,
        packageName: pkg.name,
        version: pkg.version,
        protocol: parsed.protocol ?? readProtocolDeclaration(raw),
        location: ref.location,
        locationKind: ref.kind,
        order: ref.order,
      });
    }
  }
  candidates.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id) || a.entry.localeCompare(b.entry));
  const locations = [...perKind.entries()]
    .sort((a, b) => KIND_ORDER[a[0]] - KIND_ORDER[b[0]])
    .map(([kind, value]) => ({ kind, path: value.path, packages: value.count }));
  return { enabled: true, candidates, locations, diagnostics };
}

function safeAgentDir(): string {
  try {
    return getAgentDir();
  } catch {
    // pi's own resolution failed (no config dir it can use); fall back to the host resolver
    // so a PI_CODING_AGENT_DIR override still applies here.
    return defaultAgentDir();
  }
}

function parseExtraRoots(): string[] {
  const raw = process.env.PI_WEB_PI_PLUGIN_DIRS ?? "";
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

export { isValidExtensionId, parsePiWebManifest } from "./pi-web-manifest.ts";
export type { PiWebManifest, PiWebManifestEntry } from "./pi-web-manifest.ts";
