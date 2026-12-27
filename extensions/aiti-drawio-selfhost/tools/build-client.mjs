#!/usr/bin/env node
/**
 * Build the aiti-drawio-selfhost client bundle (Vite lib mode).
 *
 * Wraps `vite build` so vite resolves from the extension's own node_modules or
 * the checkout root (node_modules is hoisted in this monorepo); the extension's
 * node_modules/@aiti-ai/ext-shared link resolves the shared helper bundled into
 * the entry (aiti-editor-inject).
 *
 * Usage: node tools/build-client.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function findViteEntry() {
  const local = resolve(root, "node_modules", "vite", "bin", "vite.js");
  if (existsSync(local)) return local;
  try {
    const req = createRequire(join(root, "package.json"));
    const pkg = req.resolve("vite/package.json");
    return resolve(dirname(pkg), "bin", "vite.js");
  } catch {
    return null;
  }
}

const viteBin = findViteEntry();
if (!viteBin || !existsSync(viteBin)) {
  console.error("[aiti-drawio-selfhost] vite not found - run 'npm install' in the repo root or the extension dir");
  process.exit(1);
}

const r = spawnSync(process.execPath, [viteBin, "build", "--config", resolve(root, "vite.config.ts")], {
  cwd: root,
  stdio: "inherit",
  shell: false,
});
if (r.status !== 0) {
  console.error("[aiti-drawio-selfhost] vite build failed (exit " + r.status + ")");
  process.exit(r.status ?? 1);
}
console.log("[aiti-drawio-selfhost] client bundle -> dist/");
