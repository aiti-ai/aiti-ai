/**
 * Raising a GUI window from a server process.
 *
 * A window only appears on a desktop someone is looking at, and the process
 * serving Pi Web is often not in one: Windows services and SSH sessions run in
 * session 0, Linux system services have no DISPLAY, a macOS LaunchDaemon lives
 * outside the Aqua session. Spawning a file manager there succeeds and shows
 * nothing, which is why this module asks where the desktop is before it runs
 * anything, and hands the command to the OS's own bridge when it is elsewhere:
 *
 * - Windows: a one-shot scheduled task with an interactive principal (what
 *   `schtasks /it` does, without the password prompt schtasks raises when the
 *   server runs as SYSTEM), started once and removed. Verified from session 0
 *   as both SYSTEM and the desktop user's own account.
 * - Linux: the desktop's DISPLAY / XAUTHORITY / XDG_RUNTIME_DIR / session bus,
 *   read from the X server's own command line and the runtime dir, plus
 *   `runuser` when the desktop belongs to another user and we are root.
 * - macOS: `launchctl asuser` into the console user's GUI bootstrap (root
 *   only); the desktop user's own `open` already reaches the same session.
 *
 * `none` is an answer, not a failure: a headless server has nowhere to put a
 * window, and saying so beats a button that silently does nothing.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";

/** Why this machine has no window to raise. */
export type DesktopAbsence =
  /** No user is logged in at a graphical desktop. */
  | "no-desktop-session"
  /** A desktop exists, but it belongs to another user and we lack the rights. */
  | "no-bridge";

/** Where the window has to be raised. */
export type DesktopHost =
  /** This process already runs in the desktop session. */
  | { kind: "here"; env?: Record<string, string> }
  /** Windows: a one-shot task in the desktop user's interactive session. */
  | { kind: "windows-task"; sessionId: number; user: string }
  /** macOS: root, delivering into the console user's GUI bootstrap. */
  | { kind: "launchd-asuser"; uid: number; user: string }
  /** Linux: root, delivering as the desktop's own user. */
  | { kind: "linux-user"; uid: number; user: string; env: Record<string, string> }
  /** No desktop to raise a window on. */
  | { kind: "none"; reason: DesktopAbsence; detail?: string };

/** The command a bridge delivers, in its own argument form. */
export interface DesktopRun {
  command: string;
  args: string[];
}

// ─────────────────────────── Windows ───────────────────────────

/** A PowerShell single-quoted literal: only `'` needs doubling. */
export function psLiteral(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

/** One argument of a scheduled task's action: quoted when it holds a space. */
export function windowsTaskArgument(arg: string): string {
  return arg === "" || /\s/.test(arg) ? '"' + arg + '"' : arg;
}

/**
 * The probe: is this process in the desktop's session, and if not, whose is it?
 * Prints `here`, `none`, or `elsewhere|<session id>|<DOMAIN\user>`.
 */
export function windowsProbeScript(): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    // Windows PowerShell writes stdout in the console code page otherwise, and
    // an account name is not ASCII anywhere.
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$me = [System.Diagnostics.Process]::GetCurrentProcess().SessionId",
    // Session 0 is where services run; an explorer.exe there is nobody's desktop.
    "$shell = @(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -ne 0 })",
    "if ($shell.Count -eq 0) { 'none'; exit 0 }",
    "$sid = $shell[0].SessionId",
    "if ($sid -eq $me) { 'here'; exit 0 }",
    // The owner of the shell is the account the window must run as
    // (Win32_ComputerSystem reports the console user, which RDP makes wrong).
    "$user = ''",
    "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $shell[0].Id) -ErrorAction SilentlyContinue",
    "if ($p) {",
    "  $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue",
    "  if ($o.User) { $user = $o.Domain + '\\' + $o.User }",
    "}",
    "if (-not $user) { $user = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).UserName }",
    "if (-not $user) { 'none'; exit 0 }",
    "'elsewhere|' + $sid + '|' + $user",
  ].join("\n");
}

/** Reads windowsProbeScript()'s answer. */
export function parseWindowsProbe(stdout: string): DesktopHost {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  // PowerShell may put progress records (CLIXML) or a banner around the answer,
  // so the last line that is one of ours wins, not the last line of output.
  for (let i = lines.length - 1; i >= 0; i--) {
    const answer = lines[i];
    if (answer === "here") return { kind: "here" };
    if (answer === "none") return { kind: "none", reason: "no-desktop-session" };
    const elsewhere = /^elsewhere\|(\d+)\|(.+)$/.exec(answer);
    if (elsewhere) return { kind: "windows-task", sessionId: Number(elsewhere[1]), user: elsewhere[2] };
  }
  return { kind: "none", reason: "no-desktop-session", detail: "no answer" };
}

/**
 * The bridge: register a task that runs `command args` as the desktop user with
 * an interactive token, start it, then remove the definition.
 *
 * `-LogonType Interactive` stores no password (the task uses the token of the
 * logged-on user), which is what lets a SYSTEM service raise a window in
 * somebody else's session. The definition is dropped only after the instance
 * is on record: unregistering first would cancel a run that had not started.
 */
export function windowsTaskScript(opts: {
  user: string;
  command: string;
  args: string[];
  taskName?: string;
}): string {
  const name = opts.taskName ?? "pi-web-desktop-open";
  const argument = opts.args.map(windowsTaskArgument).join(" ");
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    `$name = ${psLiteral(name)}`,
    `$action = New-ScheduledTaskAction -Execute ${psLiteral(opts.command)}${argument ? ` -Argument ${psLiteral(argument)}` : ""}`,
    `$principal = New-ScheduledTaskPrincipal -UserId ${psLiteral(opts.user)} -LogonType Interactive`,
    "Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Force | Out-Null",
    "$t0 = Get-Date",
    "try {",
    "  Start-ScheduledTask -TaskName $name",
    // PowerShell has no event for "the instance started": poll the recorded run
    // time, bounded, before the definition goes away.
    "  for ($i = 0; $i -lt 50; $i++) {",
    "    Start-Sleep -Milliseconds 100",
    "    $info = Get-ScheduledTaskInfo -TaskName $name",
    "    if ($info.LastRunTime -and $info.LastRunTime -ge $t0.AddSeconds(-2)) { break }",
    "  }",
    "} finally {",
    "  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue",
    "}",
  ].join("\n");
}

// ─────────────────────────── Linux ───────────────────────────

/** What the Linux probe found about the desktop it will deliver to. */
export interface LinuxDesktopFacts {
  /** The X display an X server answers on, when there is one. */
  display: number | null;
  /** The Wayland socket in the runtime dir; only used when there is no X. */
  waylandSocket: string | null;
  /** The XAUTHORITY cookie file, when one was found. */
  xauthority: string | null;
  /** The desktop user's runtime dir (`/run/user/<uid>`), when it exists. */
  runtimeDir: string | null;
  /** The desktop user's session bus (`/run/user/<uid>/bus`), when it exists. */
  sessionBus: string | null;
}

/**
 * The variables a service-started process lacks and a GUI launch needs.
 * Without them `xdg-open` has no display to talk to and fails silently.
 */
export function linuxDesktopEnv(facts: LinuxDesktopFacts): Record<string, string> {
  const env: Record<string, string> = {};
  if (facts.display !== null) env.DISPLAY = `:${facts.display}`;
  if (facts.waylandSocket) env.WAYLAND_DISPLAY = facts.waylandSocket;
  if (facts.xauthority) env.XAUTHORITY = facts.xauthority;
  if (facts.runtimeDir) env.XDG_RUNTIME_DIR = facts.runtimeDir;
  if (facts.sessionBus) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${facts.sessionBus}`;
  return env;
}

// ─────────────────────────── probes ───────────────────────────

const X_SOCKET_DIR = "/tmp/.X11-unix";

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function statOrNull(path: string): Promise<{ uid: number } | null> {
  try {
    const info = await stat(path);
    return { uid: info.uid };
  } catch {
    return null;
  }
}

/** A user name for a uid, straight from /etc/passwd (no subprocess). */
export function unixUserName(uid: number, passwd: string | null = null): string | null {
  let text = passwd;
  if (text === null) {
    try {
      text = readFileSync("/etc/passwd", "utf8");
    } catch {
      return null;
    }
  }
  for (const line of text.split("\n")) {
    const fields = line.split(":");
    if (fields.length > 2 && Number(fields[2]) === uid) return fields[0];
  }
  return null;
}

/** The command lines of running processes (empty when `ps` is not there). */
async function processArguments(): Promise<string[]> {
  try {
    const stdout = await execText("ps", ["-Ao", "args="], 5000);
    return stdout.split("\n");
  } catch {
    return [];
  }
}

async function probeLinuxDesktop(ourUid: number): Promise<DesktopHost> {
  const names = await listDir(X_SOCKET_DIR);
  const sockets = names
    .map((name) => /^X(\d+)$/.exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]))
    .sort((a, b) => a - b);

  const args = await processArguments();
  // A real Xorg is a desktop; Xvfb/Xvnc is a virtual screen some test left behind.
  const xorg = args.find((line) => /\bXorg\b/.test(line) && !/Xvfb|Xvnc|grep/.test(line));
  const named = xorg ? Number(/:(\d+)/.exec(xorg)?.[1] ?? Number.NaN) : Number.NaN;
  // Xorg started with -displayfd names no display; the socket directory is the
  // only record of which numbers exist, and the virtual ones are excluded by
  // preferring the lowest — a desktop is at :0/:1, not at a test's :99.
  const display = Number.isFinite(named) && sockets.includes(named)
    ? named
    : (sockets.length ? sockets[0] : null);

  let waylandSocket: string | null = null;
  let desktopUid = ourUid;
  if (display !== null) {
    const owner = await statOrNull(`${X_SOCKET_DIR}/X${display}`);
    if (owner) desktopUid = owner.uid;
  } else {
    // No X server: the compositor's own socket, and the user whose runtime dir holds it.
    for (const entry of await listDir("/run/user")) {
      if (!/^\d+$/.test(entry)) continue;
      const dir = `/run/user/${entry}`;
      const socket = (await listDir(dir)).find((name) => /^wayland-\d+$/.test(name));
      if (!socket) continue;
      const owner = await statOrNull(`${dir}/${socket}`);
      waylandSocket = socket;
      desktopUid = owner?.uid ?? Number(entry);
      break;
    }
  }

  if (display === null && !waylandSocket) {
    return { kind: "none", reason: "no-desktop-session" };
  }

  const runtimeDir = `/run/user/${desktopUid}`;
  const runtime = (await statOrNull(runtimeDir)) ? runtimeDir : null;
  const bus = runtime && (await statOrNull(`${runtimeDir}/bus`)) ? `${runtimeDir}/bus` : null;
  // The cookie the X server itself was started with beats any guess; the
  // per-user files are the fallbacks (GDM keeps its own under the runtime dir).
  const authFromArgs = xorg ? /-auth\s+(\S+)/.exec(xorg)?.[1] ?? null : null;
  const authCandidates = [
    authFromArgs,
    runtime ? `${runtimeDir}/gdm/Xauthority` : null,
    `${process.env.HOME ?? ""}/.Xauthority`,
  ].filter((path): path is string => !!path && existsSync(path));

  const env = linuxDesktopEnv({
    display,
    waylandSocket,
    xauthority: authCandidates[0] ?? null,
    runtimeDir: runtime,
    sessionBus: bus,
  });

  if (desktopUid === ourUid) return { kind: "here", env };
  const user = unixUserName(desktopUid);
  if (ourUid !== 0 || !user) {
    return { kind: "none", reason: "no-bridge", detail: `desktop runs as uid ${desktopUid}` };
  }
  return { kind: "linux-user", uid: desktopUid, user, env };
}

/** The macOS probe: `/dev/console` is owned by whoever sits at the GUI. */
async function probeMacDesktop(ourUid: number): Promise<DesktopHost> {
  let owner = "";
  let ownerUid = Number.NaN;
  try {
    const [user, uid] = (await execText("stat", ["-f", "%Su %u", "/dev/console"], 5000)).trim().split(/\s+/);
    owner = user ?? "";
    ownerUid = Number(uid);
  } catch {
    // `stat` missing or refused on a machine we cannot read: try the launch
    // rather than refusing one that worked before this probe existed.
    return { kind: "here" };
  }
  if (!owner || owner === "root" || !Number.isFinite(ownerUid)) {
    return { kind: "none", reason: "no-desktop-session" };
  }
  if (ownerUid === ourUid) return { kind: "here" };
  if (ourUid === 0) return { kind: "launchd-asuser", uid: ownerUid, user: owner };
  return { kind: "none", reason: "no-bridge", detail: `desktop runs as ${owner}` };
}

async function probeWindowsDesktop(): Promise<DesktopHost> {
  try {
    const stdout = await execText("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodeCommand(windowsProbeScript())], 20_000);
    return parseWindowsProbe(stdout);
  } catch {
    // No PowerShell or a blocked cmdlet: attempt the direct launch, which is
    // what every earlier version did and is enough in a desktop session.
    return { kind: "here" };
  }
}

/** Runs a bridge command and reports its exit status as a message. */
async function execText(command: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, windowsHide: true, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message).trim();
        reject(new Error(`${command}: ${detail || error.message}`));
        return;
      }
      resolve(String(stdout));
    });
  });
}

/** base64 of UTF-16LE, which is what `-EncodedCommand` reads. */
function encodeCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

// ─────────────────────────── the desktop ───────────────────────────

const LIVE_TTL_MS = 5 * 60_000;
/** A missing desktop is retried soon: logging in should not need a restart. */
const ABSENT_TTL_MS = 10_000;
let cached: { at: number; platform: string; host: DesktopHost } | null = null;

/**
 * Where a window can be raised, probed once and remembered briefly. The answer
 * changes when a user logs in or out, never per request.
 * @param platform A Node `process.platform` value
 * @param env The environment that tells WSL (and a desktop session) apart
 * @param options `refresh` probes again, e.g. before answering a user action
 */
export async function desktopHost(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  options: { refresh?: boolean } = {},
): Promise<DesktopHost> {
  const fresh = cached && cached.platform === platform
    && Date.now() - cached.at < (cached.host.kind === "none" ? ABSENT_TTL_MS : LIVE_TTL_MS);
  if (!options.refresh && fresh) return cached!.host;

  const ourUid = typeof process.getuid === "function" ? process.getuid() : 0;
  let host: DesktopHost;
  if (platform === "linux") {
    // Inside WSL, `process.platform` is linux but Windows' Explorer answers
    // through interop, exactly as it does from any Linux desktop.
    host = env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME
      ? { kind: "here" }
      : await probeLinuxDesktop(ourUid);
  } else if (platform === "darwin") {
    host = await probeMacDesktop(ourUid);
  } else if (platform === "win32") {
    host = await probeWindowsDesktop();
  } else {
    host = { kind: "none", reason: "no-bridge", detail: platform };
  }
  cached = { at: Date.now(), platform, host };
  return host;
}

/** Drops the remembered answer (tests, and after a bridge fails). */
export function forgetDesktopHost(): void {
  cached = null;
}

function spawnDetached(command: string, args: string[], env?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** spawnDetached() with the first path of `candidates` the spawn accepts. */
async function spawnDetachedFirst(candidates: string[], args: string[]): Promise<void> {
  let lastError: unknown = null;
  for (const command of candidates) {
    try {
      await spawnDetached(command, args);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("spawn failed");
}

/** One launch at a time on Windows: the bridge reuses a single task name. */
let windowsQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs `run` on the desktop: directly here, or through the platform's bridge.
 * Resolves once the window's own process (or the bridge) has started.
 */
export async function runOnDesktop(host: DesktopHost, run: DesktopRun): Promise<void> {
  switch (host.kind) {
    case "here":
      return spawnDetached(run.command, run.args, host.env);
    case "windows-task": {
      const script = windowsTaskScript({ user: host.user, command: run.command, args: run.args });
      const task = windowsQueue.then(() => execText(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodeCommand(script)],
        30_000,
      ));
      windowsQueue = task.catch(() => undefined);
      return task.then(() => undefined);
    }
    case "launchd-asuser":
      // asuser puts the child in the console user's GUI bootstrap; sudo drops
      // the root identity so the window belongs to the user who sees it.
      return spawnDetached("launchctl", [
        "asuser", String(host.uid),
        "sudo", "-n", "-u", host.user,
        run.command, ...run.args,
      ]);
    case "linux-user":
      // runuser lives in sbin, which a service's PATH does not always hold.
      return spawnDetachedFirst(["runuser", "/usr/sbin/runuser", "/sbin/runuser"], [
        "-u", host.user, "--",
        "env", ...Object.entries(host.env).map(([key, value]) => `${key}=${value}`),
        run.command, ...run.args,
      ]);
    case "none":
      throw new Error(host.reason);
  }
}
