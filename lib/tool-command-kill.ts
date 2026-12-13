import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { parseElapsedSeconds, parseProcBtime, parseProcStarttime } from "./process-info.ts";

/**
 * Stop one running tool command without ending its turn: find the shell the tool
 * spawned and kill its process group. pi's `abort_bash` cannot do this — it only
 * aborts `executeBash` (the `!` path) — while killing the command itself leaves the
 * turn alive: the tool returns its exit result and the agent continues.
 *
 * The shell is a direct child of the agent process and, on POSIX, its own process
 * group leader (pi spawns tools detached); that pair is what identifies it. The
 * command text disambiguates parallel calls. Reads/signals are one-shot per click:
 * no polling.
 */

export interface ToolShellProcess {
  pid: number;
  ppid: number;
  /** POSIX process group id; absent on Windows. */
  pgid?: number;
  /** Epoch ms, when the platform reports it. */
  startedAt: number | null;
  /** argv joined by spaces. */
  command: string;
}

const PS_TIMEOUT_MS = 2500;
const KILL_GRACE_MS = 1500;
const START_SLACK_MS = 3000;

const execFileAsync = promisify(execFile);

function normalizeCommand(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Direct children of the agent process, with enough identity to pick the tool's shell. */
export async function listChildProcesses(rootPid: number): Promise<ToolShellProcess[]> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  if (process.platform === "win32") return listWindowsChildren(rootPid);
  if (process.platform === "linux") {
    const fromProc = await listLinuxChildren(rootPid).catch(() => []);
    if (fromProc.length > 0) return fromProc;
  }
  return listPsChildren(rootPid);
}

/** Linux: /proc children of the root, start time from stat + btime, argv from cmdline. */
async function listLinuxChildren(rootPid: number): Promise<ToolShellProcess[]> {
  let children: number[] = [];
  try {
    const raw = await readFile(`/proc/${rootPid}/task/${rootPid}/children`, "utf8");
    children = raw.trim().split(/\s+/).filter(Boolean).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    // Older kernels / permission: fall back to scanning every stat.
    for (const entry of await readdir("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        if (close < 0) continue;
        const fields = stat.slice(close + 2).trim().split(/\s+/);
        if (Number(fields[1]) === rootPid) children.push(pid);
      } catch {
        /* process vanished */
      }
    }
  }
  if (children.length === 0) return [];

  let btime: number | undefined;
  try {
    btime = parseProcBtime(await readFile("/proc/stat", "utf8"));
  } catch {
    btime = undefined;
  }

  const out: ToolShellProcess[] = [];
  for (const pid of children) {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close < 0) continue;
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      const pgid = Number(fields[2]);
      const startTicks = parseProcStarttime(stat);
      let argv: string[] = [];
      try {
        argv = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
      } catch {
        /* gone between the two reads */
      }
      out.push({
        pid,
        ppid,
        pgid: Number.isFinite(pgid) ? pgid : undefined,
        startedAt: btime !== undefined && startTicks !== undefined ? btime * 1000 + startTicks * 10 : null,
        command: argv.join(" "),
      });
    } catch {
      /* process vanished */
    }
  }
  return out;
}

/** macOS/BSD (and a Linux fallback): one ps table, children filtered by ppid. */
async function listPsChildren(rootPid: number): Promise<ToolShellProcess[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pgid=,etime=,command="], {
      timeout: PS_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const now = Date.now();
    const out: ToolShellProcess[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match || Number(match[2]) !== rootPid) continue;
      const elapsedSeconds = parseElapsedSeconds(match[4]!);
      out.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        startedAt: elapsedSeconds === undefined ? null : now - elapsedSeconds * 1000,
        command: match[5] ?? "",
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Windows: WMI children of the root (process groups do not exist there). */
async function listWindowsChildren(rootPid: number): Promise<ToolShellProcess[]> {
  const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${rootPid}" | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: PS_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    const text = stdout.trim();
    if (!text) return [];
    const parsed = JSON.parse(text) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const out: ToolShellProcess[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      const pid = Number(record.ProcessId);
      const ppid = Number(record.ParentProcessId);
      if (!Number.isInteger(pid) || ppid !== rootPid) continue;
      out.push({
        pid,
        ppid,
        startedAt: parseCimDate(record.CreationDate),
        command: typeof record.CommandLine === "string" ? record.CommandLine : "",
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** WMI CIM datetime (`20261210080610.500000+480`) → epoch ms. */
export function parseCimDate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  const offset = /([+-])(\d{3})$/.exec(value);
  if (!offset) return utc;
  const minutes = Number(offset[2]);
  return utc - (offset[1] === "+" ? minutes : -minutes) * 60_000;
}

/**
 * The tool's shell among the agent's children: a process-group leader (POSIX) that
 * started no earlier than the call, preferring one whose command line carries the
 * command. Ambiguity refuses rather than guessing — a wrong kill is worse than a
 * failed one.
 */
export function pickToolShell(
  children: readonly ToolShellProcess[],
  input: { command?: string | null; startedSince?: number },
): ToolShellProcess | null {
  if (children.length === 0) return null;
  const since = input.startedSince ?? 0;
  const recent = children.filter((child) => child.startedAt === null || child.startedAt >= since);
  if (recent.length === 0) return null;

  const groupLeaders = recent.filter((child) => typeof child.pgid === "number" && child.pgid === child.pid);
  const pool = process.platform === "win32" || groupLeaders.length === 0 ? recent : groupLeaders;

  const needle = input.command ? normalizeCommand(input.command) : "";
  if (needle) {
    const matched = pool.filter((child) => normalizeCommand(child.command).includes(needle));
    if (matched.length === 1) return matched[0]!;
    if (matched.length > 1) return newest(matched);
  }
  return pool.length === 1 ? pool[0]! : null;
}

function newest(rows: readonly ToolShellProcess[]): ToolShellProcess {
  return [...rows].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]!;
}

/** Start epoch for a tool call that has run `elapsedMs` (slack covers clock/reporting jitter). */
export function toolStartedSince(elapsedMs: number | undefined, now = Date.now()): number {
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return 0;
  return now - elapsedMs - START_SLACK_MS;
}

/**
 * Kill the shell and its group: SIGTERM first, SIGKILL once after the grace period if
 * it is still there (one timer, not a poll). Windows kills the tree through taskkill.
 */
export async function killToolShell(pid: number): Promise<{ ok: boolean; error?: string }> {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: "invalid pid" };
  if (process.platform === "win32") {
    try {
      const taskkill = `${process.env.SystemRoot || "C:\\Windows"}\\System32\\taskkill.exe`;
      await execFileAsync(taskkill, ["/F", "/T", "/PID", String(pid)], { timeout: 3000, windowsHide: true });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
  };
  if (!signalGroup("SIGTERM")) return { ok: false, error: "process is gone" };
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 0);
    } catch {
      return; // gone: nothing to escalate
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }, KILL_GRACE_MS);
  (timer as unknown as { unref?: () => void }).unref?.();
  return { ok: true };
}