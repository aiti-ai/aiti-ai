// Heap-ceiling policy for `npm run build` (scripts/next-build.mjs). The numbers are a
// compatibility surface: CI runners (16 GB) must keep their headroom, while the big
// workstations need room past the 4 GB default that used to abort the build.
import test from "node:test";
import assert from "node:assert/strict";
import { webpackHeapMb } from "./next-build.mjs";

const GB = 2 ** 30;
const gb = (n) => webpackHeapMb(n * GB) / 1024;

test("small hosts keep V8's default-ish ceiling", () => {
  assert.equal(gb(4), 4);
  assert.equal(gb(8), 4);
  assert.equal(gb(16), 8); // GitHub's ubuntu-latest runners
});

test("large hosts scale up to 60% of RAM, capped at 24 GB", () => {
  assert.equal(gb(32), 19);
  assert.equal(gb(58), 24); // 0.6 × 58 = 34.8 → capped
  assert.equal(gb(128), 24);
});

test("an explicit NODE_OPTIONS wins over the policy", async () => {
  const { buildEnv } = await import("./next-build.mjs");
  const pinned = { NODE_OPTIONS: "--max-old-space-size=2048" };
  assert.equal(buildEnv(pinned).NODE_OPTIONS, "--max-old-space-size=2048");
  const merged = buildEnv({ NODE_OPTIONS: "--trace-warnings" }).NODE_OPTIONS;
  assert.match(merged, /^--trace-warnings --max-old-space-size=\d+$/);
});
// ---- temp-dir build + atomic swap helpers ---------------------------------
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

test("resolveTargetDistDir mirrors next.config (PI_WEB_DIST_DIR > dev dist > .next)", async () => {
  const { resolveTargetDistDir } = await import("./next-build.mjs");
  assert.equal(resolveTargetDistDir({}), ".next");
  assert.equal(resolveTargetDistDir({ PI_WEB_DEV_DIST: "1" }), ".next-dev");
  assert.equal(resolveTargetDistDir({ PI_WEB_DIST_DIR: "custom-dist/" }), "custom-dist");
  assert.equal(resolveTargetDistDir({ PI_WEB_DEV_DIST: "1", PI_WEB_DIST_DIR: ".next-e02" }), ".next-e02");
});

test("stripTempDistEntries removes the include entries Next appends for the temp dist", async () => {
  const { stripTempDistEntries } = await import("./next-build.mjs");
  const original = JSON.stringify({
    compilerOptions: { strict: true },
    include: ["next-env.d.ts", "**/*.ts", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"],
  }, null, 2) + "\n";
  const nextWritten = JSON.stringify({
    compilerOptions: { strict: true },
    include: [
      "next-env.d.ts", "**/*.ts", ".next/types/**/*.ts", ".next/dev/types/**/*.ts",
      ".next.build/types/**/*.ts", ".next.build/dev/types/**/*.ts",
    ],
  }, null, 2) + "\n";
  const stripped = stripTempDistEntries(nextWritten, ".next.build");
  assert.equal(stripped, original, "byte-identical restore of the pre-build tsconfig");
  assert.ok(!stripped.includes(".next.build"));
});

test("rewriteNextEnvText points next-env.d.ts at the real target dist", async () => {
  const { rewriteNextEnvText } = await import("./next-build.mjs");
  const written = '/// <reference types="next" />\nimport "./.next.build/types/routes.d.ts";\nimport "./.next.build/types/root-params.d.ts";\n';
  const fixed = rewriteNextEnvText(written, ".next.build", ".next");
  assert.match(fixed, /"\.\/\.next\/types\/routes\.d\.ts"/);
  assert.ok(!fixed.includes(".next.build"));
});

test("swapBuiltDir replaces the old tree and keeps it intact on failure", async () => {
  const { swapBuiltDir } = await import("./next-build.mjs");
  const dir = mkdtempSync(join(tmpdir(), "nb-swap-"));
  try {
    const target = join(dir, ".next");
    const tmp = join(dir, ".next.build");
    mkdirSync(target, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(target, "BUILD_ID"), "old");
    writeFileSync(join(tmp, "BUILD_ID"), "new");
    swapBuiltDir(tmp, target);
    assert.equal(readFileSync(join(target, "BUILD_ID"), "utf8"), "new");
    assert.ok(!existsSync(tmp));
    // target missing → plain rename
    const tmp2 = join(dir, ".next.build");
    mkdirSync(tmp2, { recursive: true });
    writeFileSync(join(tmp2, "BUILD_ID"), "newer");
    swapBuiltDir(tmp2, target);
    assert.equal(readFileSync(join(target, "BUILD_ID"), "utf8"), "newer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a throwaway repo with a fake `next` binary so the whole temp-dir flow can run
 *  without a real 7-minute Next build. The fake mimics what Next rewrites in the repo. */
function fakeRepo({ buildOk }) {
  const repo = mkdtempSync(join(tmpdir(), "nb-flow-"));
  cpSync(join(HERE, "next-build.mjs"), join(repo, "scripts", "next-build.mjs"));
  mkdirSync(join(repo, "node_modules", "next", "dist", "bin"), { recursive: true });
  const fakeNext = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const repo = process.cwd();
if (process.argv[2] !== "build") process.exit(2);
const dist = process.env.PI_WEB_DIST_DIR || "";
if (dist !== ".next.build") { console.error("unexpected PI_WEB_DIST_DIR=" + dist); process.exit(3); }
fs.mkdirSync(dist, { recursive: true });
// Next appends the temp dist types globs to tsconfig.json
const tsPath = path.join(repo, "tsconfig.json");
const ts = JSON.parse(fs.readFileSync(tsPath, "utf8"));
for (const g of [dist + "/types/**/*.ts", dist + "/dev/types/**/*.ts"]) if (!ts.include.includes(g)) ts.include.push(g);
fs.writeFileSync(tsPath, JSON.stringify(ts, null, 2) + "\\n");
// and rewrites next-env.d.ts with the dist dir it built into
fs.writeFileSync(path.join(repo, "next-env.d.ts"), '/// <reference types="next" />\\nimport "./' + dist + '/types/routes.d.ts";\\n');
if (!${JSON.stringify(buildOk)}) process.exit(1);
fs.writeFileSync(path.join(dist, "BUILD_ID"), "fresh-build\\n");
fs.writeFileSync(path.join(dist, "prerender-manifest.json"), "{}\\n");
fs.mkdirSync(path.join(dist, "types"), { recursive: true });
fs.writeFileSync(path.join(dist, "types", "routes.d.ts"), "export {};\\n");
// Next bakes the configured distDir into server chunks and manifests
fs.writeFileSync(path.join(dist, "required-server-files.json"), JSON.stringify({ config: { distDir: dist } }));
fs.mkdirSync(path.join(dist, "server"), { recursive: true });
fs.writeFileSync(path.join(dist, "server", "chunk.js"), 'const c={distDir:"' + dist + '"};');
// standalone output nests a copy of the dist dir under standalone/<distDir>
fs.mkdirSync(path.join(dist, "standalone", dist, "server"), { recursive: true });
fs.writeFileSync(path.join(dist, "standalone", dist, "server", "page.js"), 'require("' + dist + '/server/chunk.js");');
// keep whatever cache seed was moved into the build dir
`;
  writeFileSync(join(repo, "node_modules", "next", "dist", "bin", "next"), fakeNext);
  const tsconfig = JSON.stringify({
    compilerOptions: { strict: true },
    include: ["next-env.d.ts", "**/*.ts", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"],
  }, null, 2) + "\n";
  writeFileSync(join(repo, "tsconfig.json"), tsconfig);
  writeFileSync(join(repo, "next-env.d.ts"), '/// <reference types="next" />\nimport "./.next/types/routes.d.ts";\n');
  // previous build: old BUILD_ID + a cache seed
  mkdirSync(join(repo, ".next", "cache", "webpack"), { recursive: true });
  writeFileSync(join(repo, ".next", "BUILD_ID"), "old-build\n");
  writeFileSync(join(repo, ".next", "cache", "webpack", "seed.txt"), "warm\n");
  return { repo, tsconfig };
}

test("rewriteDistDirRefs retargets embedded temp paths (skipping cache and binary files)", async () => {
  const { rewriteDistDirRefs } = await import("./next-build.mjs");
  const { mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "nb-rewrite-"));
  try {
    mkdirSync(join(dir, "server"), { recursive: true });
    mkdirSync(join(dir, "cache", "webpack"), { recursive: true });
    writeFileSync(join(dir, "required-server-files.json"), JSON.stringify({ config: { distDir: ".next.build" }, files: [".next.build/package.json"] }));
    writeFileSync(join(dir, "server", "chunk.js"), 'const x={distDir:".next.build"};require(".next.build/static/c.js");');
    writeFileSync(join(dir, "cache", "webpack", "pack.bin"), Buffer.from([0, 46, 110, 101, 120, 116, 46, 98, 117, 105, 108, 100])); // binary with NUL + ".next.build"
    const changed = rewriteDistDirRefs(dir, ".next.build", ".next");
    assert.equal(changed, 2);
    const rs = JSON.parse(readFileSync(join(dir, "required-server-files.json"), "utf8"));
    assert.equal(rs.config.distDir, ".next");
    assert.deepEqual(rs.files, [".next/package.json"]);
    const chunk = readFileSync(join(dir, "server", "chunk.js"), "utf8");
    assert.match(chunk, /distDir:"\.next"/);
    assert.match(chunk, /require\("\.next\/static\/c\.js"\)/);
    assert.ok(!chunk.includes(".next.build"));
    // cache is never rewritten
    assert.ok(readFileSync(join(dir, "cache", "webpack", "pack.bin")).includes(Buffer.from(".next.build")));
    // a longer name sharing the prefix is untouched
    writeFileSync(join(dir, "other.js"), '.next.builder');
    assert.equal(rewriteDistDirRefs(dir, ".next.build", ".next"), 0);
    assert.equal(readFileSync(join(dir, "other.js"), "utf8"), ".next.builder");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("npm run build flow: builds into .next.build, swaps on success, restores repo files", () => {
  const { repo, tsconfig } = fakeRepo({ buildOk: true });
  try {
    const r = spawnSync(process.execPath, [join(repo, "scripts", "next-build.mjs")], {
      cwd: repo, encoding: "utf8", env: { ...process.env, PI_WEB_DIST_DIR: "" },
    });
    assert.equal(r.status, 0, `stderr=${r.stderr}\nstdout=${r.stdout}`);
    assert.equal(readFileSync(join(repo, ".next", "BUILD_ID"), "utf8"), "fresh-build\n");
    assert.ok(existsSync(join(repo, ".next", "types", "routes.d.ts")));
    // the temp dist name was retargeted inside the built artifacts
    assert.match(readFileSync(join(repo, ".next", "server", "chunk.js"), "utf8"), /distDir:"\.next"/);
    // and the nested standalone copy was renamed to the real dist dir too
    const standalonePage = join(repo, ".next", "standalone", ".next", "server", "page.js");
    assert.ok(existsSync(standalonePage), "standalone nested dist dir renamed to .next");
    assert.ok(!existsSync(join(repo, ".next", "standalone", ".next.build")));
    assert.match(readFileSync(standalonePage, "utf8"), /require\("\.next\/server\/chunk\.js"\)/);
    assert.equal(JSON.parse(readFileSync(join(repo, ".next", "required-server-files.json"), "utf8")).config.distDir, ".next");
    assert.ok(!existsSync(join(repo, ".next.build")), "temp build dir removed by the swap");
    assert.ok(!existsSync(join(repo, ".next.lock")), "lock released");
    // tsconfig had the temp entries added and removed again
    assert.equal(readFileSync(join(repo, "tsconfig.json"), "utf8"), tsconfig);
    // next-env.d.ts points at the real dist again
    const envDts = readFileSync(join(repo, "next-env.d.ts"), "utf8");
    assert.match(envDts, /"\.\/\.next\/types\/routes\.d\.ts"/);
    assert.ok(!envDts.includes(".next.build"));
    // the warm cache moved with the build
    assert.equal(readFileSync(join(repo, ".next", "cache", "webpack", "seed.txt"), "utf8"), "warm\n");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("npm run build flow: a failed build leaves .next, tsconfig, next-env and cache untouched", () => {
  const { repo, tsconfig } = fakeRepo({ buildOk: false });
  try {
    const envDtsBefore = readFileSync(join(repo, "next-env.d.ts"), "utf8");
    const r = spawnSync(process.execPath, [join(repo, "scripts", "next-build.mjs")], {
      cwd: repo, encoding: "utf8", env: { ...process.env, PI_WEB_DIST_DIR: "" },
    });
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(repo, ".next", "BUILD_ID"), "utf8"), "old-build\n");
    assert.ok(!existsSync(join(repo, ".next.build")));
    assert.ok(!existsSync(join(repo, ".next.lock")));
    assert.equal(readFileSync(join(repo, "tsconfig.json"), "utf8"), tsconfig);
    assert.equal(readFileSync(join(repo, "next-env.d.ts"), "utf8"), envDtsBefore);
    assert.equal(readFileSync(join(repo, ".next", "cache", "webpack", "seed.txt"), "utf8"), "warm\n");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("npm run build flow: a live lock makes a concurrent build fail fast without touching .next", () => {
  const { repo } = fakeRepo({ buildOk: true });
  try {
    mkdirSync(join(repo, ".next.lock"), { recursive: true });
    writeFileSync(join(repo, ".next.lock", "pid"), String(process.pid));
    const r = spawnSync(process.execPath, [join(repo, "scripts", "next-build.mjs")], {
      cwd: repo, encoding: "utf8", env: { ...process.env, PI_WEB_DIST_DIR: "" },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /another build/);
    assert.equal(readFileSync(join(repo, ".next", "BUILD_ID"), "utf8"), "old-build\n");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
