// Small process helpers shared by the launcher modules. They exist so the
// lifecycle code can be tested with injected fakes instead of real processes.

import { spawn } from "node:child_process";
import { runtimeCommand, spawnableCommand } from "./runtime.mjs";

/** Run a command to completion, collecting output. Never rejects — not even
 * for a spawn that throws synchronously (Windows refuses `.cmd` without a
 * shell): a failure is reported as `{ code: -1 }` so callers can treat it like
 * any other failed attempt. A bare command name is resolved to a spawnable
 * binary first, and a leftover `.cmd` shim goes through cmd.exe. */
export function runCommand(cmd, args, { cwd, env = process.env, windowsHide = true, windowsVerbatimArguments, spawnFn = spawn } = {}) {
  return new Promise((resolve) => {
    const wrapped = runtimeCommand(spawnableCommand(cmd, { env }), args);
    // An explicit flag wins (a caller may hand us a cmd.exe wrapper it built itself).
    const verbatim = windowsVerbatimArguments ?? wrapped.windowsVerbatimArguments ?? false;
    let child;
    try {
      child = spawnFn(wrapped.cmd, wrapped.args, { cwd, env, windowsHide, windowsVerbatimArguments: verbatim, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: String(error?.message || error) });
      return;
    }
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
