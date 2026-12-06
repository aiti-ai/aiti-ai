/**
 * aiti-channels · proc-runner — detached process runner for cc-connect instances.
 *
 * Modeled on the pi-web host runner (lib/agent-starter/runner.ts) but scoped to
 * long-lived daemons: the wrapper PROGRAM is intentionally NOT reused (it is
 * session semantics — socket child hosting + idle reap would reap an idle
 * cc-connect); we only borrow the runner decision matrix.
 *
 * Three runner kinds (decided ONCE per start, spawn itself never branches):
 *   systemd-run  Linux with a reachable user manager: a transient user unit
 *                (`aiti-cc-<instanceId>`) in user.slice — immune to pi-web
 *                service restarts (that kills pi-web's cgroup, not the user
 *                manager's). Stop = `systemctl --user stop` (cgroup-wide kill,
 *                graceful TimeoutStopSec). Logs still go to the instance log
 *                file via StandardOutput/Error=append:.
 *   plain        macOS / containers / no systemd user manager: detached spawn
 *                with its own session (the historical behavior; survives a
 *                pi-web restart but not a cgroup-wide kill of pi-web's unit).
 *   windows-cim  Windows has no setsid: Win32_Process.Create starts the
 *                process outside the caller's console/job (the only mechanism
 *                that survived there; probed 2026-09). Log redirection via a
 *                `cmd /c ... >> log 2>&1` wrapper; stop stays taskkill /T /F.
 *
 * Overrides: AITI_CC_RUNNER=systemd|plain forces one (verification matrix
 * semantics, same as PI_AGENT_STARTER_RUNNER on the host side).
 *
 * Dual-regime migration: instances started by the old setsid+pid-file path are
 * still recognized (pid file + findRunning); the next restart naturally lands
 * on the systemd kind. Runtime regime is recorded in <dataDir>/runtime.json.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { platform } from "node:os";

export type RunnerKind = "systemd-run" | "plain" | "windows-cim";

export type RunnerProbe = {
  kind: RunnerKind;
  /** Env overrides the launcher needs (systemd user bus coordinates). */
  env: Record<string, string>;
  /** Human-readable explanation (logged once per start). */
  detail: string;
};

/** Coordinates of this user's systemd user manager (logind keeps it alive). */
export function userManagerEnv(uid?: number): Record<string, string> {
  if (uid === undefined) return {};
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const bus = join(runtimeDir, "bus");
  if (!existsSync(runtimeDir) || !existsSync(bus)) return {};
  return {
    XDG_RUNTIME_DIR: runtimeDir,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${bus}`,
  };
}

function probeSystemdRunAlive(env: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "is-system-running"], {
 windowsHide: true, env: { ...process.env, ...env }, timeout: 4000 }, (err, stdout) => {
      if (err) {
        // "degraded" still means the manager answers D-Bus; only a hard failure
        // (no bus / no manager) disqualifies the runner.
        const state = String(stdout ?? "").trim();
        resolve(state === "degraded" || state === "starting");
        return;
      }
      resolve(true);
    });
  });
}

/**
 * Pure decision matrix (unit-tested): given platform/bin/bus facts, pick the
 * runner kind. Order matches the host runner: forced > windows-cim > non-linux
 * plain > systemd-run probe > plain.
 */
export function decideRunner(facts: {
  platform: NodeJS.Platform;
  forced?: string;
  hasSystemdRunBin: boolean;
  hasUserBus: boolean;
  managerAlive: boolean;
}): { kind: RunnerKind; detail: string } {
  const forced = (facts.forced || "").trim().toLowerCase();
  if (forced === "systemd") return { kind: "systemd-run", detail: "forced by AITI_CC_RUNNER=systemd" };
  if (forced === "plain") return { kind: "plain", detail: "forced by AITI_CC_RUNNER=plain" };
  if (facts.platform === "win32") return { kind: "windows-cim", detail: "windows: Win32_Process.Create (no console/job inheritance)" };
  if (facts.platform !== "linux") return { kind: "plain", detail: `platform ${facts.platform} (no systemd user manager)` };
  if (!facts.hasSystemdRunBin) return { kind: "plain", detail: "systemd-run not installed" };
  if (!facts.hasUserBus) return { kind: "plain", detail: "systemd user manager unreachable (no /run/user/<uid>/bus)" };
  if (!facts.managerAlive) return { kind: "plain", detail: "systemd user manager not answering" };
  return { kind: "systemd-run", detail: "systemd user manager reachable" };
}

/** Async probe wrapper around decideRunner (never throws; degrades to plain).
 *  Liveness is verified AFTER the static matrix (async can't feed the pure
 *  decide): assume-alive first, then downgrade when the manager won't answer. */
export async function probeRunner(): Promise<RunnerProbe> {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const env = userManagerEnv(uid);
  const facts = {
    platform: platform(),
    forced: process.env.AITI_CC_RUNNER,
    hasSystemdRunBin: existsSync("/usr/bin/systemd-run") || existsSync("/bin/systemd-run"),
    hasUserBus: Object.keys(env).length > 0,
    managerAlive: true, // assumption — verified by the live probe below
  };
  const decided = decideRunner(facts);
  if (decided.kind !== "systemd-run") return { kind: decided.kind, env, detail: decided.detail };
  const alive = await probeSystemdRunAlive(env);
  return alive
    ? { kind: "systemd-run", env, detail: decided.detail }
    : { kind: "plain", env, detail: "systemd user manager not answering" };
}

/** Transient unit name for an instance (stable per instance id, systemd-safe).
 *  AITI_CC_UNIT_SUFFIX disambiguates multiple pi-web instances on one host:
 *  two servers both running instance "default" would otherwise fight over the
 *  same transient unit name (unitBusy) — set e.g. AITI_CC_UNIT_SUFFIX=-rec on
 *  the secondary server. Default empty = legacy names, no migration. */
export function unitNameFor(instanceId: string): string {
  const safe = String(instanceId || "default").replace(/[^A-Za-z0-9:_.\-]/g, "_").slice(0, 120);
  const suffix = String(process.env.AITI_CC_UNIT_SUFFIX || "").replace(/[^A-Za-z0-9:_.\-]/g, "");
  return `aiti-cc-${safe}${suffix}`;
}

/** Is a transient unit still loaded (active or on its way there/out)? A unit
 *  whose name is taken must not be spawned again (systemd-run would refuse). */
export function unitBusy(unit: string, env: Record<string, string> = {}): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "is-active", unit], {
 windowsHide: true, env: { ...process.env, ...env }, timeout: 4000 }, (_err, stdout) => {
      const state = String(stdout ?? "").trim();
      resolve(state === "active" || state === "activating" || state === "reloading" || state === "deactivating");
    });
  });
}

export type LaunchOpts = {
  bin: string;
  config: string;
  logFile: string;
  unit: string;
  env: Record<string, string>;
};

/** Start under a transient systemd user unit; the launcher exits immediately
 *  and the daemon lives in user.slice. stdout/stderr append to the instance
 *  log file so the panel log tab keeps working across regimes. */
export function launchSystemd(o: LaunchOpts): Promise<{ unit: string }> {
  const args = [
    "--user", "--quiet", "--collect",
    "--unit", o.unit,
    "--property", "Type=simple",
    "--property", "TimeoutStopSec=10",
    "--property", "KillMode=mixed",
    "--property", `StandardOutput=append:${o.logFile}`,
    "--property", `StandardError=append:${o.logFile}`,
    // Pin PATH from the caller (pi-web env carries the user bin dirs: claude,
    // codex, …). The systemd user manager's own PATH is the distro default and
    // resets whenever the manager restarts — an agent CLI then goes missing and
    // the instance dies at agent creation (2026-12-02 win-k4, claudecode).
    // --setenv NAME=VALUE (equals form): older systemd builds reject the
    // two-arg form — systemd-run then parses VALUE as the command and fails
    // with "Failed to find executable <PATH>" (2026-12-03 wind-k4, systemd 247)
    ...(process.env.PATH ? ["--setenv", "PATH=" + process.env.PATH] : []),
    "--",
    o.bin, "-config", o.config,
  ];
  return new Promise((resolve, reject) => {
    execFile("systemd-run", args, {
 windowsHide: true, env: { ...process.env, ...o.env }, timeout: 15000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`systemd-run failed: ${err.message}${stderr ? ` (${String(stderr).trim()})` : ""}`));
      else resolve({ unit: o.unit });
    });
  });
}

/** Windows detached start via Win32_Process.Create (outside console/job);
 *  log redirection via a cmd wrapper (CIM cannot redirect stdio itself). */
export function launchWindowsCim(o: LaunchOpts): Promise<{ launcherPid?: number }> {
  // MSVCRT/CommandLineToArgvW quoting: backslash runs preceding a quote are doubled
  // and the quote becomes \" — backslashes elsewhere (e.g. Windows paths) stay as-is.
  // Linear char walk (the old /(\\*)"/g replace backtracked quadratically on long
  // backslash runs): a run is doubled only when a quote follows; a trailing run
  // with no quote stays verbatim, exactly like the old replace.
  const quote = (arg: string) => {
    let out = '"';
    let bs = 0;
    const s = String(arg);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\\") { bs++; continue; }
      if (ch === '"') out += "\\".repeat(bs * 2) + '\\"';
      else out += "\\".repeat(bs) + ch;
      bs = 0;
    }
    return out + "\\".repeat(bs) + '"';
  };
  const inner = [quote(o.bin), "-config", quote(o.config), ">>", quote(o.logFile), "2>&1"].join(" ");
  // cmd /c quote handling (2026-12-02 win/24 log-redirect matrix): with a
  // single outer pair (`cmd /c "bin" args >> "log"`) the redirect silently
  // never materializes; the classic DOUBLE outer pair makes cmd strip one
  // level and run the line with redirects intact (v2 in the on-host matrix —
  // the only form whose log file actually appeared).
  const commandLine = `cmd /c "${inner}"`;
  // ShowWindow=0 (SW_HIDE) on the startup info keeps the console window that
  // cmd.exe creates from flashing on the user's desktop. The CIM variant of
  // Win32_Process.Create rejects ProcessStartupInformation (0x80041005), so
  // use the legacy [wmiclass] API (present in Windows PowerShell 5.1) and fall
  // back to CIM on hosts where it is gone (pwsh 7) — there the flash remains
  // but the start still succeeds.
  const cl = commandLine.replace(/'/g, "''");
  const ps = [
    "$ErrorActionPreference='Stop'",
    "try {",
    "  $startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
    "  $startup.ShowWindow = 0",
    `  $r = ([wmiclass]'Win32_Process').Create('${cl}', $null, $startup)`,
    "} catch {",
    `  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cl}' }`,
    "}",
    "Write-Output $r.ProcessId",
  ].join("\n");
  return new Promise((resolve, reject) => {
    execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
 windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`Win32_Process.Create failed: ${err.message}${stderr ? ` (${String(stderr).trim()})` : ""}`));
      else {
        const pid = Number(String(stdout).trim().split(/\s+/).pop());
        resolve(Number.isFinite(pid) && pid > 0 ? { launcherPid: pid } : {});
      }
    });
  });
}

/** plain detached spawn (macOS/containers/fallback) — the historical path:
 *  own session, stdio appended to the instance log file, unref'ed. */
export function launchPlain(o: LaunchOpts): Promise<{ pid: number }> {
  return new Promise((resolve, reject) => {
    let fd: number;
    try {
      mkdirSync(dirname(o.logFile), { recursive: true });
      fd = openSync(o.logFile, "a");
    } catch (e) {
      reject(e as Error);
      return;
    }
    const child = spawn(o.bin, ["-config", o.config], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, ...o.env },
      windowsHide: true, // win32: detached console programs open a visible window in service context — suppress
      cwd: "/",
    });
    child.unref();
    closeSync(fd);
    child.on("error", reject);
    // pid is available synchronously; resolve on next tick so spawn errors
    // (ENOENT etc.) have a chance to surface first.
    setImmediate(() => resolve({ pid: child.pid || 0 }));
  });
}

/** Stop a transient unit and wait for systemctl to accept the stop. */
export function stopUnitAndWait(unit: string, env: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "stop", unit], {
 windowsHide: true, timeout: 12_000, env: { ...process.env, ...env } }, () => resolve());
  });
}

/** Best-effort stop of a half-started launcher (ready-wait timeout path). */
export function stopLauncher(kind: RunnerKind, unit: string | undefined, pid: number | undefined, env: Record<string, string> = {}): void {
  if (kind === "systemd-run" && unit) {
    execFile("systemctl", ["--user", "stop", unit], {
 windowsHide: true, timeout: 5000, env: { ...process.env, ...env } }, () => {
      /* best effort: the unit may already be gone */
    });
    return;
  }
  if (pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

// ---------- runtime regime registry (<dataDir>/runtime.json) ----------

export type RuntimeRegime = {
  runner: RunnerKind;
  unit?: string;
  pid?: number;
  startedAt: string;
};

export function runtimeFile(dataDir: string): string {
  return join(dataDir, "runtime.json");
}

export function readRuntime(dataDir: string): RuntimeRegime | null {
  try {
    const raw = readFileSync(runtimeFile(dataDir), "utf8");
    const d = JSON.parse(raw);
    if (!d || typeof d !== "object" || !d.runner) return null;
    return d as RuntimeRegime;
  } catch {
    return null;
  }
}

export function writeRuntime(dataDir: string, r: RuntimeRegime): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(runtimeFile(dataDir), JSON.stringify(r, null, 2));
}

export function clearRuntime(dataDir: string): void {
  try { rmSync(runtimeFile(dataDir), { force: true }); } catch { /* ignore */ }
}
