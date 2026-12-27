/**
 * aiti-extman pi-plugins -- declare the pi plugins an installed pi-web extension needs
 * in pi's own package list.
 *
 * An extension's package.json may declare:
 *   "piWeb": { "piPlugins": ["@aiti-ai/pi-subagents@^0.90.0-aiti.9"] }
 *
 * On a shared-deps reconcile (install/remove/ops/deploy) and when an extension is
 * enabled, every declaration is written into <agentDir>/settings.json "packages" as
 * npm:<pkg>@<spec>. pi itself installs and reconciles them on session start, so the pi
 * TUI, Pi Web sessions and spawned pi CLI sessions share one install.
 *
 * Rules:
 *   - an existing entry for the same package -- an npm source, or a local file/folder
 *     entry whose package.json names it -- is never duplicated;
 *   - an npm entry follows the declaration upward, never downward;
 *   - a local entry is the user's dev copy: left untouched;
 *   - failures are swallowed: declaring plugins never breaks a reconcile.
 */
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { agentDir as defaultAgentDir } from "@aiti-ai/ext-shared/paths";

export interface PiPluginDeclaration {
  /** npm package name, e.g. "@aiti-ai/pi-subagents". */
  pkg: string;
  /** Version spec as declared by the extension, e.g. "^0.90.0-aiti.9". */
  spec: string;
  /** Owning extension directory name. */
  ext: string;
}

export interface PiPluginSyncResult {
  declarations: PiPluginDeclaration[];
  /** Entries written for the first time. */
  added: string[];
  /** Existing npm entries moved to the declared (higher) version. */
  updated: string[];
  /** Entries left alone (already current, newer, or a local copy). */
  kept: string[];
  changed: boolean;
  error?: string;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** `"@scope/pkg@^1.2.3"` -> `{ pkg: "@scope/pkg", spec: "^1.2.3" }`. */
export function parseDeclaration(item: string): { pkg: string; spec: string } | null {
  const at = item.lastIndexOf("@");
  if (at <= 0 || at === item.length - 1) return null;
  const pkg = item.slice(0, at);
  const spec = item.slice(at + 1);
  return pkg && spec ? { pkg, spec } : null;
}

function scanRoot(root: string, out: Map<string, PiPluginDeclaration>): void {
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((d) => !d.startsWith("."));
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(root, name);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const pkg = readJson(join(dir, "package.json"));
    const piWeb = pkg?.piWeb as { piPlugins?: unknown } | undefined;
    if (!piWeb || !Array.isArray(piWeb.piPlugins)) continue;
    const deps = (pkg?.dependencies ?? {}) as Record<string, unknown>;
    for (const item of piWeb.piPlugins) {
      if (typeof item !== "string") continue;
      const parsed = parseDeclaration(item);
      if (!parsed) continue;
      // When the extension also imports the plugin from the shared root, its own
      // dependency declaration is the single source of the version spec.
      const depSpec = typeof deps[parsed.pkg] === "string" ? (deps[parsed.pkg] as string) : null;
      out.set(parsed.pkg, { ...parsed, spec: depSpec ?? parsed.spec, ext: name });
    }
  }
}

/** Every pi plugin declared by the extension trees under `roots` (later roots win). */
export function collectPiPluginDeclarations(roots: string[]): PiPluginDeclaration[] {
  const out = new Map<string, PiPluginDeclaration>();
  for (const root of roots) scanRoot(root, out);
  return [...out.values()].sort((a, b) => a.pkg.localeCompare(b.pkg));
}

function versionParts(v: string): { nums: number[]; pre: string | null } {
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/);
  if (!m) return { nums: [0, 0, 0], pre: v };
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null };
}

function comparePre(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y) > 0 ? 1 : -1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/** dpkg-flavoured compare: the numeric core first, a pre-release below its release. */
export function compareVersions(a: string, b: string): number {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < 3; i++) {
    const d = pa.nums[i] - pb.nums[i];
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return comparePre(pa.pre, pb.pre);
}

/** Version carried by an npm entry (`npm:@scope/pkg@1.2.3`), null otherwise. */
export function npmEntryVersion(entry: string): string | null {
  if (!entry.startsWith("npm:")) return null;
  const spec = entry.slice(4);
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(at + 1) : null;
}

/** Package name an npm entry names (`npm:@scope/pkg@1.2.3` -> `@scope/pkg`). */
export function npmEntryName(entry: string): string | null {
  if (!entry.startsWith("npm:")) return null;
  const spec = entry.slice(4);
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

/** Package name a local file/folder entry names, read from its package.json. */
function localEntryName(entry: string, agentDirPath: string): string | null {
  const base = entry.startsWith("~") ? join(homedir(), entry.slice(1)) : entry;
  const dir = isAbsolute(base) ? base : join(agentDirPath, base);
  const pkg = readJson(join(dir, "package.json"));
  return typeof pkg?.name === "string" ? pkg.name : null;
}

/**
 * Writes every declared pi plugin into <agentDir>/settings.json "packages".
 * Idempotent; never throws (a broken settings file is reported in `error`).
 */
export function syncPiPluginDeclarations(options: {
  agentDir?: string;
  roots: string[];
} ): PiPluginSyncResult {
  const agentDirPath = options.agentDir ?? defaultAgentDir();
  const declarations = collectPiPluginDeclarations(options.roots);
  const result: PiPluginSyncResult = { declarations, added: [], updated: [], kept: [], changed: false };
  if (declarations.length === 0) return result;
  try {
    // Opt-out, same meaning the per-extension provisioners had: {"disabled": true}.
    if (readJson(join(agentDirPath, "pi-plugin-provision.json"))?.disabled === true) return result;
    const settingsFile = join(agentDirPath, "settings.json");
    const settings = (readJson(settingsFile) ?? {}) as Record<string, unknown>;
    const packages: unknown[] = Array.isArray(settings.packages) ? [...settings.packages] : [];
    let dirty = false;
    for (const decl of declarations) {
      const wanted = `npm:${decl.pkg}@${decl.spec}`;
      let index = -1;
      let existingName: string | null = null;
      for (let i = 0; i < packages.length; i++) {
        const entry = packages[i];
        if (typeof entry !== "string") continue;
        const name = npmEntryName(entry) ?? localEntryName(entry, agentDirPath);
        if (name === decl.pkg) {
          index = i;
          existingName = name;
          break;
        }
      }
      if (index === -1) {
        packages.push(wanted);
        result.added.push(wanted);
        dirty = true;
        continue;
      }
      const existing = packages[index] as string;
      const currentRaw = npmEntryVersion(existing);
      if (currentRaw === null) {
        // A local file/folder entry: the user's dev copy, never replaced.
        result.kept.push(`${existing} (local copy of ${existingName})`);
        continue;
      }
      if (existing === wanted) {
        result.kept.push(existing);
        continue;
      }
      const currentVersion = currentRaw.replace(/^[^0-9]*/, "");
      const wantedVersion = decl.spec.replace(/^[^0-9]*/, "");
      if (compareVersions(wantedVersion, currentVersion) > 0) {
        packages[index] = wanted;
        result.updated.push(`${existing} -> ${wanted}`);
        dirty = true;
      } else {
        result.kept.push(existing);
      }
    }
    if (dirty) {
      const tmp = `${settingsFile}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ ...settings, packages }, null, 2)}\n`);
      renameSync(tmp, settingsFile);
    }
    result.changed = dirty;
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
  }
  return result;
}
