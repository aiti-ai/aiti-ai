#!/usr/bin/env node
/**
 * Ensure repo-built dist bundles exist for packages consumed IN PLACE by directly-mounted
 * pi plugins: settings.json lists pi-plugins/<dir> by local path, pi loads its src/index.ts
 * through jiti, and the plugin resolves @aiti-ai/secret-*-core via its node_modules symlink
 * into packages/<core>/dist/index.js. That dist output is untracked, so a fresh
 * checkout (or any clean) breaks pi startup with
 *   "Cannot find module .../dist/index.js"
 * even though the git tree is clean. deploy-all therefore carries an always-on entry that
 * runs this script on every invocation; the script is mtime-idempotent — it only invokes
 * the package's own `npm run build` when dist/index.js is missing or older than any build
 * input (the src tree plus package.json), and exits instantly otherwise.
 *
 * Standalone: node scripts/ensure-core-dists.mjs [--force]
 * Exit code: 0 = every dist fresh or rebuilt; 1 = package missing or a build failed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORCE = process.argv.includes("--force");

// Cores resolved at pi runtime through the plugins' symlinked node_modules (direct mounts).
const CORES = ["packages/secret-mask-core", "packages/secret-vault-core"];

// Newest mtime across a package's build inputs: src/** (recursive) plus package.json.
// Missing paths contribute 0, so a fresh checkout (no dist, src present) is judged stale.
function newestBuildInputMtime(pkgDir) {
  let newest = 0;
  const visit = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else newest = Math.max(newest, statSync(p).mtimeMs);
    }
  };
  visit(join(pkgDir, "src"));
  const pkgJson = join(pkgDir, "package.json");
  if (existsSync(pkgJson)) newest = Math.max(newest, statSync(pkgJson).mtimeMs);
  return newest;
}

let failed = false;
for (const rel of CORES) {
  const pkgDir = join(REPO, rel);
  if (!existsSync(join(pkgDir, "package.json"))) {
    console.error(`[ensure-core-dists] ${rel}: package.json not found — not a repo checkout?`);
    failed = true;
    continue;
  }
  const distEntry = join(pkgDir, "dist", "index.js");
  const distMtime = existsSync(distEntry) ? statSync(distEntry).mtimeMs : 0;
  const srcMtime = newestBuildInputMtime(pkgDir);
  if (!FORCE && distMtime > 0 && distMtime >= srcMtime) {
    console.log(`[ensure-core-dists] ${rel}: dist fresh → skip`);
    continue;
  }
  const reason = distMtime === 0 ? "dist missing" : "dist stale (a build input is newer)";
  console.log(`[ensure-core-dists] ${rel}: ${reason} → npm run build`);
  const r = spawnSync("npm", ["run", "build"], {
    windowsHide: true,
    cwd: pkgDir,
    stdio: "inherit",
    shell: process.platform === "win32", // npm.cmd needs a shell on Windows
  });
  if (r.status !== 0) {
    console.error(`[ensure-core-dists] ${rel}: build FAILED (exit ${r.status ?? r.error?.code})`);
    failed = true;
  } else {
    console.log(`[ensure-core-dists] ${rel}: built ✓`);
  }
}

process.exit(failed ? 1 : 0);
