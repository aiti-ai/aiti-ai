#!/usr/bin/env node
/**
 * Builds the client bundle: client/src/entry.tsx → dist/aiti-search-everywhere.mjs.
 *
 * Runs vite's JS entry directly (the .bin shim spawns with status=null on
 * Windows), resolving vite from this extension first and the repo's shared
 * extensions/node_modules second.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const viteJs = resolve(root, "node_modules", "vite", "bin", "vite.js");
const viteBin = existsSync(viteJs)
  ? viteJs
  : resolve(createRequire(import.meta.url).resolve("vite/package.json"), "..", "bin", "vite.js");

const result = spawnSync(process.execPath, [viteBin, "build", "--config", resolve(root, "vite.config.ts")], {
  cwd: root,
  stdio: "inherit",
  shell: false,
});
if (result.status !== 0) {
  console.error(`[aiti-search-everywhere] vite build failed (exit ${result.status}); install vite in the extension or the shared extensions root`);
  process.exit(result.status ?? 1);
}
console.log("[aiti-search-everywhere] client bundle → dist/aiti-search-everywhere.mjs");
