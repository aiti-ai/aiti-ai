#!/usr/bin/env node
// promote-release.mjs — the operator entry of the staged release channels. Dispatches
// promote-release.yml on GitHub Actions, verifies every channel locally, syncs npmmirror
// and updates the aiti-docs stable-channel record (aiti.pw/releases.json).
//
// Run it AFTER the release is verified locally (chrome devtools MCP smoke etc.) —
// this script is the promote step of the release order (docs/release.md).
//
// Sandbox testing: exercise channel logic against a throwaway registry from
// `scripts/sandbox-npm-registry.mjs` (http://127.0.0.1:4899), never the shared private
// registry (127.0.0.1:4873). Test cleanup may stop only the process it started; a sandbox
// must not take the shared registry down with it.
//
// Usage:
//   node scripts/promote-release.mjs --tag v0.19.0-aiti.2 [options]
//
// Options:
//   --targets npm,docker,github,gitee   channel subset (default all four)
//   --pin                               npm arm: promote by version existence (backfill/rollback)
//   --dry-run                           dispatch CI in dry_run mode; local checks read-only
//   --skip-mirror                       skip the npmmirror sync + verify step
//   --skip-docs                         skip the aiti-docs CHANNEL.json update (no commit/push)
//   --repo <owner/repo>                 GitHub repo (default aiti-ai/aiti-ai)
//   -h, --help
//
// Exit codes: 0 all green; 1 preflight/dispatch/verification failure.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirnameOf(import.meta.url), "..");
const DOCS_REPO = join(REPO, "..", "aiti-docs");
const MAIN_PKG = "@aiti-ai/pi-web";
const SPOT_PKG = "@aiti-ai/aiti-devtools-core";
const NPMJS = "https://registry.npmjs.org";
const NPMMIRROR = "https://registry.npmmirror.com";

function dirnameOf(url) {
  return fileURLToPath(new URL(".", url));
}

function usage(code = 0) {
  console.log(`promote-release — dispatch the promote workflow, verify channels, sync mirror, update aiti.pw

Usage:
  node scripts/promote-release.mjs --tag v0.19.0-aiti.2 [options]

Options:
  --targets <list>   npm,docker,github,gitee subset (default all four)
  --pin              npm: promote by version existence (backfill/rollback), not next-match
  --dry-run          dispatch CI in dry_run mode; local checks stay read-only
  --skip-mirror      skip the npmmirror sync + dist-tag verification
  --skip-docs        skip the aiti-docs releases/CHANNEL.json update
  --repo owner/repo  GitHub repo (default aiti-ai/aiti-ai)
  -h, --help`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) usage(0);
const opt = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};
const has = (f) => args.includes(f);
const KNOWN = new Set(["--tag", "--targets", "--pin", "--dry-run", "--skip-mirror", "--skip-docs", "--repo", "-h", "--help"]);
const unknown = args.filter((a, i) => a.startsWith("--") && !KNOWN.has(a) && args[i - 1] !== "--targets" && args[i - 1] !== "--repo");
if (unknown.length) {
  console.error(`[promote] unknown flag(s): ${unknown.join(" ")} — see --help`);
  process.exit(1);
}
const TAG = opt("--tag");
const TARGETS = opt("--targets") || "npm,docker,github,gitee";
const PIN = has("--pin");
const DRY = has("--dry-run");
const SKIP_MIRROR = has("--skip-mirror");
const SKIP_DOCS = has("--skip-docs");
const GH_REPO = opt("--repo") || "aiti-ai/aiti-ai";
if (!TAG || !/^v\d/.test(TAG)) {
  console.error("[promote] --tag <vX.Y.Z...> is required (v-prefixed) — see --help");
  process.exit(1);
}
const VERSION = TAG.replace(/^v/, "");
const targets = new Set(TARGETS.split(",").map((s) => s.trim()).filter(Boolean));
const gh = (ghArgs, opts = {}) => execFileSync("gh", ghArgs, { encoding: "utf8", timeout: 120_000, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const report = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`[promote] ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- preflight ----------
console.log(`[promote] tag=${TAG} targets=${[...targets].join(",")}${PIN ? " --pin" : ""}${DRY ? " [dry-run]" : ""}`);
const notesPath = join(REPO, "releases", `${TAG}.md`);
if (!existsSync(notesPath)) {
  console.error(`[promote] releases/${TAG}.md is missing — draft the release notes first (scripts/draft-release-notes.mjs)`);
  process.exit(1);
}
try {
  gh(["auth", "status"], { stdio: ["ignore", "ignore", "pipe"] });
} catch {
  console.error("[promote] gh CLI not authenticated — run `gh auth login` first");
  process.exit(1);
}

// ---------- dispatch CI ----------
console.log("[promote] dispatching promote-release.yml ...");
const wfArgs = [
  "workflow", "run", "promote-release.yml", "--repo", GH_REPO,
  "-f", `tag=${TAG}`, "-f", `targets=${TARGETS}`,
  "-f", `dry_run=${DRY ? "true" : "false"}`,
];
if (PIN) wfArgs.push("-f", "pin=true");
gh(wfArgs);

// Locate the run we just created. Matching on headSha was wrong: the workflow runs against the
// dispatched ref (main), while the local HEAD has usually moved on (release commits), so the
// lookup missed and we aborted after dispatching a real promotion. Match on creation time instead.
const dispatchedAt = new Date(Date.now() - 60_000).toISOString();
let runId = null;
for (let i = 0; i < 20 && !runId; i++) {
  await sleep(3000);
  try {
    const out = gh([
      "run", "list", "--repo", GH_REPO, "--workflow", "promote-release.yml",
      "--limit", "10", "--json", "databaseId,createdAt,status,event",
    ]);
    const runs = JSON.parse(out);
    const mine = runs.find((r) => String(r.createdAt) >= dispatchedAt && r.event === "workflow_dispatch");
    if (mine) runId = mine.databaseId;
  } catch { /* list can race right after dispatch */ }
}
if (!runId) {
  console.error("[promote] could not locate the dispatched workflow run — check the Actions tab");
  process.exit(1);
}
console.log(`[promote] watching run ${runId} ...`);
gh(["run", "watch", String(runId), "--repo", GH_REPO, "--exit-status"], { stdio: "inherit", timeout: 1_800_000 });
report("ci-promote-release.yml", true, `run ${runId} completed`);

// ---------- local verification ----------
if (targets.has("npm")) {
  try {
    const dt = JSON.parse(execFileSync("npm", ["view", MAIN_PKG, "dist-tags", "--json", "--registry", NPMJS], { encoding: "utf8", timeout: 45_000 }));
    const latest = dt?.["dist-tags"]?.latest || dt?.latest;
    report("npm latest (main package)", latest === VERSION, `${MAIN_PKG} latest=${latest}`);
    const spot = JSON.parse(execFileSync("npm", ["view", SPOT_PKG, "dist-tags", "--json", "--registry", NPMJS], { encoding: "utf8", timeout: 45_000 }));
    const spotLatest = spot?.["dist-tags"]?.latest || spot?.latest;
    // The spot package has its own version line (0.x), never the app version — compare
    // against the version this checkout ships, not against VERSION.
    const spotExpect = JSON.parse(readFileSync(join(REPO, "packages/aiti-devtools-core/package.json"), "utf8")).version;
    report("npm latest (spot check)", spotLatest === spotExpect, `${SPOT_PKG} latest=${spotLatest} expect=${spotExpect}`);
  } catch (e) {
    report("npm latest", false, e.message);
  }
}

if (targets.has("docker")) {
  // Tag shapes: Hub/ACR carry the v-prefixed tag with -core (publish-docker tags from
  // the version_tag input verbatim); GHCR carries the bare semver (publish.yml's
  // metadata-action, single image, no -core/-full split).
  const inspect = (imgRef) => {
    try {
      return execFileSync("docker", ["buildx", "imagetools", "inspect", imgRef, "--raw"], {
        encoding: "buffer", timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      return null; // docker missing / not logged in / tag absent
    }
  };
  const digest = (buf) => (buf ? createHash("sha256").update(buf).digest("hex") : null);
  // imagetools create copies a multi-arch index verbatim (digest 1:1 — the production
  // shape), but wraps a single-arch schema2 manifest into a manifest list referencing
  // it (outer digest changes, same image). Accept both shapes.
  const verifyLatest = (srcTag, srcRaw, latestRaw) => {
    const srcD = digest(srcRaw), latestD = digest(latestRaw);
    if (srcD === latestD) return { ok: true, why: `digest ${latestD.slice(0, 12)} (verbatim index)` };
    try {
      const list = JSON.parse(latestRaw.toString("utf8"));
      const refs = (list.manifests || []).map((m) => String(m.digest || "").replace(/^sha256:/, ""));
      if (refs.includes(srcD)) return { ok: true, why: `list references ${srcD.slice(0, 12)} (wrapped single-arch)` };
    } catch { /* non-JSON latest — fall through to the failure below */ }
    return { ok: false, why: `latest ${latestD.slice(0, 12)} does not reference ${srcTag} ${srcD.slice(0, 12)}` };
  };
  for (const [name, img, srcTag] of [
    ["docker hub", "aitiai/pi-web", `${TAG}-core`],
    ["ghcr", `ghcr.io/${GH_REPO.split("/")[0]}/aiti-ai`, VERSION],
  ]) {
    const srcRaw = inspect(`${img}:${srcTag}`);
    const latestRaw = inspect(`${img}:latest`);
    if (!srcRaw || !latestRaw) {
      report(`docker ${name}`, false, `inspect unavailable (${img}:${srcTag} or :latest) — cross-check the CI run log`);
      continue;
    }
    const r = verifyLatest(srcTag, srcRaw, latestRaw);
    report(`docker ${name} latest==${srcTag}`, r.ok, r.why);
  }
}

if (targets.has("github")) {
  try {
    // gh release view has no isLatest field on this gh build — read the repo's
    // latest marker straight from the API instead.
    const latest = gh(["api", `repos/${GH_REPO}/releases/latest`, "--jq", ".tag_name"]).trim();
    report("github release isLatest", latest === TAG, `releases/latest=${latest}`);
  } catch (e) {
    report("github release isLatest", false, e.message);
  }
}

if (targets.has("gitee")) {
  const token = process.env.AITI_GITEE_TOKEN;
  if (!token) {
    report("gitee shape", false, "AITI_GITEE_TOKEN not set — verify manually at gitee.com");
  } else {
    try {
      const out = execFileSync("curl", ["-sS", "--max-time", "30", `https://gitee.com/api/v5/repos/${GH_REPO}/releases?per_page=100&access_token=${token}`], { encoding: "utf8", timeout: 45_000 });
      const rels = JSON.parse(out);
      if (!Array.isArray(rels)) throw new Error("gitee releases malformed");
      const newest = [...rels].sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))[0];
      const ok = rels.length <= 2 && rels.some((r) => r.tag_name === TAG);
      report("gitee two-release shape", ok, `releases=[${rels.map((r) => r.tag_name).join(", ")}] newest=${newest?.tag_name}`);
    } catch (e) {
      report("gitee shape", false, e.message);
    }
  }
}

// ---------- npmmirror sync + verify ----------
if (targets.has("npm") && !SKIP_MIRROR && !DRY) {
  const pkgsToSync = [MAIN_PKG, SPOT_PKG];
  for (const pkg of pkgsToSync) {
    try {
      execFileSync("curl", ["-sS", "--max-time", "60", "-X", "PUT",
        `https://registry-direct.npmmirror.com/${pkg}/sync?publish=false&nodeps=true`,
        "-H", "Content-Type: application/json", "-d", "{}"], { encoding: "utf8", timeout: 90_000 });
      console.log(`[promote] npmmirror sync triggered for ${pkg}`);
    } catch (e) {
      console.warn(`[promote] npmmirror sync dispatch failed for ${pkg}: ${e.message}`);
    }
  }
  // dist-tag propagation trails npmjs by the CDN cache window; poll a few times.
  let mirrorOk = false;
  for (let attempt = 1; attempt <= 6 && !mirrorOk; attempt++) {
    await sleep(20_000);
    try {
      const dt = JSON.parse(execFileSync("npm", ["view", MAIN_PKG, "dist-tags", "--json", "--registry", NPMMIRROR], { encoding: "utf8", timeout: 45_000 }));
      const latest = dt?.["dist-tags"]?.latest || dt?.latest;
      if (latest === VERSION) mirrorOk = true;
      else console.log(`[promote] npmmirror latest=${latest} (attempt ${attempt}/6)`);
    } catch { /* retry */ }
  }
  report("npmmirror latest", mirrorOk, mirrorOk ? `${MAIN_PKG} latest=${VERSION} on npmmirror` : "latest did not converge in 2 min — re-check later");
}
if (SKIP_MIRROR) console.log("[promote] npmmirror sync skipped (--skip-mirror)");

// ---------- aiti-docs CHANNEL.json ----------
if (!SKIP_DOCS) {
  const channelPath = join(DOCS_REPO, "releases", "CHANNEL.json");
  if (!existsSync(DOCS_REPO)) {
    report("aiti-docs CHANNEL.json", false, `${DOCS_REPO} not found — update releases/CHANNEL.json manually`);
  } else {
    let prev = {};
    try { prev = JSON.parse(readFileSync(channelPath, "utf8")); } catch { /* fresh file */ }
    if (prev.stable === TAG) {
      report("aiti-docs CHANNEL.json", true, `stable already ${TAG}`);
    } else {
      const body = `${JSON.stringify({ stable: TAG, promotedAt: new Date().toISOString().slice(0, 10) }, null, 2)}\n`;
      if (!DRY) {
        writeFileSync(channelPath, body);
        const gitp = (a) => execFileSync("git", a, { encoding: "utf8", cwd: DOCS_REPO, timeout: 120_000 });
        gitp(["add", "releases/CHANNEL.json"]);
        gitp(["commit", "-m", `chore(releases): promote stable to ${TAG}`]);
        gitp(["push", "origin", "main"]);
        report("aiti-docs CHANNEL.json", true, `stable → ${TAG} (committed + pushed; rebuild the site to ship aiti.pw/releases.json)`);
      } else {
        report("aiti-docs CHANNEL.json", true, `[dry] would set stable → ${TAG} (${body.trim().replace(/\n/g, " ")})`);
      }
    }
  }
}
if (SKIP_DOCS) console.log("[promote] aiti-docs update skipped (--skip-docs)");

// ---------- summary ----------
const failed = results.filter((r) => !r.ok);
console.log("\n===== promote report =====");
for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
if (DRY) console.log("[promote] dry-run dispatch — the CI made no changes; re-run without --dry-run to promote for real.");
if (failed.length > 0) {
  console.error(`[promote] ${failed.length} check(s) FAILED — do not announce the release; fix and re-run (idempotent)`);
  process.exit(1);
}
console.log(`[promote] ${TAG} is now latest across the targeted channels.`);
