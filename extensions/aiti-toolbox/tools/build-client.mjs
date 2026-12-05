#!/usr/bin/env node
/**
 * Build the JSX client bundle (Vite lib mode -> dist/aiti-toolbox.mjs).
 *
 * Vite resolves from this extension's own node_modules (an extension never
 * depends on the host's install). Source: client/src/*.tsx, config: vite.config.ts.
 *
 * Usage: node tools/build-client.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// Windows: spawning the .bin shim (extension-less sh script) fails silently, so
// run vite's real entry with node — same approach as npm scripts use internally.
const viteJs = resolve(root, "node_modules", "vite", "bin", "vite.js");
const viteBin = existsSync(viteJs) ? viteJs : "vite";

const result = spawnSync(process.execPath, [viteBin, "build", "--config", resolve(root, "vite.config.ts")], {
  cwd: root,
  stdio: "inherit",
  shell: false,
});
if (result.status !== 0) {
  console.error(`[aiti-toolbox] vite build failed (exit ${result.status}). If vite is missing: cd extensions/aiti-toolbox && npm install`);
  process.exit(result.status ?? 1);
}
