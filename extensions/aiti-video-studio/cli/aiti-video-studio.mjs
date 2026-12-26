#!/usr/bin/env node
/** Executable shim: enable TypeScript stripping on Node versions that need the flag. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.features?.typescript) {
  const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, AITI_VS_CLI_BOOTSTRAPPED: "1" },
  });
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
} else {
  const { runCli } = await import("./main.mjs");
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    process.stderr.write(`[error] ${e?.message || e}\n`);
    process.exitCode = 1;
  });
}
