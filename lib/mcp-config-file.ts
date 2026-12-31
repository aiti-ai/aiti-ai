import { lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { McpExposure } from "@earendil-works/pi-coding-agent";
import type { McpBackend } from "./api-types.ts";
import lockfile from "proper-lockfile";
import { writeFileExactModeAtomicSync } from "./atomic-file.ts";
import { serializeByKey } from "./key-serializer.ts";
import {
  globalMcpConfigPath,
  isMcpOverrideEntry,
  jsonErrorMessage,
  locateProjectBackendConfig,
  PROJECT_MCP_CONFIG_MAX_BYTES,
  projectBackendConfigCreatePath,
  readResolvedConfigFile,
} from "./mcp-config-read.ts";
import { isAdapterBackend, mcpBackendGlobalPath } from "./mcp-backend.ts";
import { errorCode, errorMessage } from "./errors.ts";
import { isRecord } from "./is-record.ts";
import { parseMcpJsonc, stripMcpJsoncComments } from "./mcp-jsonc.ts";

// Pi Web's `mcp.json` writer (ADR 0006, "Writes"). The SDK's editors
// (`dist/extensions/mcp/config.js` add/update/removeMcpServerConfig, which the
// internals adapter loads) are the semantics this mirrors byte for byte: the
// file is parsed, the edit applied to the parsed object, and the whole document
// written back with the indentation of its first indented line ("  " when
// none) and always a trailing newline; `enabled: true` and `exposure:
// "codemode"` delete their key (except in a project override, which keeps
// them), and every key Pi Web does not know is kept.
// What the SDK lacks and this adds: a lock (proper-lockfile, plus an
// in-process queue so Pi Web's own writes never wait on each other's lock), an
// atomic write (a temporary file in the real directory, renamed over the real
// path, so a symbolic link stays a link), the mode (0600 for the global file,
// which may hold literal secrets; the project file, often committed, keeps
// its mode, 0644 when new), and a typed refusal that leaves a file it cannot
// parse untouched. The pi CLI writes without a lock, so the lock serializes
// Pi Web's writers only. `lib/mcp-config-file.test.mjs` pins the bytes against
// the SDK's own editors.

/** Which file to write: the global `mcp.json`, or a project's `.pi/mcp.json` under the link rule. */
export type McpConfigFileTarget =
  | { scope: "global"; agentDir: string; backend?: McpBackend; homeDir?: string }
  | { scope: "project"; cwd: string; allowedRoots: Set<string>; backend?: McpBackend };

/** The SDK's server patch: `enabled: true` and `exposure: "codemode"` remove their key, except in a project override. */
export interface McpServerConfigPatch {
  enabled?: boolean;
  exposure?: McpExposure;
  /** Per-tool model-visibility filter honored by pi-mcp-adapter (`isToolAllowed` at registration).
   *  `[]`/null removes the key (no exclusions); names are matched against the adapter's tool names. */
  excludeTools?: string[] | null;
}

export type McpConfigWriteReason =
  /** The file is not JSON; it was left as it is. */
  | "unparsable"
  /** Not an object with an `mcpServers` object; left as it is. */
  | "invalid-shape"
  /** The file does not define the server (anymore). */
  | "server-missing"
  /** The file already defines a server of that name. */
  | "name-taken"
  /** A project file that is a symbolic link to nothing. */
  | "link-dangling"
  /** A project file whose real path is outside the folders Pi Web may read. */
  | "link-outside"
  /** Not a regular file. */
  | "not-a-file"
  /** A project file larger than 1 MiB. */
  | "too-large"
  /** Another process held the lock for longer than the writer waits. */
  | "locked"
  | "unreadable";

const WRITE_ERROR_BRAND: unique symbol = Symbol.for("pi-web:mcp-config-write-error");

/** A refused write: nothing was written. `path` is the configured path, as the panel shows it. */
export class McpConfigWriteError extends Error {
  readonly [WRITE_ERROR_BRAND] = true;
  readonly reason: McpConfigWriteReason;
  readonly path: string;
  readonly serverName?: string;

  constructor(reason: McpConfigWriteReason, path: string, message: string, serverName?: string) {
    super(message);
    this.name = "McpConfigWriteError";
    this.reason = reason;
    this.path = path;
    if (serverName !== undefined) this.serverName = serverName;
  }
}

/** Tells a refused write by its brand, so a second copy of this module (hot reload, a test loader) still counts. */
export function isMcpConfigWriteError(error: unknown): error is McpConfigWriteError {
  return typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[WRITE_ERROR_BRAND] === true;
}

// ---------------------------------------------------------------------------
// The SDK's edit semantics, on a parsed document
// ---------------------------------------------------------------------------

/**
 * The entry a file defines under `name`: an own property only, so a server
 * named `__proto__` (or `constructor`) is never read off Object.prototype and
 * a patch can never write to it.
 */
export function ownServerEntry(servers: Record<string, unknown> | undefined, name: string): unknown {
  return servers !== undefined && Object.hasOwn(servers, name) ? servers[name] : undefined;
}

/** Sets an own enumerable property, as JSON.parse does, so `__proto__` is a key like any other. */
function defineEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * The SDK's `updateMcpServerConfig()` patch on one entry, in place: `enabled:
 * true` deletes the key and `false` sets it, `exposure: "codemode"` deletes
 * the key and any other sets it. An override (`isMcpOverrideEntry()`) keeps
 * the defaults written, since they replace the global server's values.
 * Returns whether the entry changed; one that already says what the patch
 * says is left alone, so its file is not rewritten.
 */
export function patchMcpServerEntry(
  entry: Record<string, unknown>,
  patch: McpServerConfigPatch,
  backend: McpBackend = "pi",
): boolean {
  if (isAdapterBackend(backend)) {
    let changed = false;
    if (patch.enabled !== undefined) {
      if (patch.enabled) {
        // Explicit false overrides a lower layer's disabled: true (adapter
        // merges fields across sources; deleting the key would inherit it).
        if (entry.disabled !== false) {
          defineEntry(entry, "disabled", false);
          changed = true;
        }
      } else if (entry.disabled !== true) {
        defineEntry(entry, "disabled", true);
        changed = true;
      }
    }
    if (patch.exposure !== undefined) {
      if (patch.exposure === "hidden") {
        if (entry.disabled !== true) {
          defineEntry(entry, "disabled", true);
          changed = true;
        }
      } else {
        const desired: unknown = patch.exposure === "direct" ? true : patch.exposure === "deferred" ? "search" : undefined;
        if (desired === undefined) {
          if (Object.hasOwn(entry, "directTools")) {
            delete entry.directTools;
            changed = true;
          }
        } else if (JSON.stringify(entry.directTools) !== JSON.stringify(desired)) {
          defineEntry(entry, "directTools", desired);
          changed = true;
        }
      }
    }
    if (patch.excludeTools !== undefined) {
      const list = Array.isArray(patch.excludeTools)
        ? [...new Set(patch.excludeTools.map((t) => String(t).trim()).filter(Boolean))]
        : [];
      const current = Array.isArray(entry.excludeTools) ? entry.excludeTools.map(String) : undefined;
      const same = current && current.length === list.length && list.every((t, i) => current[i] === t);
      if (list.length === 0) {
        if (Object.hasOwn(entry, "excludeTools")) {
          delete entry.excludeTools;
          changed = true;
        }
      } else if (!same) {
        defineEntry(entry, "excludeTools", list);
        changed = true;
      }
    }
    return changed;
  }
  const keepDefaults = isMcpOverrideEntry(entry);
  let changed = false;
  if (patch.enabled !== undefined) {
    if (patch.enabled && !keepDefaults) {
      if (Object.hasOwn(entry, "enabled")) {
        delete entry.enabled;
        changed = true;
      }
    } else if (entry.enabled !== patch.enabled) {
      defineEntry(entry, "enabled", patch.enabled);
      changed = true;
    }
  }
  if (patch.exposure !== undefined) {
    if (patch.exposure === "codemode" && !keepDefaults) {
      if (Object.hasOwn(entry, "exposure")) {
        delete entry.exposure;
        changed = true;
      }
    } else if (entry.exposure !== patch.exposure) {
      defineEntry(entry, "exposure", patch.exposure);
      changed = true;
    }
  }
  if (patch.excludeTools !== undefined) {
    const list = Array.isArray(patch.excludeTools)
      ? [...new Set(patch.excludeTools.map((t) => String(t).trim()).filter(Boolean))]
      : [];
    const current = Array.isArray(entry.excludeTools) ? entry.excludeTools.map(String) : undefined;
    const same = current && current.length === list.length && list.every((t, i) => current[i] === t);
    if (list.length === 0 && !keepDefaults) {
      if (Object.hasOwn(entry, "excludeTools")) {
        delete entry.excludeTools;
        changed = true;
      }
    } else if (!same) {
      defineEntry(entry, "excludeTools", list);
      changed = true;
    }
  }
  return changed;
}

/**
 * Puts `entry` under `name` in the document's `mcpServers`, creating that
 * object when the file has none, as the SDK's `addMcpServerConfig()` does
 * (appended last), or at `index` among the entries, where a removal took it
 * from. The object is rebuilt in place, so its position in the file stays.
 */
export function insertMcpServerEntry(
  document: Record<string, unknown>,
  name: string,
  entry: unknown,
  index?: number,
  serversKey: "mcpServers" | "mcp-servers" = "mcpServers",
): void {
  const servers = isRecord(document[serversKey]) ? document[serversKey] as Record<string, unknown> : undefined;
  if (!servers) {
    defineEntry(document, serversKey, Object.defineProperty({}, name, { value: entry, enumerable: true, writable: true, configurable: true }));
    return;
  }
  const entries = Object.entries(servers);
  if (index === undefined || index >= entries.length) {
    defineEntry(servers, name, entry);
    return;
  }
  entries.splice(Math.max(0, index), 0, [name, entry]);
  for (const key of Object.keys(servers)) delete servers[key];
  for (const [key, value] of entries) defineEntry(servers, key, value);
}

/** The SDK's output for a document read from `originalText`: its first indentation, then a newline. */
export function serializeMcpConfig(document: Record<string, unknown>, originalText: string | undefined): string {
  const indent = (originalText && /^([ \t]+)\S/m.exec(originalText)?.[1]) || "  ";
  return `${JSON.stringify(document, null, indent)}\n`;
}

/**
 * The document the SDK's editors read: `{}` for a missing file, else the
 * parsed text, which must be an object whose `mcpServers` is an object when
 * present. A syntax error never quotes the file (`jsonErrorMessage()`), which
 * may hold secrets.
 */
export function parseMcpConfigDocument(text: string | undefined, path: string, backend: McpBackend = "pi"): Record<string, unknown> {
  let parsed: unknown;
  if (isAdapterBackend(backend)) {
    try {
      parsed = text === undefined ? {} : parseMcpJsonc(text);
    } catch (error) {
      throw new McpConfigWriteError("unparsable", path, `${path}: ${jsonErrorMessage(error, stripMcpJsoncComments(text ?? ""))}`);
    }
    if (!isRecord(parsed)) {
      throw new McpConfigWriteError("invalid-shape", path, `${path}: expected an object with an "mcpServers" object`);
    }
    const serverValue = parsed.mcpServers !== undefined ? parsed.mcpServers : parsed["mcp-servers"];
    if (serverValue !== undefined && !isRecord(serverValue)) {
      throw new McpConfigWriteError("invalid-shape", path, `${path}: expected an object with an "mcpServers" object`);
    }
    return parsed;
  }
  try {
    parsed = text === undefined ? {} : JSON.parse(text);
  } catch (error) {
    throw new McpConfigWriteError("unparsable", path, `${path}: ${jsonErrorMessage(error, text ?? "")}`);
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    throw new McpConfigWriteError("invalid-shape", path, `${path}: expected an object with an "mcpServers" object`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Where a file is written
// ---------------------------------------------------------------------------

interface ResolvedTarget {
  /** The configured path: `<agent-dir>/mcp.json` or `<cwd>/.pi/mcp.json`. */
  path: string;
  /** Where the bytes go: the configured path with every link resolved. */
  realPath: string;
  /** The largest file read; the project file comes from a repository. */
  maxBytes?: number;
  /** The file's mode after a write, given the mode it had (undefined when new). */
  mode: (existing: number | undefined) => number;
  /** Mode for a folder the writer creates on the way. */
  dirMode?: number;
}

const MAX_LINK_HOPS = 40;

/**
 * The global file is the user's own: a link is followed wherever it leads,
 * and so is a dangling one, by hand, to the file it names, which the write
 * then creates. A missing file is created in the agent directory.
 */
function resolveGlobalTarget(agentDir: string, backend: McpBackend = "pi", homeDir?: string): ResolvedTarget {
  const path = backend === "pi" ? globalMcpConfigPath(agentDir) : mcpBackendGlobalPath(backend, agentDir, homeDir);
  const target = { path, mode: () => 0o600, dirMode: 0o700 };
  try {
    return { ...target, realPath: realpathSync(path) };
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw new McpConfigWriteError("unreadable", path, `${path}: ${errorMessage(error)}`);
  }
  let current = resolve(path);
  for (let hop = 0; ; hop += 1) {
    let link = false;
    try {
      link = lstatSync(current).isSymbolicLink();
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new McpConfigWriteError("unreadable", path, `${path}: ${errorMessage(error)}`);
    }
    if (!link) break;
    if (hop >= MAX_LINK_HOPS) throw new McpConfigWriteError("unreadable", path, `${path}: too many symbolic links`);
    current = resolve(dirname(current), readlinkSync(current));
  }
  // `current` names a file that does not exist; its folder may hold links of its own.
  let realDir = dirname(current);
  try {
    realDir = realpathSync(realDir);
  } catch {
    // Created by the write.
  }
  return { ...target, realPath: join(realDir, basename(current)) };
}

/**
 * The project file follows `lib/mcp-config-read.ts`' link rule, the one the
 * panel listed it under: its real path must stay inside the allowed roots,
 * and a dangling link is refused. A missing file is created inside the real
 * `.pi/` folder, which must resolve inside the roots too.
 */
function resolveProjectTarget(cwd: string, allowedRoots: Set<string>, backend: McpBackend = "pi"): ResolvedTarget {
  const location = locateProjectBackendConfig(cwd, allowedRoots, backend);
  const target = {
    path: location.path,
    maxBytes: PROJECT_MCP_CONFIG_MAX_BYTES,
    mode: (existing: number | undefined) => existing ?? 0o644,
  };
  if (location.kind === "refused") {
    throw new McpConfigWriteError(location.reason, location.path, `${location.path}: ${location.error}`);
  }
  if (location.kind === "found") return { ...target, realPath: location.realPath };
  const created = projectBackendConfigCreatePath(cwd, allowedRoots, backend);
  if (!created.ok) throw new McpConfigWriteError(created.reason, location.path, `${location.path}: ${created.error}`);
  return { ...target, realPath: created.realPath };
}

function resolveTarget(target: McpConfigFileTarget): ResolvedTarget {
  return target.scope === "global"
    ? resolveGlobalTarget(target.agentDir, target.backend ?? "pi", target.homeDir)
    : resolveProjectTarget(target.cwd, target.allowedRoots, target.backend ?? "pi");
}

// ---------------------------------------------------------------------------
// Locked, atomic edits
// ---------------------------------------------------------------------------

// Route handlers are bundled separately and hot reload re-evaluates modules; globalThis keeps one queue per process.
const QUEUE_KEY: symbol = Symbol.for("pi-web:mcp-config-write-queue");

/** Runs `task` after every earlier task for the same file has settled. */
function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  return serializeByKey(QUEUE_KEY, key, task);
}

/**
 * About three seconds of retries in all. proper-lockfile's own default would
 * back off from one second and double ten times; Pi Web's writes are
 * serialized before the lock, so only another process holds it, and only for
 * one short write. A lock found compromised (its folder removed, its refresh
 * failing) is logged: proper-lockfile's default throws from a timer, which
 * would take the whole server down for a write that has finished anyway.
 */
const LOCK_OPTIONS = {
  realpath: false,
  retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
  onCompromised: (error: Error) => {
    console.warn(`[pi-web] an mcp.json lock was compromised: ${error.message}`);
  },
};

/** What an edit sees: the parsed file (`{}` when missing) and its `mcpServers`. */
export interface McpConfigDocument {
  document: Record<string, unknown>;
  /** Undefined when the file has no `mcpServers` (or does not exist). */
  servers: Record<string, unknown> | undefined;
  /** The servers key the file uses (`mcp-servers` is an adapter legacy alias). */
  serversKey: "mcpServers" | "mcp-servers";
  exists: boolean;
  /** The configured path, for an edit's own refusal. */
  path: string;
}

export interface McpConfigEditOutcome<T> {
  value: T;
  /** Whether the file was written; an edit that changed nothing leaves it as it was. */
  written: boolean;
  path: string;
  realPath: string;
}

/**
 * Reads the file under the lock, lets `edit` change the parsed document, and
 * writes it back atomically when `edit` reports a change. A file that cannot
 * be read or parsed throws `McpConfigWriteError` and is left untouched, as is
 * one that `edit` refuses by throwing.
 */
export function editMcpConfigFile<T>(
  target: McpConfigFileTarget,
  edit: (file: McpConfigDocument) => { changed: boolean; value: T },
): Promise<McpConfigEditOutcome<T>> {
  let resolved: ResolvedTarget;
  try {
    resolved = resolveTarget(target);
  } catch (error) {
    return Promise.reject(error);
  }
  return serialize(resolved.realPath, async () => {
    mkdirSync(dirname(resolved.realPath), { recursive: true, ...(resolved.dirMode ? { mode: resolved.dirMode } : {}) });
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(resolved.realPath, LOCK_OPTIONS);
    } catch (error) {
      if (errorCode(error) === "ELOCKED") {
        throw new McpConfigWriteError("locked", resolved.path, `${resolved.path}: another process holds its lock`);
      }
      throw error;
    }
    try {
      const read = readResolvedConfigFile(resolved.realPath, resolved.maxBytes);
      let text: string | undefined;
      let existingMode: number | undefined;
      if (read.ok) {
        // A leading byte-order mark is dropped, as the SDK's `editMcpServers()`
        // drops it: neither parsed nor written back.
        text = read.text.replace(/^\uFEFF/, "");
        existingMode = read.mode;
      } else if (read.code !== "ENOENT") {
        throw new McpConfigWriteError(read.reason, resolved.path, `${resolved.path}: ${read.error}`);
      }
      const backend = target.backend ?? "pi";
      const document = parseMcpConfigDocument(text, resolved.path, backend);
      const serversKey: "mcpServers" | "mcp-servers" = isAdapterBackend(backend)
        && !isRecord(document.mcpServers)
        && isRecord(document["mcp-servers"])
        ? "mcp-servers"
        : "mcpServers";
      const servers = isRecord(document[serversKey]) ? document[serversKey] as Record<string, unknown> : undefined;
      const { changed, value } = edit({ document, servers, serversKey, exists: text !== undefined, path: resolved.path });
      if (changed) writeFileExactModeAtomicSync(resolved.realPath, serializeMcpConfig(document, text), resolved.mode(existingMode));
      return { value, written: changed, path: resolved.path, realPath: resolved.realPath };
    } finally {
      await release();
    }
  });
}

// ---------------------------------------------------------------------------
// What Settings › MCP does with a file
// ---------------------------------------------------------------------------

export type McpEnabledOutcome<R extends string> =
  | { name: string; outcome: "changed" | "unchanged" }
  /** The file does not define it (anymore). */
  | { name: string; outcome: "missing" }
  /** The file defines it, but not as an object, so there is no `enabled` to write; it is left as it is. */
  | { name: string; outcome: "not-an-object" }
  /** `refuse` said why it may not change. */
  | { name: string; outcome: "refused"; reason: R };

/**
 * Turns the named servers on or off with one write, as the SDK's
 * `updateMcpServerConfig({ enabled })` turns one. Each name gets its own
 * outcome, so a server removed meanwhile, or one `refuse` names a reason for,
 * keeps the rest from failing. Nothing is written when nothing changes.
 */
export async function setMcpServersEnabled<R extends string = never>(
  target: McpConfigFileTarget,
  names: readonly string[],
  enabled: boolean,
  refuse?: (name: string, entry: Record<string, unknown>) => R | undefined,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<R>[]>> {
  const backend = target.backend ?? "pi";
  return editMcpConfigFile(target, ({ servers }) => {
    let changed = false;
    const outcomes = [...new Set(names)].map((name): McpEnabledOutcome<R> => {
      if (!servers || !Object.hasOwn(servers, name)) return { name, outcome: "missing" };
      const entry = servers[name];
      if (!isRecord(entry)) return { name, outcome: "not-an-object" };
      const reason = refuse?.(name, entry);
      if (reason !== undefined) return { name, outcome: "refused", reason };
      const entryChanged = patchMcpServerEntry(entry, { enabled }, backend);
      changed ||= entryChanged;
      return { name, outcome: entryChanged ? "changed" : "unchanged" };
    });
    return { changed, value: outcomes };
  });
}

/**
 * Sets one server's `exposure`, as the SDK's `updateMcpServerConfig({
 * exposure })` sets it: `codemode`, the default, removes the key, any other
 * value is written. `toolExposure` and every other key are left alone. An
 * entry that already says it is left alone, and so is its file.
 */
export async function setMcpServerExposure(
  target: McpConfigFileTarget,
  name: string,
  exposure: McpExposure,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  const backend = target.backend ?? "pi";
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ servers }) => {
    if (!servers || !Object.hasOwn(servers, name)) return { changed: false, value: { name, outcome: "missing" } };
    const entry = servers[name];
    if (!isRecord(entry)) return { changed: false, value: { name, outcome: "not-an-object" } };
    const changed = patchMcpServerEntry(entry, { exposure }, backend);
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}

/**
 * Sets a server's per-tool exclusion list (`excludeTools`), as the SDK would with
 * `updateMcpServerConfig(path, name, { excludeTools })`. An empty list removes the
 * key (default = every tool visible to the model). Takes effect when the adapter
 * registers the server's tools — i.e. from the next session onward.
 */
export async function setMcpServerExcludedTools(
  target: McpConfigFileTarget,
  name: string,
  excludeTools: string[],
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  const backend = target.backend ?? "pi";
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ servers }) => {
    if (!servers || !Object.hasOwn(servers, name)) return { changed: false, value: { name, outcome: "missing" } };
    const entry = servers[name];
    if (!isRecord(entry)) return { changed: false, value: { name, outcome: "not-an-object" } };
    const changed = patchMcpServerEntry(entry, { excludeTools }, backend);
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}

/**
 * Turns a global server on or off in one project's file, as `/mcp`'s "Enable
 * / Disable in this project" does with the SDK's `updateMcpServerConfig(path,
 * name, { enabled }, { override: true })`: a file that does not define the
 * server gets an override entry (appended, `enabled` written either way),
 * and an override already there is patched. A full entry of that name is the
 * project's own server, which a switch of its own changes: `name-taken`.
 */
export async function setMcpServerEnabledInProject(
  target: Extract<McpConfigFileTarget, { scope: "project" }>,
  name: string,
  enabled: boolean,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  const backend = target.backend ?? "pi";
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ document, servers, serversKey, path }) => {
    const existing = ownServerEntry(servers, name);
    if (isAdapterBackend(backend)) {
      if (existing === undefined) {
        const entry: Record<string, unknown> = {};
        patchMcpServerEntry(entry, { enabled }, backend);
        insertMcpServerEntry(document, name, entry, undefined, serversKey);
        return { changed: true, value: { name, outcome: "changed" } };
      }
      if (!isRecord(existing)) return { changed: false, value: { name, outcome: "not-an-object" } };
      const changed = patchMcpServerEntry(existing, { enabled }, backend);
      return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
    }
    if (existing === undefined) {
      const entry: Record<string, unknown> = {};
      patchMcpServerEntry(entry, { enabled });
      insertMcpServerEntry(document, name, entry, undefined, serversKey);
      return { changed: true, value: { name, outcome: "changed" } };
    }
    if (!isRecord(existing)) return { changed: false, value: { name, outcome: "not-an-object" } };
    if (!isMcpOverrideEntry(existing)) {
      throw new McpConfigWriteError("name-taken", path, `${path} already defines MCP server "${name}"`, name);
    }
    const changed = patchMcpServerEntry(existing, { enabled });
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}

/** An entry a removal took out of a file, with where it stood, for undo. */
export interface McpRemovedServer {
  /** The raw entry, literal secrets and all: it stays on the server. */
  entry: unknown;
  /** Its position among the file's entries. */
  index: number;
}

/** Removes a server, as the SDK's `removeMcpServerConfig()` does; one the file does not define is refused. */
export async function removeMcpServer(target: McpConfigFileTarget, name: string): Promise<McpConfigEditOutcome<McpRemovedServer>> {
  return editMcpConfigFile(target, ({ servers, path }) => {
    if (!servers || !Object.hasOwn(servers, name)) {
      throw new McpConfigWriteError("server-missing", path, `${path} does not define MCP server "${name}"`, name);
    }
    const index = Object.keys(servers).indexOf(name);
    const entry = servers[name];
    delete servers[name];
    return { changed: true, value: { entry, index } };
  });
}

/**
 * Adds a server, refusing a name the file already defines (the SDK's
 * `addMcpServerConfig()` would replace it). With `index`, the entry goes back
 * where it stood; without, it is appended as the SDK appends it. Creates the
 * file when missing.
 */
export async function insertMcpServer(
  target: McpConfigFileTarget,
  name: string,
  entry: unknown,
  index?: number,
): Promise<McpConfigEditOutcome<void>> {
  return editMcpConfigFile(target, ({ document, servers, serversKey, path }) => {
    if (ownServerEntry(servers, name) !== undefined) {
      throw new McpConfigWriteError("name-taken", path, `${path} already defines MCP server "${name}"`, name);
    }
    insertMcpServerEntry(document, name, entry, index, serversKey);
    return { changed: true, value: undefined };
  });
}


/** Applies a fields patch to one adapter server entry (`null` removes a field). */
export async function updateAdapterServerFields(
  target: McpConfigFileTarget,
  name: string,
  patch: Record<string, unknown>,
  options: { allowCreate?: boolean } = {},
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ document, servers, serversKey, path }) => {
    let entry = ownServerEntry(servers, name);
    let created = false;
    if (entry === undefined) {
      if (options.allowCreate !== true) {
        throw new McpConfigWriteError("server-missing", path, `${path} does not define MCP server "${name}"`, name);
      }
      entry = {};
      created = true;
    } else if (!isRecord(entry)) {
      throw new McpConfigWriteError("invalid-shape", path, `${path} defines MCP server "${name}" as something other than an object`, name);
    }
    const record = entry as Record<string, unknown>;
    let changed = created;
    const effectivePatch: Record<string, unknown> = { ...patch };
    for (const mapKey of ["env", "headers"] as const) {
      const value = patch[mapKey];
      if (!isRecord(value)) continue;
      const existingMap = isRecord(record[mapKey]) ? record[mapKey] as Record<string, unknown> : {};
      const merged: Record<string, unknown> = { ...existingMap };
      for (const [key, item] of Object.entries(value)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        if (item === null) delete merged[key];
        else defineEntry(merged, key, item);
      }
      effectivePatch[mapKey] = Object.keys(merged).length > 0 ? merged : null;
    }
    if (isRecord(patch.oauth)) {
      const existingOAuth = isRecord(record.oauth) ? record.oauth as Record<string, unknown> : {};
      const merged: Record<string, unknown> = { ...existingOAuth };
      for (const [key, item] of Object.entries(patch.oauth)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        if (item === null) delete merged[key];
        else defineEntry(merged, key, item);
      }
      effectivePatch.oauth = merged;
    }
    const cleanup = (fields: readonly string[]) => {
      for (const field of fields) {
        if (Object.hasOwn(effectivePatch, field)) continue;
        if (Object.hasOwn(record, field)) {
          delete record[field];
          changed = true;
        }
      }
    };
    if (typeof patch.command === "string" && patch.command.length > 0) {
      cleanup([
        "url", "headers", "requestHeadersCommand", "caFile", "auth", "bearerToken",
        "bearerTokenEnv", "bearerTokenStore", "oauth", "httpTransport", "socket",
      ]);
    } else if (typeof patch.url === "string" && patch.url.length > 0) {
      cleanup(["command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv", "socket"]);
    } else if (typeof patch.socket === "string" && patch.socket.length > 0) {
      cleanup([
        "command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv", "url",
        "headers", "requestHeadersCommand", "caFile", "auth", "bearerToken", "bearerTokenEnv",
        "bearerTokenStore", "oauth", "httpTransport",
      ]);
    }
    for (const [key, value] of Object.entries(effectivePatch)) {
      if (value === null) {
        if (Object.hasOwn(record, key)) {
          delete record[key];
          changed = true;
        }
      } else if (JSON.stringify(record[key]) !== JSON.stringify(value)) {
        defineEntry(record, key, value);
        changed = true;
      }
    }
    if (created) {
      insertMcpServerEntry(document, name, record, undefined, serversKey);
    }
    let removed = false;
    if (Object.keys(record).length === 0 && servers) {
      delete servers[name];
      removed = true;
      changed = true;
    }
    void removed;
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}

/** Applies a settings patch to an adapter config file (`null` removes a setting). */
export async function updateAdapterSettings(
  target: McpConfigFileTarget,
  patch: Record<string, unknown>,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ document, path }) => {
    if (document.settings !== undefined && !isRecord(document.settings)) {
      throw new McpConfigWriteError("invalid-shape", path, `${path}: settings must be an object`);
    }
    let settings = isRecord(document.settings) ? document.settings : undefined;
    let changed = false;
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        if (settings && Object.hasOwn(settings, key)) {
          delete settings[key];
          changed = true;
        }
      } else {
        if (!settings) {
          settings = {};
          defineEntry(document, "settings", settings);
          changed = true;
        }
        if (JSON.stringify(settings[key]) !== JSON.stringify(value)) {
          defineEntry(settings, key, value);
          changed = true;
        }
      }
    }
    if (settings && Object.keys(settings).length === 0 && Object.hasOwn(document, "settings")) {
      delete document.settings;
      changed = true;
    }
    const name = "settings";
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}

/**
 * Sets one adapter server's enabled state in the target adapter file,
 * creating a minimal `{ disabled: ... }` override when the server comes from a
 * lower layer and `allowCreate` is true. Explicit `false` overrides a lower
 * layer's `disabled: true` under the adapter's field-wise merge.
 */
export async function setAdapterServerEnabled(
  target: McpConfigFileTarget,
  name: string,
  enabled: boolean,
  options: { allowCreate?: boolean; lowerDisabled?: boolean; lowerExists?: boolean } = {},
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ document, servers, serversKey, path }) => {
    const existing = ownServerEntry(servers, name);
    const lowerDisabled = options.lowerDisabled === true;
    if (existing === undefined) {
      if (!enabled) {
        if (options.allowCreate !== true) return { changed: false, value: { name, outcome: "missing" } };
        insertMcpServerEntry(document, name, { disabled: true }, undefined, serversKey);
        return { changed: true, value: { name, outcome: "changed" } };
      }
      if (!lowerDisabled) {
        return { changed: false, value: { name, outcome: options.lowerExists === false ? "missing" : "unchanged" } };
      }
      if (options.allowCreate !== true) return { changed: false, value: { name, outcome: "missing" } };
      insertMcpServerEntry(document, name, { disabled: false }, undefined, serversKey);
      return { changed: true, value: { name, outcome: "changed" } };
    }
    if (!isRecord(existing)) {
      return { changed: false, value: { name, outcome: "not-an-object" } };
    }
    let changed = false;
    if (!enabled) {
      if (existing.disabled !== true) {
        defineEntry(existing, "disabled", true);
        changed = true;
      }
    } else {
      if (Object.hasOwn(existing, "disabled")) {
        delete existing.disabled;
        changed = true;
      }
      if (lowerDisabled) {
        defineEntry(existing, "disabled", false);
        changed = true;
      }
      if (Object.keys(existing).length === 0 && servers) {
        delete servers[name];
        changed = true;
      }
    }
    void path;
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}


/** Applies a validated top-level adapter patch (`imports`, `claudePlugins`, `scriptTools`; null removes). */
export async function updateAdapterTopLevel(
  target: McpConfigFileTarget,
  patch: Record<string, unknown>,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ document, path }) => {
    let changed = false;
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        if (Object.hasOwn(document, key)) {
          delete document[key];
          changed = true;
        }
        continue;
      }
      const empty = (key === "imports" && Array.isArray(value) && value.length === 0)
        || ((key === "claudePlugins" || key === "scriptTools") && isRecord(value) && Object.keys(value).length === 0)
        || ((key === "claudePlugins") && Array.isArray(value) && value.length === 0);
      if (empty) {
        if (Object.hasOwn(document, key)) {
          delete document[key];
          changed = true;
        }
        continue;
      }
      if (JSON.stringify(document[key]) !== JSON.stringify(value)) {
        defineEntry(document, key, value);
        changed = true;
      }
    }
    void path;
    return { changed, value: { name: "top-level", outcome: changed ? "changed" : "unchanged" } };
  });
}
