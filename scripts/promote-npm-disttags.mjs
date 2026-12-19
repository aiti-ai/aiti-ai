#!/usr/bin/env node
// promote-npm-disttags.mjs — flip the `next` dist-tag to `latest` for every published
// @aiti-ai/* package matching a release tag. The npm arm of promote-release.yml; also
// runnable locally (needs an npmjs-capable token via NODE_AUTH_TOKEN or ~/.npmrc).
//
// Package enumeration mirrors tools/publish-all.mjs (extensions/ + pi-plugins/ +
// packages/ + integrations/<repo>/<pkg> + examples/<pkg>, same EXCLUDE list, same
// @aiti-ai scope), so the promote set is exactly the publish set.
//
// Two modes:
//   default  — per-package next -> latest: every package the train's "NPM Publish"
//              run shipped rides next under its OWN version (extension versions
//              differ from the release version), so latest follows each package's
//              next tag whenever it is semver-higher; latest is never regressed.
//   --pin    — point latest at the tag version by existence (backfill/repair for
//              packages published before the staged-channel pipeline existed;
//              also the rollback path: point latest back at an
//              older verified version — may move latest backward on purpose)
//
// Usage:
//   node scripts/promote-npm-disttags.mjs --tag v0.19.0-aiti.2 [--pin] [--dry-run]
//        [--registry https://registry.npmjs.org]
//
// Sandbox runs: point --registry at a throwaway instance started by
// scripts/sandbox-npm-registry.mjs (default http://127.0.0.1:4899). Never use the shared
// private registry (127.0.0.1:4873) as a sandbox, and never stop that service as test
// cleanup — a sandbox may only stop the process it started itself.
//
// Exit codes: 0 ok; 1 bad usage / no version / any dist-tag add failed.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname99(import.meta.url), "..");
const SCOPE = "@aiti-ai";
const EXCLUDE = new Set(["demo-lazy", "sm-demo-source", "templates", "shared", "aiti-crash-fatal"]);
const PLUGIN_ROOTS = ["pi-plugins", "packages"];
const INTEGRATION_ROOTS = ["integrations"];
const EXAMPLE_ROOTS = ["examples"];

function dirname99(url) {
  return fileURLToPath(new URL(".", url));
}

function usage(code = 0) {
  console.log(`promote-npm-disttags — move the npm latest dist-tag to a release version

Usage:
  node scripts/promote-npm-disttags.mjs --tag v0.19.0-aiti.2 [options]

Options:
  --tag <vX.Y.Z-aiti.N>   release tag to promote (required)
  --pin                   promote by version existence instead of next-tag match
                          (backfill for pre-staged-channel packages / rollback)
  --dry-run               print the plan, change nothing
  --registry <url>        target registry (default: https://registry.npmjs.org)
  --pkgs <a,b,c>          comma list of full package names — skip repo enumeration
                          (sandbox runs / CI targeting)
  -h, --help              this help

Unknown flags fail fast (same convention as the other scripts in this repo).`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) usage(0);
const opt = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};
const has = (f) => args.includes(f);
const KNOWN = new Set(["--tag", "--pkgs", "--pin", "--dry-run", "--registry", "-h", "--help"]);
const unknown = args.filter((a, i) => a.startsWith("--") && !KNOWN.has(a) && args[i - 1] !== "--registry");
if (unknown.length) {
  console.error(`[promote-npm] unknown flag(s): ${unknown.join(" ")} — see --help`);
  process.exit(1);
}
const PKGS_OVERRIDE = opt("--pkgs");
const TAG = opt("--tag");
const PIN = has("--pin");
const DRY = has("--dry-run");
const REGISTRY = (opt("--registry") || "https://registry.npmjs.org").replace(/\/$/, "");
// Guard the shared private registry: sandbox tests must run their own instance. Cleanup of a
// "sandbox" must never stop this service (see scripts/sandbox-npm-registry.mjs).
if (/^https?:\/\/(127\.0\.0\.1|localhost):4873\/?$/i.test(REGISTRY)) {
  console.warn("[promote-npm] WARNING: target is the shared private registry (port 4873).");
  console.warn("[promote-npm]          For sandbox runs use scripts/sandbox-npm-registry.mjs; never stop this service as cleanup.");
}
if (!TAG || !/^v\d/.test(TAG)) {
  console.error("[promote-npm] --tag <vX.Y.Z...> is required (v-prefixed) — see --help");
  process.exit(1);
}
const VERSION = TAG.replace(/^v/, "");

// ---- package enumeration (mirrors publish-all.mjs) ----
function addPkg(out, pkgDir) {
  const pjPath = join(pkgDir, "package.json");
  let p;
  try { p = JSON.parse(readFileSync(pjPath, "utf8")); } catch { return; }
  const dir = basename(pkgDir);
  if (EXCLUDE.has(dir)) return;
  if (p.private) return;
  if (p.aitiDisableAutoPublish === true) return; // independent tag-triggered release flow
  if (!p.version) return;
  const fullName = p.name?.startsWith(`${SCOPE}/`) ? p.name : p.name ? `${SCOPE}/${p.name}` : null;
  if (!fullName) return;
  out.push({ dir, fullName });
}

const pkgs = [];
if (!PKGS_OVERRIDE) {
{
  const extRoot = join(REPO, "extensions");
  if (existsSync(extRoot)) {
    for (const d of readdirSync(extRoot)) {
      const abs = join(extRoot, d);
      if (existsSync(join(abs, "package.json"))) addPkg(pkgs, abs);
    }
  }
  for (const rel of PLUGIN_ROOTS) {
    const abs = join(REPO, rel);
    if (!existsSync(abs)) continue;
    if (existsSync(join(abs, "package.json"))) { addPkg(pkgs, abs); continue; }
    for (const d of readdirSync(abs, { withFileTypes: true })) {
      if (d.isDirectory() && existsSync(join(abs, d.name, "package.json"))) addPkg(pkgs, join(abs, d.name));
    }
  }
  for (const rel of INTEGRATION_ROOTS) {
    const abs = join(REPO, rel);
    if (!existsSync(abs)) continue;
    for (const repo of readdirSync(abs, { withFileTypes: true })) {
      if (!repo.isDirectory()) continue;
      const repoDir = join(abs, repo.name);
      if (existsSync(join(repoDir, "package.json"))) { addPkg(pkgs, repoDir); continue; }
      for (const d of readdirSync(repoDir, { withFileTypes: true })) {
        if (d.isDirectory() && existsSync(join(repoDir, d.name, "package.json"))) addPkg(pkgs, join(repoDir, d.name));
      }
    }
  }
  for (const rel of EXAMPLE_ROOTS) {
    const abs = join(REPO, rel);
    if (!existsSync(abs)) continue;
    for (const d of readdirSync(abs, { withFileTypes: true })) {
      if (d.isDirectory() && existsSync(join(abs, d.name, "package.json"))) addPkg(pkgs, join(abs, d.name));
    }
  }
}
}
// The main package (@aiti-ai/pi-web, repo root) publishes via publish.yml (Trusted
// Publishing), outside publish-all's scope — but its latest dist-tag still needs promoting.
if (!PKGS_OVERRIDE && existsSync(join(REPO, "package.json"))) addPkg(pkgs, REPO);
if (PKGS_OVERRIDE) {
  for (const n of PKGS_OVERRIDE.split(",").map((x) => x.trim()).filter(Boolean)) {
    pkgs.push({ dir: n, fullName: n.includes("/") ? n : `${SCOPE}/${n}` });
  }
}
if (pkgs.length === 0) {
  console.error("[promote-npm] no publishable packages enumerated — wrong repo?");
  process.exit(1);
}

// ---- registry state + plan ----
function npmView(spec, fields) {
  try {
    const out = execFileSync("npm", ["view", spec, ...fields, "--json", "--registry", REGISTRY], {
      encoding: "utf8", timeout: 45_000, stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(out.trim() || "{}");
  } catch {
    return null; // package absent from the registry (or offline)
  }
}

// semver compare (a > b -> 1, a < b -> -1, equal -> 0). Prerelease rules per semver:
// release > prerelease; numeric identifiers compare numerically and rank below
// alphanumeric ones; a longer prerelease wins when all shared fields are equal.
function cmpVersion(a, b) {
  const parse = (v) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v ?? "").trim());
    if (!m) return null;
    return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : null };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return String(a) === String(b) ? 0 : String(a) > String(b) ? 1 : -1;
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] > pb.core[i] ? 1 : -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) { const d = Number(x) - Number(y); if (d) return d > 0 ? 1 : -1; }
    else if (nx) return -1;
    else if (ny) return 1;
    else if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

const plan = [];
const stats = { promote: 0, alreadyLatest: 0, notPublished: 0, noNext: 0, mismatch: 0 };
for (const { dir, fullName } of pkgs) {
  const info = npmView(fullName, ["dist-tags", "versions"]);
  const distTags = info?.["dist-tags"] || {};
  const versions = new Set(Array.isArray(info?.versions) ? info.versions : []);
  const latest = distTags.latest || null;
  const next = distTags.next || null;

  let target = null;
  let reason = null;
  if (PIN) {
    // --pin: point latest at the tag version explicitly — backfill for
    // pre-staged-channel packages, or rollback (may move latest backward
    // on purpose; that is the point).
    if (!versions.has(VERSION)) { stats.notPublished++; continue; }
    if (latest === VERSION) { stats.alreadyLatest++; continue; }
    target = VERSION; reason = "pin";
  } else {
    // default: per-package next -> latest. Every package published by the
    // train's "NPM Publish" run rides next under its OWN version (extension
    // versions differ from the release version), so the promote must follow
    // each package's next tag, not the release version. Never regress:
    // a next older than latest is a stale leftover, not a promote target.
    if (latest !== null && next !== null && latest === next) { stats.alreadyLatest++; continue; }
    if (next && (!latest || cmpVersion(next, latest) > 0)) { target = next; reason = "next"; }
    else if (!next && versions.has(VERSION) && latest !== VERSION) { target = VERSION; reason = "version"; }
    else if (!next) { stats.noNext++; continue; }
    else { stats.mismatch++; continue; }
  }

  if (target) {
    plan.push({ dir, fullName, latest, next, target, reason });
    stats.promote++;
  }
}

console.log(`[promote-npm] tag=${TAG} version=${VERSION} registry=${REGISTRY} mode=${PIN ? "pin" : "next"}${DRY ? " [dry-run]" : ""}`);
console.log(`[promote-npm] enumerated=${pkgs.length} promote=${stats.promote} alreadyLatest=${stats.alreadyLatest} notPublished=${stats.notPublished} noNext=${stats.noNext} nextMismatch=${stats.mismatch}`);
for (const p of plan) {
  console.log(`  → ${p.fullName} (${p.reason}) latest: ${p.latest || "-"} → ${p.target}${p.next ? ` [next was ${p.next}]` : ""}`);
}

if (DRY) {
  console.log(`[promote-npm] dry-run — nothing written. ${plan.length} package(s) would move latest.`);
  process.exit(0);
}

if (plan.length === 0) {
  console.log("[promote-npm] nothing to promote.");
  process.exit(0);
}

let failed = 0;
for (const p of plan) {
  try {
    execFileSync("npm", ["dist-tag", "add", `${p.fullName}@${p.target}`, "latest", "--registry", REGISTRY], {
      stdio: "inherit", timeout: 60_000,
    });
    console.log(`[promote-npm] + ${p.fullName}@${p.target} → latest`);
  } catch (e) {
    failed++;
    console.error(`[promote-npm] ✗ ${p.fullName}: ${e.message?.split("\n")[0]}`);
  }
}

if (failed > 0) {
  console.error(`[promote-npm] ${failed} package(s) failed — re-run with the same arguments (idempotent)`);
  process.exit(1);
}
console.log(`[promote-npm] done: ${plan.length} package(s) promoted.`);
