/**
 * post-complete.mjs — cleanup-phase script loader for `setup.postComplete`
 * (the launch.json `postDebugTask` analog), shared by runner.mjs (browser surface)
 * and system-runner.mjs (desktop surface).
 *
 * Same trusted `scripts/*.mjs` channel as `script` steps: containment inside the
 * project's scripts/ dir, no symlinks, .mjs only, size cap. The project trust gate
 * itself lives on the server (server/scripts.ts assertScriptsRunnable), not here.
 */
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolveRunnerScript as resolveSharedScript } from "./shared-path.mjs";

export function resolveRunnerScript(projectDir, modulePath, sharedRoot) {
  return resolveSharedScript(projectDir, modulePath, sharedRoot);
}

/**
 * Run the postComplete cleanup script while the setup services are still up.
 * `ctx` is built by runner/env-setup.mjs cleanupEnvironment (services/policy/paths/log/cleanPath).
 */
export async function runPostCompleteScript(pc, job, ctx) {
  const file = resolveRunnerScript(job.projectDir, pc.module, job.sharedRoot);
  const url = pathToFileURL(file).href + `?v=${Math.round(statSync(file).mtimeMs)}`;
  const mod = await import(url);
  const entry = pc.entry ? String(pc.entry) : "cleanup";
  const fn = typeof mod[entry] === "function" ? mod[entry] : (typeof mod.run === "function" ? mod.run : null);
  if (!fn) throw new Error(`postComplete export not found: ${pc.module}#${entry}`);
  const timeoutMs = Math.max(1000, Math.min(120000, Number(pc.timeoutMs) || 30000));
  let timer;
  try {
    await Promise.race([
      Promise.resolve(fn(ctx)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`postComplete timeout after ${timeoutMs}ms: ${pc.module}`)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
