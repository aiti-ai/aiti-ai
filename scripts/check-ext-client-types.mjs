#!/usr/bin/env node
/**
 * Gate: extension CLIENT sources must type-check.
 *
 * Why: the repo tsconfig excludes `extensions/`, so nothing ever type-checked an extension's
 * client bundle. A missing import therefore survives lint, tests and the bundle step (esbuild does
 * not type-check) and only shows up as a runtime ReferenceError — that is how
 * @aiti-ai/aiti-codehub@0.1.6 shipped a work-items panel that threw on open:
 *
 *     import { useEffect, useMemo, useState, t } from "./host-shim";
 *     useSearchHistory({ apiUrl, ... })          // apiUrl never imported
 *
 * tsc reports exactly that class (`TS18004: No value exists in scope for the shorthand property`).
 *
 * Design: run tsc once per extension over `client/src/**` with CLI flags only (no generated
 * tsconfig, so nothing is written into the tree). Existing errors are baselined —
 * `scripts/.ext-client-types-baseline.json` records `dir → ["client/src/file.tsx:TSxxxx", ...]`, so the
 * gate is blocking for NEW errors while the backlog burns down as files get touched (same policy
 * as the CJK-comment baseline).
 *
 * Usage:
 *   node scripts/check-ext-client-types.mjs [--root <dir>] [--only <dir,dir>] [--update-baseline]
 *   node scripts/check-ext-client-types.mjs --list
 *
 * This is the authoritative implementation: `tools/publish-all.mjs` runs it per package before an
 * official publish (FAIL refuses the package) and the aiti-dev gate calls it too, so the check that
 * blocks a release is exactly the one developers run locally.
 *
 * Exit: 0 = no new errors; 1 = new type error(s) in client sources.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(name);
const ROOT = resolve(argOf("--root", join(HERE, "..")));
const BASELINE = join(HERE, ".ext-client-types-baseline");
const ONLY = (argOf("--only") || "").split(",").map((s) => s.trim()).filter(Boolean);
const UPDATE = has("--update-baseline");

const TSC = [
  join(ROOT, "node_modules", ".bin", "tsc"),
  join(ROOT, "node_modules", "typescript", "bin", "tsc"),
].find((p) => existsSync(p));
if (!TSC) {
  console.error("[ext-client-types] tsc not found in the checkout (npm install first)");
  process.exit(2);
}

/** CLI flags: strict enough to catch an unbound identifier, tolerant of extension path styles. */
const TSC_FLAGS = [
  "--noEmit",
  "--strict",
  "--skipLibCheck",
  "--target", "ES2023",
  "--module", "ESNext",
  "--moduleResolution", "Bundler",
  "--jsx", "react-jsx",
  "--allowImportingTsExtensions",
  // TS 7 refuses files-on-the-commandline when a tsconfig.json sits in cwd (every extension has
  // one); --ignoreConfig keeps the run self-contained without writing a generated config.
  "--ignoreConfig",
  "--lib", "ES2023,DOM",
  "--pretty", "false",
];

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Extensions that have client sources to check. */
function collectTargets() {
  const root = join(ROOT, "extensions");
  const targets = [];
  let dirs;
  try {
    dirs = readdirSync(root, { withFileTypes: true });
  } catch {
    return targets;
  }
  for (const entry of dirs) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (ONLY.length > 0 && !ONLY.some((needle) => entry.name.includes(needle))) continue;
    const srcDir = join(root, entry.name, "client", "src");
    if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) continue;
    const files = walk(srcDir);
    if (files.length === 0) continue;
    targets.push({ dir: entry.name, srcDir, files });
  }
  targets.sort((a, b) => a.dir.localeCompare(b.dir));
  return targets;
}

/**
 * `path(line,col): error TSxxxx: message` → `<path from extensions/>:TSxxxx`, or `null` when the
 * file is NOT one of this extension's own sources.
 *
 * Two path problems, both fixed here:
 *   1. tsc prints paths relative to the directory it ran in (the extension dir) — resolving them
 *      against the gate's own cwd yields a different key per invocation;
 *   2. a shared library resolves through whatever node_modules chain the runner has — the repo
 *      checkout locally, `/tmp/aiti-build-root/...` in CI — so the same error would carry a
 *      different path per machine and every run would look like "all new".
 *
 * The gate is about the extension's own client code (that is where a missing import lives), so
 * errors outside `extensions/<dir>/` are counted separately and never compared with the baseline.
 */
function keyOf(line, extDir) {
  const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+):/.exec(line.trim());
  if (!m) return null;
  const abs = resolve(join(ROOT, "extensions", extDir), m[1]);
  const ownRoot = join(ROOT, "extensions", extDir) + sep;
  if (!abs.startsWith(ownRoot)) return { foreign: true };
  const rel = relative(join(ROOT, "extensions"), abs).split(sep).join("/");
  return { key: `${rel}:${m[4]}`, message: m[0].replace(/^.+?: error /, "") };
}

function loadBaseline() {
  try {
    const raw = JSON.parse(readFileSync(BASELINE, "utf8"));
    const out = {};
    for (const [dir, keys] of Object.entries(raw)) {
      if (Array.isArray(keys)) out[dir] = keys.filter((k) => typeof k === "string").sort();
    }
    return out;
  } catch {
    return {};
  }
}

const targets = collectTargets();
if (has("--list")) {
  for (const t of targets) console.log(`${t.dir}\t${t.files.length} file(s)`);
  console.log(`[ext-client-types] ${targets.length} extension(s) with client sources`);
  process.exit(0);
}

const baseline = loadBaseline();
const next = {};
const failures = [];
let foreignTotal = 0;

/** One tsc run; resolves with its combined output (a non-zero exit is a normal "has errors"). */
function runTsc(target) {
  return new Promise((done) => {
    execFile(
      TSC,
      [...TSC_FLAGS, ...target.files],
      { cwd: join(ROOT, "extensions", target.dir), maxBuffer: 32 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => done(`${stdout || ""}${stderr || ""}`),
    );
  });
}

/**
 * tsc is a fresh process per extension (~5-15s each), so the run is pooled: enough concurrency to
 * keep the gate under a couple of minutes without starving the machine. Results stay ordered by
 * extension name so the report is deterministic.
 */
const outputs = new Array(targets.length);
{
  const CONCURRENCY = Math.min(6, targets.length || 1);
  let cursor = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= targets.length) return;
      outputs[index] = await runTsc(targets[index]);
    }
  });
  await Promise.all(workers);
}

for (let i = 0; i < targets.length; i++) {
  const target = targets[i];
  const out = outputs[i] ?? "";
  const keys = new Set();
  let foreign = 0;
  for (const line of String(out).split("\n")) {
    const parsed = keyOf(line, target.dir);
    if (!parsed) continue;
    if (parsed.foreign) foreign++;
    else keys.add(parsed.key);
  }
  if (foreign > 0) foreignTotal += foreign;
  const sorted = [...keys].sort();
  if (sorted.length > 0) next[target.dir] = sorted;
  const known = new Set(baseline[target.dir] ?? []);
  const fresh = sorted.filter((k) => !known.has(k));
  if (fresh.length > 0) {
    failures.push({ dir: target.dir, keys: fresh, total: sorted.length });
    console.log(`\n[ext-client-types] ✗ ${target.dir}: ${fresh.length} new error(s) (baseline had ${known.size})`);
    for (const k of fresh.slice(0, 12)) console.log(`  + ${k}`);
    const firstLine = String(out).split("\n").find((l) => l.includes("error TS"));
    if (firstLine) console.log(`  tsc: ${firstLine.trim().slice(0, 240)}`);
  }
}

if (UPDATE) {
  const merged = { ...next };
  for (const [dir, keys] of Object.entries(baseline)) {
    if (!(dir in merged)) merged[dir] = keys; // keep entries of extensions that were filtered out
  }
  writeFileSync(BASELINE, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`[ext-client-types] baseline written: ${relative(process.cwd(), BASELINE)} (${Object.keys(merged).length} dirs)`);
  process.exit(0);
}

if (failures.length > 0) {
  console.error(`\n[ext-client-types] ✗ ${failures.length} extension(s) gained type errors in client sources`);
  console.error("[ext-client-types] fix them, or (only for pre-existing backlog) re-baseline with --update-baseline");
  process.exit(1);
}

const shrank = Object.entries(baseline).filter(([dir, keys]) => (next[dir] ?? []).length < keys.length);
console.log(
  `[ext-client-types] ✓ ${targets.length} extension(s) checked, no new type errors` +
    (foreignTotal > 0 ? ` · ${foreignTotal} error(s) in shared/other files (not gated)` : "") +
    (shrank.length > 0 ? ` · ${shrank.length} baseline entr(ies) can shrink (run --update-baseline)` : ""),
);