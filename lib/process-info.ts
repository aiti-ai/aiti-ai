/**
 * Process start time and RSS for the Agent Badge's PID row.
 *
 * Best-effort by design: the row is useful without this data, so every failure
 * (permission denied, process gone, slow PowerShell) resolves to undefined and
 * the client simply renders the pid. Reads are cached per pid for a few seconds
 * so opening/refreshing the badge never re-spawns PowerShell in a loop.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

export type ProcessInfo = {
  startedAt?: number;
  rssBytes?: number;
};

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 10_000;
const PS_TIMEOUT_MS = 1_500;
const WIN_TIMEOUT_MS = 1_500;
const LINUX_CLK_TCK = 100;

type CacheEntry = {
  at: number;
  value?: ProcessInfo;
  inflight?: Promise<ProcessInfo | undefined>;
};

const cacheStore = (): Map<number, CacheEntry> => {
  const global = globalThis as typeof globalThis & { __piWebProcessInfoCache?: Map<number, CacheEntry> };
  return (global.__piWebProcessInfoCache ??= new Map());
};

/** `/proc/<pid>/stat` field 22 (starttime, clock ticks since boot). */
export function parseProcStarttime(stat: string): number | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const value = Number(fields[19]);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** `/proc/stat` `btime` (boot epoch seconds). */
export function parseProcBtime(stat: string): number | undefined {
  const match = /^btime\s+(\d+)/m.exec(stat);
  const value = match ? Number(match[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** `/proc/<pid>/status` VmRSS in bytes. */
export function parseVmRssBytes(status: string): number | undefined {
  const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  const value = match ? Number(match[1]) * 1024 : NaN;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** `ps -o etime=` value (`[[dd-]hh:]mm:ss`) in seconds. */
export function parseElapsedSeconds(text: string): number | undefined {
  const value = text.trim();
  const withDays = /^(\d+)-(\d+):(\d+):(\d+)$/.exec(value);
  if (withDays) {
    return Number(withDays[1]) * 86400 + Number(withDays[2]) * 3600 + Number(withDays[3]) * 60 + Number(withDays[4]);
  }
  const withHours = /^(\d+):(\d+):(\d+)$/.exec(value);
  if (withHours) return Number(withHours[1]) * 3600 + Number(withHours[2]) * 60 + Number(withHours[3]);
  const withMinutes = /^(\d+):(\d+)$/.exec(value);
  if (withMinutes) return Number(withMinutes[1]) * 60 + Number(withMinutes[2]);
  return undefined;
}

/** One `ps -o etime=,rss=` row. */
export function parsePsProcessLine(text: string): ProcessInfo | undefined {
  const line = text.split(/\r?\n/).find((entry) => entry.trim());
  if (!line) return undefined;
  const fields = line.trim().split(/\s+/);
  if (fields.length < 2) return undefined;
  const elapsed = parseElapsedSeconds(fields[0]);
  const rss = Number(fields[fields.length - 1]);
  return withValues(
    elapsed === undefined ? undefined : Date.now() - elapsed * 1000,
    Number.isFinite(rss) && rss > 0 ? rss * 1024 : undefined,
  );
}

/** PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json` for one pid. */
export function parseWindowsProcessJson(text: string): ProcessInfo | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const row = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | null | undefined;
  if (!row || typeof row !== "object") return undefined;

  const created = row.CreationDate;
  let startedAt: number | undefined;
  if (typeof created === "number" && Number.isFinite(created) && created > 0) {
    startedAt = created;
  } else if (typeof created === "string") {
    const wrapped = /Date\((\d+)\)/.exec(created);
    const fromWrapped = wrapped ? Number(wrapped[1]) : NaN;
    const parsedDate = Date.parse(created);
    startedAt = Number.isFinite(fromWrapped) && fromWrapped > 0
      ? fromWrapped
      : Number.isFinite(parsedDate) && parsedDate > 0
        ? parsedDate
        : undefined;
  }
  const rss = Number(row.WorkingSetSize);
  return withValues(startedAt, Number.isFinite(rss) && rss > 0 ? rss : undefined);
}

function withValues(startedAt: number | undefined, rssBytes: number | undefined): ProcessInfo | undefined {
  if (startedAt === undefined && rssBytes === undefined) return undefined;
  return {
    ...(startedAt !== undefined ? { startedAt: Math.round(startedAt) } : {}),
    ...(rssBytes !== undefined ? { rssBytes } : {}),
  };
}

let linuxBootTime: number | undefined;

async function readLinux(pid: number): Promise<ProcessInfo | undefined> {
  const [stat, status] = await Promise.all([
    readFile(`/proc/${pid}/stat`, "utf8").catch(() => ""),
    readFile(`/proc/${pid}/status`, "utf8").catch(() => ""),
  ]);
  let startedAt: number | undefined;
  const starttime = stat ? parseProcStarttime(stat) : undefined;
  if (starttime !== undefined) {
    if (linuxBootTime === undefined) {
      const boot = await readFile("/proc/stat", "utf8").catch(() => "");
      linuxBootTime = boot ? parseProcBtime(boot) : undefined;
    }
    if (linuxBootTime !== undefined) {
      startedAt = (linuxBootTime + starttime / LINUX_CLK_TCK) * 1000;
    }
  }
  return withValues(startedAt, status ? parseVmRssBytes(status) : undefined);
}

async function readPs(pid: number): Promise<ProcessInfo | undefined> {
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "etime=,rss="], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
      encoding: "utf8",
    });
    return parsePsProcessLine(stdout);
  } catch {
    return undefined;
  }
}

async function readWindows(pid: number): Promise<ProcessInfo | undefined> {
  const command = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object CreationDate,WorkingSetSize | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
      timeout: WIN_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    return parseWindowsProcessJson(stdout);
  } catch {
    return undefined;
  }
}

function readSelf(): ProcessInfo {
  return {
    startedAt: Math.round(Date.now() - process.uptime() * 1000),
    rssBytes: process.memoryUsage().rss,
  };
}

function pruneCache(cache: Map<number, CacheEntry>): void {
  if (cache.size <= 128) return;
  const cutoff = Date.now() - CACHE_TTL_MS * 6;
  for (const [pid, entry] of cache) {
    if (entry.at < cutoff && !entry.inflight) cache.delete(pid);
  }
}

/** Start time + RSS for one pid; undefined when unavailable. Cached 10s. */
export async function readProcessInfo(pid: number): Promise<ProcessInfo | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (pid === process.pid) return readSelf();

  const cache = cacheStore();
  const now = Date.now();
  const hit = cache.get(pid);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
  if (hit?.inflight) return hit.inflight;

  const inflight = (process.platform === "linux"
    ? readLinux(pid)
    : process.platform === "win32"
      ? readWindows(pid)
      : readPs(pid)
  ).then(
    (value) => {
      cache.set(pid, { at: Date.now(), value });
      pruneCache(cache);
      return value;
    },
    () => {
      cache.set(pid, { at: Date.now() });
      return undefined;
    },
  );
  cache.set(pid, { at: now, value: hit?.value, inflight });
  return inflight;
}
