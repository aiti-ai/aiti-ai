import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveNodeBinary } from "./node-cli.ts";
import { mcpAdapterChildEnv } from "./mcp-adapter-probe.ts";

/**
 * `pi-mcp-adapter doctor --json` in a child process: the explicit user action
 * that connects every enabled adapter server once and reports its state. It
 * executes servers (including `!command` values), so callers must only run it
 * after an explicit confirmation. Output carries adapter-sanitized messages
 * and no configured secrets.
 */

const DOCTOR_TIMEOUT_MS = 60_000;
const DOCTOR_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface McpAdapterDoctorServerResult {
  name: string;
  state: string;
  tools: number | null;
  message?: string;
  ignoredSettings?: string;
}

export type McpAdapterDoctorRun =
  | { ok: true; results: McpAdapterDoctorServerResult[] }
  | { ok: false; reason: "unavailable" | "failed" | "timeout" };

export function runMcpAdapterDoctor(options: {
  packageRoot?: string;
  agentDir: string;
  homeDir?: string;
  cwd?: string;
  timeoutMs?: number;
}): Promise<McpAdapterDoctorRun> {
  const packageRoot = options.packageRoot;
  if (!packageRoot || !existsSync(join(packageRoot, "cli.js")) || !existsSync(join(packageRoot, "dist", "config.js"))) {
    return Promise.resolve({ ok: false, reason: "unavailable" });
  }
  const homeDir = options.homeDir ?? homedir();
  const cwd = options.cwd ?? homeDir;
  const timeoutMs = options.timeoutMs ?? DOCTOR_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let failure: McpAdapterDoctorRun | undefined;
    const finish = (result: McpAdapterDoctorRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(resolveNodeBinary(), [join(packageRoot, "cli.js"), "doctor", "--json"], {
      cwd,
      env: mcpAdapterChildEnv(options.agentDir, homeDir, packageRoot),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      failure = { ok: false, reason: "timeout" };
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      finish({ ok: false, reason: "timeout" });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output, "utf8") > DOCTOR_MAX_OUTPUT_BYTES) {
        failure = { ok: false, reason: "failed" };
        try { child.kill("SIGKILL"); } catch { /* gone */ }
        finish({ ok: false, reason: "failed" });
      }
    });
    child.on("error", () => finish(failure ?? { ok: false, reason: "failed" }));
    child.on("close", () => {
      if (failure) return finish(failure);
      try {
        const parsed = JSON.parse(output.trim()) as unknown;
        if (!Array.isArray(parsed)) return finish({ ok: false, reason: "failed" });
        const results: McpAdapterDoctorServerResult[] = [];
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          if (typeof record.name !== "string") continue;
          results.push({
            name: record.name,
            state: typeof record.state === "string" ? record.state : "failed",
            tools: typeof record.tools === "number" ? record.tools : null,
            ...(typeof record.message === "string" && record.message ? { message: record.message.slice(0, 2000) } : {}),
            ...(typeof record.ignoredSettings === "string" && record.ignoredSettings ? { ignoredSettings: record.ignoredSettings.slice(0, 2000) } : {}),
          });
        }
        finish({ ok: true, results });
      } catch {
        finish({ ok: false, reason: "failed" });
      }
    });
  });
}
