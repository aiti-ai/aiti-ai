#!/usr/bin/env node
/**
 * aiti-git-history · deploy to ~/.pi/web/extensions/ + ~/.pi/web-dev/extensions/ (dual instance).
 *
 * Steps: check-client tripwire → vite build → copy package.json / index.ts / icon.svg /
 * dist bundle → deploy-commit (best effort). Effective via POST /api/extensions/reload.
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { execSync } from "node:child_process";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";

{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

const root = resolve(import.meta.dirname, "..");
const targets = [
  resolve(homedir(), ".pi", "web", "extensions", "aiti-git-history"),
  resolve(homedir(), ".pi", "web-dev", "extensions", "aiti-git-history"),
];
const extRepo = resolve(homedir(), ".pi", "web", "extensions");

console.log("[deploy] building client bundle…");
try {
  execSync("node tools/build-client.mjs", { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] build failed, aborting:", e.message);
  process.exit(1);
}

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  for (const f of ["package.json", "index.ts", "icon.svg"]) {
    copyFileSync(resolve(root, f), resolve(extDir, f));
  }
  const iconsDir = resolve(extDir, "icons");
  mkdirSync(iconsDir, { recursive: true });
  try { copyFileSync(resolve(root, "icon.svg"), resolve(iconsDir, "history.svg")); } catch { /* noop */ }
  const clientDir = resolve(extDir, "dist");
  mkdirSync(clientDir, { recursive: true });
  copyFileSync(resolve(root, "dist/aiti-git-history-client.mjs"), resolve(clientDir, "aiti-git-history-client.mjs"));
  console.log("[deploy] → " + extDir);
}
console.log("[deploy] done. Effective: POST /api/extensions/reload");

try {
  // Keyword-object contract (positional args would destructure to all-undefined: cwd falls
  // back to the process cwd — the source repo — and paths=undefined sweeps a repo-wide add -A
  // into a "[deploy] undefined" commit).
  deployCommit({
    repo: extRepo, name: "aiti-git-history", paths: ["aiti-git-history"],
    extraMsg: "client bundle + manifest (menu-unify history extension)",
    log: (m) => console.log("[deploy] " + m),
  });
} catch { /* deploy commit is best-effort */ }
