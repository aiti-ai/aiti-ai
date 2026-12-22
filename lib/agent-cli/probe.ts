/**
 * Run one CLI's version command. A probe is a short-lived process (never a full
 * agent session), bounded in time and output, and its process tree is killed on
 * timeout so a hanging CLI cannot keep a pipe open forever.
 */
import { spawn } from "node:child_process";
import { AGENT_CLI_LIMITS } from "./types.ts";
import { parseVersionOutput } from "./version.ts";

export interface ProbeSpec {
  program: string;
  programArgs?: readonly string[];
  versionArgs?: readonly string[];
  parseVersion?: (output: string) => string | null;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface ProbeResult {
  version: string | null;
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  error?: string;
}

export function probeArgv(spec: Pick<ProbeSpec, "program" | "programArgs" | "versionArgs">): string[] {
  return [spec.program, ...(spec.programArgs ?? []), ...(spec.versionArgs ?? ["--version"])];
}

/**
 * The environment a version probe runs with: the host's, minus pi-web's own
 * injected variables (a CLI must not think it was launched by a session), with
 * colour and interactivity turned off.
 */
export function probeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (/^(PI_WEB_|AITI_)/.test(key)) delete env[key];
  }
  env.NO_COLOR = "1";
  env.CI = "1";
  return env;
}

/** Windows cannot spawn a .cmd/.bat without a shell; quote every argument once. */
export function windowsCommand(
  program: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(program)) {
    return { file: program, args: [...args] };
  }
  const quote = (value: string): string => (/[\s"&|<>^()%!]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return {
    file: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", [program, ...args].map(quote).join(" ")],
  };
}

/** Kill the whole tree: the probe is spawned detached on POSIX; Windows needs taskkill. */
export function killTree(child: { pid?: number; kill(signal?: NodeJS.Signals): boolean }, platform: NodeJS.Platform = process.platform): void {
  const pid = child.pid;
  if (!pid) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    return;
  }
  if (platform === "win32") {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    } catch {
      try { child.kill(); } catch { /* already gone */ }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

/** Spawn and capture a bounded output; resolves once the process exits or is stopped. */
export function runVersionProbe(spec: ProbeSpec): Promise<ProbeResult> {
  const timeoutMs = spec.timeoutMs ?? AGENT_CLI_LIMITS.probeTimeoutMs;
  const maxOutput = spec.maxOutputBytes ?? 8192;
  const { file, args } = windowsCommand(spec.program, probeArgv(spec).slice(1));
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    let timedOut = false;
    let spawnError: Error | undefined;
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        version: timedOut ? null : parseVersionOutput(output, spec.parseVersion),
        output,
        exitCode,
        timedOut,
        ...(spawnError ? { error: spawnError.message } : timedOut ? { error: "timeout" } : {}),
      });
    };
    const collect = (chunk: Buffer): void => {
      if (output.length >= maxOutput) return;
      output += chunk.toString("utf8").slice(0, maxOutput - output.length);
    };
    const child = spawn(file, args, {
      cwd: spec.cwd,
      env: spec.env ?? probeEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", (error) => {
      spawnError = error;
      finish(null);
    });
    child.once("close", (code) => finish(code));
  });
}
