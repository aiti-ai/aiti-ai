#!/usr/bin/env node
/**
 * Executable shim: make the TypeScript-backed CLI run in every install layout.
 *
 * Three loader situations, in order:
 *   1. Node with native type stripping enabled (process.features.typescript) —
 *      works from a source checkout / deployed extension tree.
 *   2. Inside node_modules (npm-installed package): Node refuses to strip types
 *      there (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING) — fall back to jiti,
 *      which transpiles the server/*.ts graph in pure JS.
 *   3. Older Node without native stripping and without the flag — respawn once
 *      with --experimental-strip-types; if the tree is still under node_modules
 *      the jiti fallback in loadCli() catches it.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

async function loadCli() {
  try {
    return await import("./main.mjs");
  } catch (e) {
    if (e?.code !== "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING") throw e;
    let jitiMod = null;
    try { jitiMod = await import("jiti"); } catch { /* not installed */ }
    const createJiti = jitiMod?.createJiti;
    if (!createJiti) {
      throw new Error(
        "this CLI ships TypeScript sources; under node_modules Node needs jiti to load them. " +
        "Install it with: npm i jiti  (or run the CLI from a pi-web deployment / source checkout)",
      );
    }
    const jitiInst = createJiti(import.meta.url);
    return await jitiInst.import("./main.mjs");
  }
}

const run = async () => {
  const { runCli } = await loadCli();
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    process.stderr.write(`[error] ${e?.message || e}\n`);
    process.exitCode = 1;
  });
};

if (process.features?.typescript) {
  await run();
} else if (!process.env.AITI_VS_CLI_BOOTSTRAPPED) {
  const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, AITI_VS_CLI_BOOTSTRAPPED: "1" },
  });
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
} else {
  await run();
}
