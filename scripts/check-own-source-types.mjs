#!/usr/bin/env node
/**
 * Gate: our OWN source (the directories the root tsconfig excludes) must not
 * gain new type errors.
 *
 * Why: `tsconfig.json` excludes extensions/, packages/, pi-plugins/ and
 * integrations/, so tsc never checked them. A missing import therefore
 * survived lint, the bundle step (esbuild does not type-check) and any test
 * that was not in the release chain -- e.g. `join()` used without an import in
 * packages/aiti-bridge/bin/aiti-mcp-register.mjs crashed the register CLI.
 *
 * Design: one tsc run over `tsconfig.own-source.json` (deliberately loose
 * strictness -- this is a regression net, not a typing project), errors keyed
 * as `<file>:TSxxxx` and compared with `scripts/.own-source-types-baseline.json`.
 * Existing errors are baselined; the gate blocks NEW ones while the backlog
 * burns down (same policy as check-ext-client-types and the CJK baseline).
 *
 * Usage:
 *   node scripts/check-own-source-types.mjs [--root <dir>] [--only <dir,dir>] [--update-baseline]
 *   node scripts/check-own-source-types.mjs --list
 *
 * This is the authoritative implementation; the aiti-dev gate wraps it so the
 * check that blocks a release is exactly the one developers run locally.
 *
 * Exit: 0 = no new errors; 1 = new type error(s); 2 = environment/setup error.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
const BASELINE = join(HERE, ".own-source-types-baseline.json");
const ONLY = (argOf("--only") || "").split(",").map((s) => s.trim()).filter(Boolean);
const UPDATE = has("--update-baseline");
const CONFIG = join(ROOT, "tsconfig.own-source.json");
const TSC_JS = join(ROOT, "node_modules", "typescript", "bin", "tsc");
const OWN_DIRS = ["extensions", "packages", "pi-plugins", "integrations"];

if (!existsSync(TSC_JS)) {
  console.error("[own-source-types] typescript not found in the checkout (npm install first)");
  process.exit(2);
}
if (!existsSync(CONFIG)) {
  console.error(`[own-source-types] missing ${CONFIG}`);
  process.exit(2);
}

const loadBaseline = () => {
  try {
    const raw = JSON.parse(readFileSync(BASELINE, "utf8"));
    return Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : [];
  } catch {
    return [];
  }
};

const runTsc = () =>
  new Promise((done) => {
    execFile(
      process.execPath,
      [TSC_JS, "-p", CONFIG, "--pretty", "false"],
      { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => done({ status: err && typeof err.code === "number" ? err.code : err ? 1 : 0, out: String(stdout || "") + String(stderr || "") }),
    );
  });

if (has("--list")) {
  console.log(`config:   ${CONFIG}`);
  console.log(`baseline: ${BASELINE} (${loadBaseline().length} entries)`);
  console.log(`scope:    ${OWN_DIRS.join(", ")}`);
  process.exit(0);
}

console.log(`[own-source-types] tsc -p ${relative(process.cwd(), CONFIG) || CONFIG} …`);
const { status, out } = await runTsc();
// tsc exits non-zero when it reports errors -- that is the normal case here.
if (status !== 0 && !/error TS\d+/.test(out)) {
  console.error("[own-source-types] tsc failed without diagnostics:");
  console.error(out.split("\n").slice(0, 20).join("\n"));
  process.exit(2);
}

const KEY_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const seen = new Map(); // key -> message
let foreign = 0;
for (const line of out.split("\n")) {
  const m = KEY_RE.exec(line.trim());
  if (!m) continue;
  const abs = resolve(ROOT, m[1]);
  const rel = relative(ROOT, abs).split(sep).join("/");
  const top = rel.split("/")[0];
  if (!OWN_DIRS.includes(top)) { foreign++; continue; }
  if (ONLY.length > 0 && !ONLY.some((needle) => rel.includes(needle))) continue;
  const key = `${rel}:${m[4]}`;
  if (!seen.has(key)) seen.set(key, m[5]);
}

const baseline = new Set(loadBaseline());
const current = [...seen.keys()].sort();
const fresh = current.filter((k) => !baseline.has(k));
const fixed = [...baseline].filter((k) => !seen.has(k));

if (UPDATE) {
  const body = "[\n" + current.map((k) => `  ${JSON.stringify(k)}`).join(",\n") + (current.length ? "\n" : "") + "]\n";
  writeFileSync(BASELINE, body);
  console.log(`[own-source-types] baseline updated: ${current.length} entries (was ${baseline.size}, fixed ${fixed.length})`);
  process.exit(0);
}

if (fresh.length > 0) {
  console.error(`[own-source-types] ${fresh.length} NEW type error(s):`);
  for (const k of fresh.slice(0, 40)) console.error(`  ${k}  ${(seen.get(k) || "").slice(0, 160)}`);
  if (fresh.length > 40) console.error(`  … ${fresh.length - 40} more`);
  console.error(`[own-source-types] fix them, or --update-baseline to accept the backlog (policy: only for existing code).`);
  process.exit(1);
}

console.log(`[own-source-types] OK -- ${current.length} baselined error(s), no new ones${fixed.length ? ` (${fixed.length} fixed since baseline; --update-baseline to tighten)` : ""}${foreign ? `; ${foreign} error(s) outside our source ignored` : ""}`);
