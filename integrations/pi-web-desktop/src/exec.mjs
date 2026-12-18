// Small process helpers shared by the launcher modules. They exist so the
// lifecycle code can be tested with injected fakes instead of real processes.

import { spawn } from "node:child_process";
import { spawnableCommand } from "./runtime.mjs";

/** Run a command to completion, collecting output. Never rejects: a spawn
 * error is reported as `{ code: -1 }` so callers can treat it like any other
 * failed attempt. A bare command name is resolved to a spawnable binary first
 * (Windows package-manager shims). */
export function runCommand(cmd, args, { cwd, env = process.env, windowsHide = true, windowsVerbatimArguments = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(spawnableCommand(cmd, { env }), args, { cwd, env, windowsHide, windowsVerbatimArguments, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => resolve({ code: -1, stdout, stderr: stderr + String(error?.message || error) }));
    child.on("exit", (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr, signal }));
  });
}
