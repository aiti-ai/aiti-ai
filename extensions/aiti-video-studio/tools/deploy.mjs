#!/usr/bin/env node
/**
 * aiti-video-studio · deploy to the pi-web extensions dir(s).
 *
 * Targets follow the shared deploy-target contract (same as every other extension and what
 * scripts/deploy-all.mjs forwards): no flag = dev + prod trees, --prod = prod only,
 * --dev = dev only. Writing to prod only when it is in the selected target set.
 *
 * Steps: build the client bundle → copy the tree → verify the declared client bundle is in
 * every tree just written → notify extman reconcile-deps → reload.
 *
 * 2026-12-18: dist/ used to be copied only "if exists" (a placeholder from before the panel
 * landed), so an unbuilt checkout deployed a server with no browser client and the host fell
 * back to the built-in UI after a "successful" deploy. The build is now a hard step and the
 * copy is unconditional — same contract as aiti-plan-review / aiti-git-trace.
 *
 * After copying, POSTs the extman reconcile-deps notification so `playwright` (declared in
 * package.json dependencies) lands in the shared webRoot node_modules; runner.mjs resolves it
 * via walk-up from the deployed extension dir.
 *
 * Usage:
 *   AITI_DEV_PORT=30142 AITI_PROD_PORT=20341 node tools/deploy.mjs        # dev + prod
 *   AITI_DEV_PORT=30142 node tools/deploy.mjs --dev                       # dev only
 *   AITI_PROD_PORT=20341 node tools/deploy.mjs --prod                     # prod only
 *   PI_WEB_SKIP_BUILD=1 node tools/deploy.mjs                             # ship the existing dist/ as-is
 *
 * Instance address / base path: AITI_DEV_PORT / AITI_DEV_BASE_PATH (and the PROD pair), see
 * _shared/reload-instances.mjs. A shell that did not inherit them must pass them explicitly.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { deployTrees } from "../../_shared/deploy-target.mjs";
import { checkExtensionDir } from "../../_shared/check-client-bundle.mjs";
import { reloadInstances } from "../../_shared/reload-instances.mjs";
import { notifyReconcile } from "../../_shared/reconcile-deps.mjs";

const EXT_ID = "aiti-video-studio";
const DIST_FILE = "dist/aiti-video-studio-client.mjs";
const root = resolve(import.meta.dirname, ".."); // .../aiti-video-studio

/** Human-readable list of missing declared client bundles (local; the shared helper dropped formatMissing). */
function formatMissing(rows) {
  return rows.map((m) => `- [${m.root}] ${m.id}: ${m.path}`).join("\n");
}

// Canonical contract: no flag = dev + prod, --prod = prod only, --dev = dev only
// (deploy-target honours PI_WEB_EXTENSIONS_DIR / PI_WEB_DEV_DIR).
const targets = deployTrees(EXT_ID);

function copyTree(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dest, name);
    if (statSync(s).isDirectory()) copyTree(s, d);
    else copyFileSync(s, d);
  }
}

// ── 1) client bundle: build, then the artifact must exist (never deploy a server without its UI) ──
if (process.env.PI_WEB_SKIP_BUILD !== "1") {
  const viteJs = resolve(root, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(viteJs)) {
    console.error(`[deploy] vite not found at ${viteJs} — run \`npm install\` in ${root} first`);
    process.exit(1);
  }
  console.log("[deploy] building client bundle (NODE_ENV=production)…");
  const r = spawnSync(process.execPath, [viteJs, "build", "--config", resolve(root, "vite.config.ts")], {
    cwd: root,
    stdio: "inherit",
    shell: false,
    // Hermetic production build: force NODE_ENV=production whatever the outer shell says (an
    // agent shell often inherits the dev instance's NODE_ENV=development, which switches esbuild
    // to the dev JSX runtime and bakes jsxDEV + absolute local paths into the bundle).
    env: { ...process.env, NODE_ENV: "production" },
  });
  if (r.status !== 0) {
    console.error(`[deploy] client build failed (exit ${r.status}) — nothing deployed`);
    process.exit(r.status ?? 1);
  }
}
if (!existsSync(resolve(root, DIST_FILE))) {
  console.error(`[deploy] ${DIST_FILE} missing in the source tree — run \`npm run build:client\` first (PI_WEB_SKIP_BUILD=1 skips the build, never this check)`);
  process.exit(1);
}

// ── 2) copy (dist/ unconditionally) ──
for (const t of targets) {
  mkdirSync(t.dir, { recursive: true });
  for (const f of ["package.json", "index.ts", "icon.svg", "THIRD-PARTY-NOTICES.md", "README.md", "README.zh-CN.md"]) copyFileSync(resolve(root, f), resolve(t.dir, f));
  // cli/ must ship: piWeb.cli (pi-web vs) and GET cli-info point at <extDir>/cli/*, and the skills call them.
  // demos/ ships the runnable templates the skill references (e.g. demos/threejs-film).
  for (const d of ["server", "shared", "runner", "cli", "skills", "demos", "icons", "dist"]) copyTree(resolve(root, d), resolve(t.dir, d));
  console.log(`[deploy] ${t.name} → ${t.dir}`);
}

// ── 3) verify: the entry's client declaration must resolve in every tree just written ──
const missing = targets.flatMap((t) =>
  checkExtensionDir(t.dir).missing.map((d) => ({ root: t.name, id: EXT_ID, path: d.path })));
if (missing.length) {
  console.error(`[deploy] deployed tree is incomplete:\n${formatMissing(missing)}`);
  process.exit(1);
}
console.log(`[deploy] client bundle verified in ${targets.length} tree(s)`);

// ── 4) extman shared-deps reconcile + hot reload ──
// The shared helpers reload/reconcile both instances; the targets above decide which trees are written.
await notifyReconcile("[deploy] ");
await reloadInstances("[deploy] ");

console.log(`[deploy] done (${targets.map((t) => t.name).join("+")})`);
