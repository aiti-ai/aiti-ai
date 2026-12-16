/**
 * aiti-cmd-log · long-command timing statistics over the pi-cmd-log index.
 *
 * The index already records one line per finished bash call (cwd, full command,
 * durationMs, exitCode, isError). This module aggregates only runs at or above
 * a threshold (default 20s, configurable) and derives an estimate for the next
 * run: min(success average + 20%, longest successful run).
 *
 * Failures are counted and aggregated separately: the average used for the
 * estimate never includes a failed run's duration.
 *
 * Read-only over the store: no plugin change, no second copy of the records.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { indexDir, readSessionIndex, type IndexEntry } from "./lookup.ts";

export const DEFAULT_LONG_MS = 20_000;
export const LONG_MS_ENV = "AITI_CMD_LOG_LONG_MS";
export const DEFAULT_RECENT_LIMIT = 10;
export const RECENT_LIMIT_ENV = "AITI_CMD_LOG_RECENT_LIMIT";
export const TIMING_CONFIG_NAME = "timing.json";
/** Upper bound for the per-command recent list (FIFO: the newest are kept). */
export const MAX_RECENT_LIMIT = 100;
const MAX_LONG_MS = 24 * 60 * 60 * 1000;
const ESTIMATE_FACTOR = 1.2;

export interface TimingSource {
  longMs: number;
  source: "env" | "config" | "default";
}

/** Commands are compared on their exact text; only line endings and trailing space are normalized. */
export function normalizeCommand(command: unknown): string {
  return String(command ?? "").replace(/\r\n?/g, "\n").trimEnd();
}

/** One cwd spelling across separators and trailing slashes (Windows paths included). */
export function normalizeCwd(cwd: unknown): string {
  const value = String(cwd ?? "").trim().replace(/\\/g, "/");
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function coerceLongMs(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(MAX_LONG_MS, Math.floor(n));
}

function coerceRecentLimit(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(MAX_RECENT_LIMIT, Math.floor(n));
}

/** The timing config file as an open bag (missing/torn = empty). */
function readTimingFile(configDir?: string): Record<string, unknown> {
  if (!configDir) return {};
  try {
    const cfg = JSON.parse(readFileSync(join(configDir, TIMING_CONFIG_NAME), "utf8"));
    return cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Merge a patch into the timing config file (atomic tmp+rename). */
function writeTimingFile(configDir: string, patch: Record<string, unknown>): void {
  mkdirSync(configDir, { recursive: true });
  const file = join(configDir, TIMING_CONFIG_NAME);
  const next = { ...readTimingFile(configDir), ...patch };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
}

/**
 * Effective threshold: AITI_CMD_LOG_LONG_MS > <configDir>/timing.json longMs >
 * 20000. The env source is reported so the settings card can show that a saved
 * value is overridden.
 */
export function resolveLongMs(configDir?: string, env: Record<string, string | undefined> = process.env): TimingSource {
  const fromEnv = coerceLongMs(env[LONG_MS_ENV]);
  if (fromEnv !== null) return { longMs: fromEnv, source: "env" };
  const fromFile = coerceLongMs(readTimingFile(configDir).longMs);
  if (fromFile !== null) return { longMs: fromFile, source: "config" };
  return { longMs: DEFAULT_LONG_MS, source: "default" };
}

/** Persist the threshold (keeps unrelated keys of the config file). */
export function saveLongMs(configDir: string, value: unknown, env: Record<string, string | undefined> = process.env): TimingSource {
  const longMs = coerceLongMs(value);
  if (longMs === null) throw new Error("longMs must be a non-negative number");
  writeTimingFile(configDir, { longMs });
  return resolveLongMs(configDir, env);
}

export interface RecentLimitSource {
  recentLimit: number;
  recentLimitSource: "env" | "config" | "default";
}

/** How many recent runs are kept per command: env > timing.json recentLimit > 10. */
export function resolveRecentLimit(configDir?: string, env: Record<string, string | undefined> = process.env): RecentLimitSource {
  const fromEnv = coerceRecentLimit(env[RECENT_LIMIT_ENV]);
  if (fromEnv !== null) return { recentLimit: fromEnv, recentLimitSource: "env" };
  const fromFile = coerceRecentLimit(readTimingFile(configDir).recentLimit);
  if (fromFile !== null) return { recentLimit: fromFile, recentLimitSource: "config" };
  return { recentLimit: DEFAULT_RECENT_LIMIT, recentLimitSource: "default" };
}

/** Persist the recent-list cap (keeps unrelated keys of the config file). */
export function saveRecentLimit(configDir: string, value: unknown, env: Record<string, string | undefined> = process.env): RecentLimitSource {
  const recentLimit = coerceRecentLimit(value);
  if (recentLimit === null) throw new Error("recentLimit must be a non-negative integer");
  writeTimingFile(configDir, { recentLimit });
  return resolveRecentLimit(configDir, env);
}

/** A run of one bash command, already filtered to the long ones. */
export interface TimingRun {
  toolCallId?: string;
  ts?: string;
  cwd: string;
  command: string;
  durationMs: number;
  failed: boolean;
  exitCode?: number | null;
}

/** A failed run = the tool reported an error, or a non-zero exit code. */
export function isFailedRun(entry: { isError?: boolean; exitCode?: number | null }): boolean {
  return Boolean(entry.isError) || (typeof entry.exitCode === "number" && entry.exitCode !== 0);
}

/**
 * Long runs of a set of index entries. Deduped by toolCallId: a forked or
 * duplicated session file must not double-count the same execution.
 */
export function collectLongRuns(entries: readonly IndexEntry[], longMs: number): TimingRun[] {
  const seen = new Set<string>();
  const runs: TimingRun[] = [];
  for (const entry of entries) {
    const ms = entry.durationMs;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < longMs) continue;
    const command = normalizeCommand(entry.command);
    if (!command) continue;
    const toolCallId = typeof entry.toolCallId === "string" && entry.toolCallId ? entry.toolCallId : undefined;
    if (toolCallId) {
      if (seen.has(toolCallId)) continue;
      seen.add(toolCallId);
    }
    runs.push({
      toolCallId,
      ts: typeof entry.ts === "string" ? entry.ts : undefined,
      cwd: normalizeCwd(entry.cwd),
      command,
      durationMs: ms,
      failed: isFailedRun(entry),
      exitCode: entry.exitCode,
    });
  }
  return runs;
}

export interface DurationBucket {
  count: number;
  minMs: number;
  maxMs: number;
  totalMs: number;
  avgMs: number;
}

export interface RecentRun {
  ts?: string;
  durationMs: number;
  failed: boolean;
  exitCode?: number | null;
  cwd?: string;
}

export interface CommandTiming {
  scope: "cwd+command" | "command";
  cwd?: string;
  command: string;
  /** All recorded long runs (success + failure). */
  count: number;
  success: DurationBucket;
  failure: DurationBucket;
  /** Success average + 20%, capped at the longest successful run; null when no success was recorded. */
  estimateMs: number | null;
  lastMs?: number;
  lastTs?: string;
  recent: RecentRun[];
}

interface MutableBucket {
  count: number;
  minMs: number;
  maxMs: number;
  totalMs: number;
}

function emptyBucket(): MutableBucket {
  return { count: 0, minMs: Number.POSITIVE_INFINITY, maxMs: 0, totalMs: 0 };
}

function addToBucket(bucket: MutableBucket, ms: number): void {
  bucket.count += 1;
  bucket.totalMs += ms;
  if (ms < bucket.minMs) bucket.minMs = ms;
  if (ms > bucket.maxMs) bucket.maxMs = ms;
}

function finishBucket(bucket: MutableBucket): DurationBucket {
  return {
    count: bucket.count,
    minMs: bucket.count ? bucket.minMs : 0,
    maxMs: bucket.count ? bucket.maxMs : 0,
    totalMs: bucket.totalMs,
    avgMs: bucket.count ? Math.round(bucket.totalMs / bucket.count) : 0,
  };
}

/**
 * Group long runs by cwd+command (the estimate's normal scope) or by command
 * alone (fallback when the command never ran in this cwd).
 */
export function summarizeRuns(runs: readonly TimingRun[], scope: "cwd+command" | "command", recentLimit = DEFAULT_RECENT_LIMIT): Map<string, CommandTiming> {
  const groups = new Map<string, {
    cwd: string;
    command: string;
    success: MutableBucket;
    failure: MutableBucket;
    recent: RecentRun[];
    lastMs?: number;
    lastTs?: string;
  }>();
  for (const run of runs) {
    const key = scope === "command" ? run.command : `${run.cwd}\u0000${run.command}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        cwd: scope === "command" ? "" : run.cwd,
        command: run.command,
        success: emptyBucket(),
        failure: emptyBucket(),
        recent: [],
      };
      groups.set(key, group);
    }
    addToBucket(run.failed ? group.failure : group.success, run.durationMs);
    group.recent.push({ ts: run.ts, durationMs: run.durationMs, failed: run.failed, exitCode: run.exitCode, cwd: run.cwd || undefined });
    if (!group.lastTs || String(run.ts ?? "") >= group.lastTs) {
      group.lastTs = String(run.ts ?? "");
      group.lastMs = run.durationMs;
    }
  }

  const out = new Map<string, CommandTiming>();
  for (const [key, group] of groups) {
    const success = finishBucket(group.success);
    const failure = finishBucket(group.failure);
    // Newest first, capped FIFO (oldest dropped); entries without a timestamp
    // keep their file order at the end.
    const recent = [...group.recent]
      .sort((a, b) => String(b.ts ?? "").localeCompare(String(a.ts ?? "")))
      .slice(0, recentLimit);
    out.set(key, {
      scope,
      cwd: group.cwd || undefined,
      command: group.command,
      count: success.count + failure.count,
      success,
      failure,
      estimateMs: success.count ? Math.min(Math.round(success.avgMs * ESTIMATE_FACTOR), success.maxMs) : null,
      lastMs: group.lastMs,
      lastTs: group.lastTs || undefined,
      recent,
    });
  }
  return out;
}

export interface TimingLookup {
  longMs: number;
  source: "env" | "config" | "default";
  recentLimit: number;
  recentLimitSource: "env" | "config" | "default";
  exact: CommandTiming | null;
  global: CommandTiming | null;
  /** The run matching the queried toolCallId (exact final duration once indexed). */
  current: { ts?: string; durationMs: number; failed: boolean; exitCode?: number | null; cwd?: string } | null;
  scanned: { files: number; entries: number; longRuns: number };
}

interface IndexCache {
  stamp: string;
  longMs: number;
  entries: number;
  runs: TimingRun[];
}

let cache: IndexCache | null = null;

/** Combined stat signature of the index files: any append invalidates the aggregate. */
async function indexSignature(): Promise<{ stamp: string; names: string[] }> {
  const names = (await fsp.readdir(indexDir()).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl")).sort();
  const parts: string[] = [];
  for (const name of names) {
    const st = await fsp.stat(join(indexDir(), name)).catch(() => null);
    if (st) parts.push(`${name}:${st.mtimeMs}:${st.size}`);
  }
  return { stamp: parts.join("|"), names };
}

async function readAllIndexEntries(): Promise<IndexEntry[]> {
  const entries: IndexEntry[] = [];
  for (const name of await fsp.readdir(indexDir()).catch(() => [] as string[])) {
    if (!name.endsWith(".jsonl")) continue;
    entries.push(...(await readSessionIndex(name.slice(0, -".jsonl".length))));
  }
  return entries;
}

/** Long runs across every session index, memoized until an index file changes. */
export async function loadLongRuns(longMs: number): Promise<{ runs: TimingRun[]; files: number; entries: number }> {
  const { stamp, names } = await indexSignature();
  if (cache && cache.stamp === stamp && cache.longMs === longMs) {
    return { runs: cache.runs, files: names.length, entries: cache.entries };
  }
  const entries = await readAllIndexEntries();
  const runs = collectLongRuns(entries, longMs);
  cache = { stamp, longMs, entries: entries.length, runs };
  return { runs, files: names.length, entries: entries.length };
}

/** Stats for one command in one cwd, plus the same command across cwds as a fallback. */
export async function lookupTiming(opts: {
  configDir?: string;
  cwd?: string;
  command: string;
  toolCallId?: string;
  env?: Record<string, string | undefined>;
}): Promise<TimingLookup> {
  const { longMs, source } = resolveLongMs(opts.configDir, opts.env);
  const { recentLimit, recentLimitSource } = resolveRecentLimit(opts.configDir, opts.env);
  const command = normalizeCommand(opts.command);
  const cwd = normalizeCwd(opts.cwd);
  const { runs, files, entries } = await loadLongRuns(longMs);
  const exact = summarizeRuns(runs, "cwd+command", recentLimit).get(`${cwd}\u0000${command}`) ?? null;
  const global = summarizeRuns(runs, "command", recentLimit).get(command) ?? null;
  const wantedId = typeof opts.toolCallId === "string" ? opts.toolCallId : "";
  const hit = wantedId ? runs.find((r) => r.toolCallId === wantedId) : undefined;
  const current = hit
    ? { ts: hit.ts, durationMs: hit.durationMs, failed: hit.failed, exitCode: hit.exitCode, cwd: hit.cwd || undefined }
    : null;
  return { longMs, source, recentLimit, recentLimitSource, exact, global, current, scanned: { files, entries, longRuns: runs.length } };
}

/** Tests only: drop the memoized aggregate. */
export function resetTimingCache(): void {
  cache = null;
}
