/**
 * piWeb manifest — the single identification mechanism for Pi Web host
 * extensions. A package declares its web entries in package.json:
 *
 *   "piWeb": {
 *     "protocol": "1.0",
 *     "extensions": ["./web/index.ts"]
 *   }
 *
 * Entry forms:
 *   - string: the id derives from the package name. Our own `@aiti-ai/<name>`
 *     packages drop the scope (`aiti-git-trace`), every other name is kept
 *     exactly as declared (`@scope/thing` keeps its scope);
 *   - object `{ id, entry }`: explicit id (multiple extensions per package, or a
 *     package whose id differs from its name).
 *
 * The same manifest is read from every source (deployed extension dirs, the
 * repo/bundled tier, installed pi packages), so a package is identified the same
 * way wherever it comes from. This module is read-only and imports no extension
 * code.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const ENTRY_NAMES = ["index.ts", "index.mjs", "index.js", "index.cjs"];
const ENTRY_FILE_RE = /\.(ts|mts|mjs|js|cjs)$/;
/** One npm-style path segment (no "..", no leading dot, no separators). */
const ID_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;
/** Our own npm scope: ids drop it so package name and deployed directory name agree. */
export const OWN_NPM_SCOPE = "@aiti-ai/";

export interface PiWebKeybindingDeclaration {
  command: string;
  key?: string;
  mac?: string;
  win?: string;
  linux?: string;
  when?: string;
  repeat?: boolean;
  title?: string;
}

export interface PiWebManifestEntry {
  id: string;
  /** Absolute entry file. */
  entry: string;
  /** Entry's directory (extension code dir). */
  dir: string;
}

export interface PiWebManifest {
  protocol?: string;
  entries: PiWebManifestEntry[];
  diagnostics: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Id a string-form entry derives from its package name: `@aiti-ai/<name>` drops
 * the scope, anything else is used verbatim. Empty when the name is malformed.
 */
export function derivePackageExtensionId(name: unknown): string {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith(OWN_NPM_SCOPE)) {
    const rest = trimmed.slice(OWN_NPM_SCOPE.length);
    return rest && !rest.includes("/") ? rest : "";
  }
  return trimmed;
}

/** Ids become URL and data-directory segments: each segment is validated, traversal refused. */
export function isValidExtensionId(id: string): boolean {
  if (!id || id.length > 214) return false;
  const parts = id.split("/");
  if (parts.length > 2) return false;
  let name = id;
  if (id.startsWith("@")) {
    if (parts.length !== 2) return false;
    const scope = parts[0].slice(1);
    if (!ID_SEGMENT_RE.test(scope) || scope === "_shared" || scope === "node_modules") return false;
    name = parts[1];
  } else if (parts.length !== 1) {
    return false;
  }
  return ID_SEGMENT_RE.test(name) && name !== "_shared" && name !== "node_modules" && name !== "." && name !== "..";
}

function resolveEntryFile(root: string, entry: string): { file: string; dir: string } | "outside" | null {
  const abs = resolve(root, entry);
  if (abs !== root && !abs.startsWith(root + sep)) return "outside";
  let file = abs;
  try {
    const st = statSync(abs);
    if (st.isDirectory()) {
      file = "";
      for (const name of ENTRY_NAMES) {
        const candidate = join(abs, name);
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          file = candidate;
          break;
        }
      }
      if (!file) return null;
    } else if (!st.isFile() || !ENTRY_FILE_RE.test(abs)) {
      return null;
    }
    // Symlinks may point outside the package: containment is checked again on the
    // real path so a manifest can never address host files.
    const realRoot = realpathSync(root);
    const realFile = realpathSync(file);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) return "outside";
    return { file: realFile, dir: dirname(realFile) };
  } catch {
    return null;
  }
}

/**
 * Parse one package.json's `piWeb` manifest. Returns null when the package does
 * not declare `piWeb`. Malformed declarations return entries: [] plus
 * diagnostics, never a throw.
 */
export function parsePiWebManifest(pkg: unknown, packageRoot: string): PiWebManifest | null {
  if (!isObject(pkg) || pkg.piWeb === undefined) return null;
  const diagnostics: string[] = [];
  const raw = pkg.piWeb;
  if (!isObject(raw)) return { entries: [], diagnostics: ["piWeb must be an object"] };
  const protocol = typeof raw.protocol === "string" && raw.protocol.trim()
    ? raw.protocol.trim()
    : typeof pkg.aitiExtProtocol === "string" && pkg.aitiExtProtocol.trim()
      ? pkg.aitiExtProtocol.trim()
      : undefined;
  const list = raw.extensions;
  if (!Array.isArray(list) || list.length === 0) {
    return { protocol, entries: [], diagnostics: ["piWeb.extensions must be a non-empty array"] };
  }
  const packageId = derivePackageExtensionId(pkg.name);
  const root = resolve(packageRoot);
  const entries: PiWebManifestEntry[] = [];
  const seenIds = new Set<string>();
  for (const [index, item] of list.entries()) {
    let id = "";
    let entry = "";
    if (typeof item === "string") {
      id = packageId;
      entry = item;
      if (!packageId) {
        diagnostics.push(`piWeb.extensions[${index}]: string form needs a package name to derive the extension id`);
        continue;
      }
    } else if (isObject(item) && typeof item.id === "string" && typeof item.entry === "string") {
      id = item.id.trim();
      entry = item.entry;
    } else {
      diagnostics.push(`piWeb.extensions[${index}]: expected a path or { id, entry }`);
      continue;
    }
    if (!isValidExtensionId(id)) {
      diagnostics.push(`piWeb.extensions[${index}]: invalid extension id "${id}"`);
      continue;
    }
    if (seenIds.has(id)) {
      diagnostics.push(`piWeb.extensions[${index}]: duplicate extension id "${id}"`);
      continue;
    }
    const resolved = resolveEntryFile(root, entry);
    if (resolved === "outside") {
      diagnostics.push(`piWeb.extensions[${index}]: entry escapes the package root: ${entry}`);
      continue;
    }
    if (!resolved) {
      diagnostics.push(`piWeb.extensions[${index}]: entry not found or unsupported: ${entry}`);
      continue;
    }
    seenIds.add(id);
    entries.push({ id, entry: resolved.file, dir: resolved.dir });
  }
  return { protocol, entries, diagnostics };
}

/**
 * Validates `piWeb.keybindings` (or an entry's `keybindings` export). Every
 * problem is a diagnostic plus a skipped entry — a typo in one shortcut must
 * never cost the whole extension. The chord grammar itself is checked on the
 * client (one implementation, shared with the editor and the dispatcher); here
 * only the shape is enforced.
 */
export function parseKeybindingDeclarations(input: unknown): { bindings: PiWebKeybindingDeclaration[]; diagnostics: string[] } {
  const diagnostics: string[] = [];
  if (input === undefined || input === null) return { bindings: [], diagnostics };
  if (!Array.isArray(input)) {
    diagnostics.push("keybindings must be an array");
    return { bindings: [], diagnostics };
  }
  const bindings: PiWebKeybindingDeclaration[] = [];
  for (const [index, raw] of input.entries()) {
    if (!isObject(raw)) {
      diagnostics.push(`keybindings[${index}]: expected an object`);
      continue;
    }
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command) {
      diagnostics.push(`keybindings[${index}]: command is required`);
      continue;
    }
    const chords: Record<"key" | "mac" | "win" | "linux", string | undefined> = {
      key: typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : undefined,
      mac: typeof raw.mac === "string" && raw.mac.trim() ? raw.mac.trim() : undefined,
      win: typeof raw.win === "string" && raw.win.trim() ? raw.win.trim() : undefined,
      linux: typeof raw.linux === "string" && raw.linux.trim() ? raw.linux.trim() : undefined,
    };
    if (!chords.key && !chords.mac && !chords.win && !chords.linux) {
      diagnostics.push(`keybindings[${index}] (${command}): at least one of key/mac/win/linux is required`);
      continue;
    }
    if (raw.when !== undefined && typeof raw.when !== "string") {
      diagnostics.push(`keybindings[${index}] (${command}): when must be a string`);
      continue;
    }
    bindings.push({
      command,
      ...(chords.key ? { key: chords.key } : {}),
      ...(chords.mac ? { mac: chords.mac } : {}),
      ...(chords.win ? { win: chords.win } : {}),
      ...(chords.linux ? { linux: chords.linux } : {}),
      ...(typeof raw.when === "string" && raw.when.trim() ? { when: raw.when.trim() } : {}),
      ...(raw.repeat === true ? { repeat: true } : {}),
      ...(typeof raw.title === "string" && raw.title.trim() ? { title: raw.title.trim() } : {}),
    });
  }
  return { bindings, diagnostics };
}

/** Read `<packageRoot>/package.json` (null when missing/unreadable). */
export function readPackageJsonFile(packageRoot: string): unknown | null {
  try {
    return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** Convenience: read and parse the manifest of one package root. */
export function readPiWebManifest(packageRoot: string): PiWebManifest | null {
  const pkg = readPackageJsonFile(packageRoot);
  if (pkg === null) return null;
  return parsePiWebManifest(pkg, packageRoot);
}

/** Protocol declaration: piWeb.protocol first, legacy aitiExtProtocol as fallback. */
export function readProtocolDeclaration(pkg: unknown): string | undefined {
  if (!isObject(pkg)) return undefined;
  const web = pkg.piWeb;
  if (isObject(web) && typeof web.protocol === "string" && web.protocol.trim()) return web.protocol.trim();
  return typeof pkg.aitiExtProtocol === "string" && pkg.aitiExtProtocol.trim() ? pkg.aitiExtProtocol.trim() : undefined;
}
