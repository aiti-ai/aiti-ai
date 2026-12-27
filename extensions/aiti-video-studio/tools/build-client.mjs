#!/usr/bin/env node
/**
 * Build the JSX client bundle (Vite lib mode -> dist/aiti-video-studio-client.mjs).
 *
 * Wraps `vite build` so vite resolves from this extension's own node_modules
 * (the extension never depends on the host's install). Sources: client/src/*.tsx;
 * config: vite.config.ts.
 *
 * Usage: node tools/build-client.mjs
 *        npm run watch   (vite build --watch; pair with the frontend rev poller for HMR)
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// On Windows, .bin/vite (extensionless sh script) silently fails to spawn (status=null).
// Run the vite.js entry through node instead - cross-platform and the same target.
const viteJs = resolve(root, "node_modules", "vite", "bin", "vite.js");
const viteBin = existsSync(viteJs) ? viteJs : "vite";

const r = spawnSync(process.execPath, [viteBin, "build", "--config", resolve(root, "vite.config.ts")], {
  cwd: root,
  stdio: "inherit",
  shell: false,
});
if (r.status !== 0) {
  console.error("[ext-jsx] vite build failed (exit " + r.status + "). If vite is missing: cd <ext> && npm install");
  process.exit(r.status ?? 1);
}
console.log("[ext-jsx] JSX client bundle -> dist/ (see vite.config.ts)");
