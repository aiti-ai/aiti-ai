#!/usr/bin/env node
/**
 * release-pipeline.mjs — run the CI release chain in the only order that satisfies its own guards.
 *
 * Why this exists: the guards encode a dependency cycle if you run the steps by hand.
 *   · publish-docker waits for @aiti-ai/pi-web@<ver> to be readable on npmjs
 *   · publish.yml's container job builds FROM aitiai/pi-web:<ver>-core
 * So the order is:
 *   ① publish-npm            (extensions/plugins — no main package)
 *   ② publish.yml --npm_only   (main package -> npmjs) + wait-npm-visible on it
 *                            (npm_only skips the container job: its -core base image is
 *                            produced by ③, so a full run would fail that job every time)
 *   ③ publish-docker         (core/full, multi-arch)
 *   ④ publish.yml --image_only --image_only_tags=release   (thin GHCR layer; without
 *                            image_only_tags=release it only pushes a -thinprobe tag)
 *   ⑤ release.yml            (GitHub Release archive, --latest=false)
 * promote stays manual: it is the only irreversible step.
 *
 * npm's upload scan keeps a fresh version 404 for ~23 minutes for the main package
 * (measured; see scripts/wait-npm-visible.mjs) — step ② blocks on exactly that, instead of a
 * docker run burning its 40-minute guard window on a version that is not there yet.
 *
 * Usage:
 *   node scripts/release-pipeline.mjs --tag v0.21.0-aiti.5            # ①..⑤
 *   node scripts/release-pipeline.mjs --tag v0.21.0-aiti.5 --from 3   # resume at a step
 *   node scripts/release-pipeline.mjs --tag v0.21.0-aiti.5 --dry-run
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const argOf = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const TAG = argOf("--tag");
const FROM = Number(argOf("--from", "1"));
const DRY = args.includes("--dry-run");
if (!TAG) { console.error("usage: node scripts/release-pipeline.mjs --tag v<x.y.z> [--from N] [--dry-run]"); process.exit(2); }

const GH = (a) => execFileSync("gh", a, { encoding: "utf8", cwd: REPO }).trim();
const say = (m) => console.log(`[pipeline] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Dispatch a workflow and block until it completes; abort the pipeline on failure. */
async function run(step, workflow, inputs, ref = "main") {
  const flat = Object.entries(inputs).flatMap(([k, v]) => ["-f", `${k}=${v}`]);
  say(`${step} ${workflow} ${JSON.stringify(inputs)} (ref=${ref})`);
  if (DRY) return;
  const since = new Date(Date.now() - 60_000).toISOString();
  GH(["workflow", "run", workflow, "--repo", "aiti-ai/aiti-ai", "--ref", ref, ...flat]);
  let id = null;
  for (let i = 0; i < 20 && !id; i++) {
    await sleep(3000);
    try {
      const runs = JSON.parse(GH(["run", "list", "--repo", "aiti-ai/aiti-ai", "--workflow", workflow,
        "--limit", "10", "--json", "databaseId,createdAt,event,status"]));
      const mine = runs.find((r) => String(r.createdAt) >= since && r.event === "workflow_dispatch");
      if (mine) id = mine.databaseId;
    } catch { /* list can race right after dispatch */ }
  }
  if (!id) throw new Error(`${workflow}: dispatched but no run found — check the Actions tab`);
  say(`${step} watching run ${id} …`);
  for (;;) {
    await sleep(20_000);
    const st = JSON.parse(GH(["run", "view", String(id), "--repo", "aiti-ai/aiti-ai", "--json", "status,conclusion"]));
    if (st.status === "completed") {
      if (st.conclusion !== "success") throw new Error(`${workflow} (${id}) concluded ${st.conclusion}`);
      say(`${step} ✓ success`);
      return;
    }
  }
}

try {
  if (FROM <= 1) await run("①", "publish-npm.yml", { registry: "npmjs", dry_run: "false" });

  if (FROM <= 2) {
    // Main package -> npmjs. npm_only skips the container job on purpose: the thin image is
    // built FROM <ver>-core, which step ③ has not produced yet (a full run fails it every time).
    await run("②", "publish.yml", { npm_only: "true" }, TAG);
    say("② waiting for the main package to be readable (npm upload scan, ~23 min measured)");
    if (!DRY) {
      execFileSync("node", ["scripts/wait-npm-visible.mjs", "--spec", `@aiti-ai/pi-web@${TAG.replace(/^v/, "")}`,
        "--timeout", "2700"], { stdio: "inherit", cwd: REPO });
    }
  }

  if (FROM <= 3) await run("③", "publish-docker.yml", { version_tag: TAG });
  if (FROM <= 4) {
    // image_only_tags=release is what produces ghcr.io/aiti-ai/aiti-ai:<ver>; without it the run
    // pushes a -thinprobe tag and promote then fails with "not found".
    await run("④", "publish.yml", { image_only: "true", image_tag: TAG, image_only_tags: "release" }, TAG);
  }
  if (FROM <= 5) await run("⑤", "release.yml", {}, TAG);

  say("chain complete. promote is manual (irreversible): node scripts/promote-release.mjs --tag " + TAG);
} catch (e) {
  console.error(`[pipeline] ✗ ${e.message}`);
  console.error("[pipeline] fix the cause, then resume with --from <step>");
  process.exit(1);
}
