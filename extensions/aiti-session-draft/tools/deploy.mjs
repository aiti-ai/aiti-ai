#!/usr/bin/env node
/**
 * aiti-session-draft · deploy to the pi-web extension trees.
 *
 * Contract (same as the other extensions): build the client first, then copy the
 * dist directory unconditionally, then self-check that every declared client
 * entry exists in the deployed tree (a "copy if present" placeholder is how a
 * panel ships broken).
 *
 * Usage: node tools/deploy.mjs [--dev|--prod]   (default: both trees)
 * This worktree's verification flow runs an isolated instance, so no automatic
 * reload is performed here; reload the instance you are testing yourself.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");
const trees = deployTrees("aiti-session-draft");

// 0) client bundle (vite lib mode) -- deploy never ships stale dist
console.log("[deploy] building client bundle…");
execFileSync(process.execPath, ["tools/build-client.mjs"], { cwd: root, stdio: "inherit" });

for (const tree of trees) {
  mkdirSync(resolve(tree.dir, "dist"), { recursive: true });
  for (const file of ["package.json", "index.ts", "icon.svg"]) {
    copyFileSync(resolve(root, file), resolve(tree.dir, file));
  }
  copyFileSync(resolve(root, "dist/aiti-session-draft.mjs"), resolve(tree.dir, "dist/aiti-session-draft.mjs"));
  // Self-check: the client entry declared by index.ts must exist where the host will look.
  const declared = resolve(tree.dir, "dist/aiti-session-draft.mjs");
  if (!existsSync(declared)) throw new Error(`[deploy] missing declared client bundle: ${declared}`);
  console.log(`[deploy] ${tree.name}: ${tree.dir}`);
}

try {
  deployCommit({ repo: trees[0]?.repo ?? prodExtensionsRepo(), name: "aiti-session-draft", paths: ["aiti-session-draft"], log: (m) => console.log("[deploy] " + m) });
} catch (error) {
  console.log("[deploy] deploy commit skipped: " + String((error && error.message) || error));
}
console.log("[deploy] done. Reload the instance under test (dev: POST /api/extensions/reload, or restart it).");
