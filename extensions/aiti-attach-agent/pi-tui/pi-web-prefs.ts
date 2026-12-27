/**
 * pi-web-bridge preferences: what /web remembers between runs.
 *
 * One small JSON file in the pi agent directory (never the repo, never a cache
 * directory): the last successful run, the saved defaults and the recently used
 * pi-web base URLs. Reads are total (a corrupt or mistyped file reads as empty
 * preferences) and writes are atomic (tmp + rename), because the TUI can be
 * killed at any moment.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** One remembered run: the panel's fields plus the URL that run opened. */
export interface WebRunPrefs {
  mode?: "attach" | "takeover";
  target?: "spawn" | "reuse";
  address?: string;
  port?: string;
  domain?: string;
  scheme?: "http" | "https";
  open?: boolean;
  extra?: string;
  url?: string;
}

export interface WebPrefs {
  version: 1;
  defaults: WebRunPrefs;
  last: WebRunPrefs;
  recentBases: string[];
}

export const MAX_RECENT_BASES = 5;
const MAX_TEXT = 2048;

export function emptyPrefs(): WebPrefs {
  return { version: 1, defaults: {}, last: {}, recentBases: [] };
}

export function prefsPath(agentDir: string): string {
  return join(agentDir, "pi-web-bridge.json");
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= MAX_TEXT ? text : undefined;
}

function cleanRun(raw: unknown): WebRunPrefs {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const o = raw as Record<string, unknown>;
  const out: WebRunPrefs = {};
  if (o.mode === "attach" || o.mode === "takeover") out.mode = o.mode;
  if (o.target === "spawn" || o.target === "reuse") out.target = o.target;
  const address = cleanText(o.address);
  if (address) out.address = address;
  const port = cleanText(o.port);
  if (port) out.port = port;
  const domain = cleanText(o.domain);
  if (domain) out.domain = domain;
  if (o.scheme === "http" || o.scheme === "https") out.scheme = o.scheme;
  if (typeof o.open === "boolean") out.open = o.open;
  if (typeof o.extra === "string") out.extra = o.extra.slice(0, MAX_TEXT);
  const url = cleanText(o.url);
  if (url) out.url = url;
  return out;
}

/** Normalize arbitrary JSON into a valid preference document (field whitelist). */
export function sanitizePrefs(raw: unknown): WebPrefs {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyPrefs();
  const o = raw as Record<string, unknown>;
  const recentBases: string[] = [];
  if (Array.isArray(o.recentBases)) {
    for (const item of o.recentBases) {
      const base = cleanText(item);
      if (!base || recentBases.includes(base)) continue;
      recentBases.push(base);
      if (recentBases.length >= MAX_RECENT_BASES) break;
    }
  }
  return {
    version: 1,
    defaults: cleanRun(o.defaults),
    last: cleanRun(o.last),
    recentBases,
  };
}

/** The saved document, or empty preferences when it is missing or unreadable. */
export function readPrefs(agentDir: string): WebPrefs {
  try {
    return sanitizePrefs(JSON.parse(readFileSync(prefsPath(agentDir), "utf8")));
  } catch {
    return emptyPrefs();
  }
}

/** Atomic write; false when the file could not be written (never throws). */
export function writePrefs(agentDir: string, prefs: WebPrefs): boolean {
  const path = prefsPath(agentDir);
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, JSON.stringify(sanitizePrefs(prefs), null, 2) + "\n");
    renameSync(tmp, path);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    return false;
  }
}

/** Merge order for the panel's initial values: last run wins over saved defaults. */
export function mergedRunPrefs(prefs: WebPrefs): WebRunPrefs {
  return { ...prefs.defaults, ...prefs.last };
}

/** Remember a successful run and fold its address into the recent base list. */
export function rememberRun(agentDir: string, run: WebRunPrefs): WebPrefs {
  const prefs = readPrefs(agentDir);
  const next: WebPrefs = {
    ...prefs,
    last: cleanRun(run),
    recentBases: [run.address, ...prefs.recentBases]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .filter((value) => value && value.length <= MAX_TEXT)
      .filter((value, index, all) => all.indexOf(value) === index)
      .slice(0, MAX_RECENT_BASES),
  };
  writePrefs(agentDir, next);
  return next;
}

/** Persist the panel's current values as the starting point of the next run. */
export function saveDefaults(agentDir: string, defaults: WebRunPrefs): WebPrefs {
  const prefs = readPrefs(agentDir);
  const next: WebPrefs = { ...prefs, defaults: cleanRun(defaults) };
  writePrefs(agentDir, next);
  return next;
}

/** Drop every remembered value (defaults, last run, recent bases). */
export function resetPrefs(agentDir: string): WebPrefs {
  const next = emptyPrefs();
  writePrefs(agentDir, next);
  return next;
}
