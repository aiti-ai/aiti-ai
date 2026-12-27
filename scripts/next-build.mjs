#!/usr/bin/env node
/**
 * next-build.mjs — the `npm run build` entry.
 *
 * Two jobs:
 *
 * 1. Heap ceiling. The webpack build of the full host needs well over V8's default
 *    ~4 GB old-space. Sizing the ceiling from physical memory costs nothing when
 *    the build stays smaller and is what makes the same command work on a dev
 *    laptop and on a 64 GB workstation. NODE_OPTIONS is set on the child rather
 *    than written as `VAR=value` inside the npm script: npm runs scripts through
 *    sh on POSIX and cmd on Windows, and only the former expands that form. An
 *    explicit --max-old-space-size in the caller's NODE_OPTIONS always wins.
 *
 * 2. Temp-dir build + atomic swap. `next build` wipes the dist dir it writes to,
 *    so building in place destroyed the running production server's `.next`
 *    mid-build (missing manifests/chunks, failed restarts — 2026-12-26). Here
 *    every build goes to a sibling `<dist>.build` directory and is only moved
 *    into `<dist>` after it exits 0 with a complete BUILD_ID. A failed or
 *    interrupted build leaves the previous `.next` untouched. The webpack/swc
 *    cache (`<dist>/cache`, not used by `next start`) is carried into the build
 *    dir before the build and moves back with the new build on success (or is
 *    restored on failure), so the build stays incremental even though the
 *    artifact directory is replaced.
 *
 *    Next also appends `<distDir>/types/**` entries to tsconfig.json and rewrites
 *    next-env.d.ts with the dist dir it built into; both are patched back to the
 *    real target after the build so the temporary name never lands in git or in
 *    the type checker's view. The same goes for the distDir string Next bakes into
 *    server chunks and manifests (required-server-files, route-module contexts):
 *    those references are retargeted to the real dist dir right before the swap.
 *
 *   npm run build                 # webpack (release parity)
 *   npm run build -- --turbopack  # any extra args go straight to `next build`
 */
import { spawn } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { totalmem } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Heap ceiling in MB for a host with `totalBytes` of RAM.
 *
 * Two bands, because the same command runs on a 16 GB CI runner and on a 64 GB
 * workstation: below 32 GB the ceiling stays at 2× V8's default (4–8 GB), which is
 * what the 16 GB runners have headroom for; at or above 32 GB it opens up to 60% of
 * RAM (capped at 24 GB). V8 treats the value as a cap and grows on demand, so the
 * higher band costs nothing on a small build and is what stops the 58 GB hosts from
 * dying at the default 4 GB. Shared with scripts/local.mjs so the two build paths
 * cannot drift. */
export function webpackHeapMb(totalBytes = totalmem()) {
  const totalGb = totalBytes / 2 ** 30;
  const heapGb = totalGb >= 32
    ? Math.min(24, Math.round(totalGb * 0.6))
    : Math.max(4, Math.min(8, Math.round(totalGb * 0.5)));
  return heapGb * 1024;
}

export function buildEnv(env = process.env) {
  if (/--max-old-space-size/.test(env.NODE_OPTIONS ?? "")) return { ...env };
  return { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --max-old-space-size=${webpackHeapMb()}`.trim() };
}

/** The dist dir next.config would pick for this environment. */
export function resolveTargetDistDir(env = process.env) {
  const raw = env.PI_WEB_DIST_DIR?.trim() || (env.PI_WEB_DEV_DIST ? ".next-dev" : ".next");
  return raw.replace(/^\.\//, "").replace(/[\\/]+$/, "");
}

/** Sibling build directory used while `next build` runs (constant name per target so
 *  the webpack/swc cache inside it keeps its absolute path across builds). */
export function buildDirFor(targetDist) {
  return `${targetDist}.build`;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Remove the `<tmpDist>/types/**` include entries Next appended to tsconfig.json.
 *  Returns the original text when the strip reproduces it byte-for-byte; otherwise
 *  the stripped text (callers still write it — a build must not leave the temp
 *  dist name behind in a tracked file). */
export function stripTempDistEntries(text, tmpDist) {
  const entryRe = new RegExp(
    `^[ \\t]*"${escapeRe(tmpDist)}/(?:dev/)?types/\\*\\*/\\*\\.ts"[ \\t]*,?[ \\t]*\\r?\\n`,
    "gm",
  );
  let out = text.replace(entryRe, "");
  // an entry that used to be last in the array left a trailing comma on its predecessor
  out = out.replace(/,(\s*\r?\n\s*\])/, "$1");
  return out;
}

/** Rewrite embedded dist-dir references (`distDir: "<tmp>"`, `<tmp>/static/...`, the
 *  required-server-files file list, ...) inside the finished build to the real target
 *  name. Next bakes the configured distDir string into server chunks and manifests at
 *  build time; after the directory is swapped to `<dist>` those would point at the
 *  temp dir. `cache/` (build cache, never read at runtime) is left untouched so its
 *  constant temp path stays valid for the next incremental build. Returns the number
 *  of files changed. */
export function rewriteDistDirRefs(rootAbs, fromDist, toDist) {
  const fromBuf = Buffer.from(fromDist);
  const re = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRe(fromDist)}(?![A-Za-z0-9_.-])`, "g");
  let changed = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (e.name === "cache") continue;
        walk(p);
        continue;
      }
      if (!st.isFile()) continue;
      let buf;
      try { buf = readFileSync(p); } catch { continue; }
      if (!buf.includes(fromBuf)) continue;
      if (buf.includes(0)) continue; // binary: never rewrite
      const text = buf.toString("utf8");
      const next = text.replace(re, () => toDist);
      if (next !== text) {
        writeFileSync(p, next);
        changed++;
      }
    }
  };
  walk(rootAbs);
  return changed;
}

/** Next's standalone output nests a copy of the dist dir under `standalone/<distDir>`;
 *  rename that copy from the temp name to the real target before the swap. */
export function renameStandaloneDistDir(tmpAbs, tmpDist, targetDist) {
  if (tmpDist === targetDist) return false;
  const from = join(tmpAbs, "standalone", tmpDist);
  const to = join(tmpAbs, "standalone", targetDist);
  if (!existsSync(from)) return false;
  // Tracing can leave a partial dist dir under the real name in the same output tree;
  // the configured dist copy is the complete one, so it replaces that directory.
  if (existsSync(to)) rmSync(to, { recursive: true, force: true });
  renameSync(from, to);
  return true;
}

/** Point next-env.d.ts at the real dist dir (Next wrote the temp one). */
export function rewriteNextEnvText(text, tmpDist, targetDist) {
  const from = `./${tmpDist.replace(/\\/g, "/")}/`;
  const to = `./${targetDist.replace(/\\/g, "/")}/`;
  return text.split(from).join(to);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/** Acquire `<target>.lock` as an atomic directory. A stale lock (dead pid) is
 *  replaced; a live owner makes a concurrent build fail fast instead of corrupting
 *  each other's build dir. Returns the lock dir path, or null when held. */
export function acquireBuildLock(repo, targetDist) {
  const lockDir = join(repo, `${targetDist}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      return lockDir;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      let owner = 0;
      try { owner = Number(readFileSync(join(lockDir, "pid"), "utf8").trim()); } catch { /* raced/incomplete */ }
      if (pidAlive(owner) && owner !== process.pid) {
        console.error(`[build] another build holds ${lockDir} (pid ${owner}) — wait for it to finish`);
        return null;
      }
      if (pidAlive(owner) && owner === process.pid) return lockDir;
      try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* retry */ }
    }
  }
  console.error(`[build] could not acquire ${lockDir}`);
  return null;
}

export function releaseBuildLock(lockDir) {
  try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** Move a directory out of the way (rename; cross-nothing — same parent). On Windows a
 *  running process may pin the old dir: fall back to removing it first. */
function vacateDir(dirAbs) {
  if (!existsSync(dirAbs)) return null;
  const aside = `${dirAbs}.old-${process.pid}-${Date.now().toString(36)}`;
  try {
    renameSync(dirAbs, aside);
    return aside;
  } catch (e) {
    console.warn(`[build] could not move ${dirAbs} aside (${e?.code || e}) — replacing in place`);
    rmSync(dirAbs, { recursive: true, force: true });
    return null;
  }
}

/** Atomically publish the finished build: rename tmp → target, keeping the old
 *  tree aside until the new one is in place (restored if the second rename fails). */
export function swapBuiltDir(tmpAbs, targetAbs) {
  const aside = vacateDir(targetAbs);
  try {
    renameSync(tmpAbs, targetAbs);
  } catch (e) {
    if (aside) {
      try { renameSync(aside, targetAbs); } catch { /* keep the aside copy for manual recovery */ }
    }
    throw e;
  }
  if (aside) rmSync(aside, { recursive: true, force: true });
}

/** Carry the build cache from the live target into the build dir (and back on
 *  failure) so repeated builds stay incremental across the swap. */
function moveCache(fromDir, toDir) {
  const from = join(fromDir, "cache");
  const to = join(toDir, "cache");
  if (!existsSync(from) || existsSync(to)) return false;
  try {
    mkdirSync(toDir, { recursive: true });
    renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const bin = join(REPO, "node_modules", "next", "dist", "bin", "next");
  if (!existsSync(bin)) {
    console.error("[build] next is not installed — run npm install first");
    process.exit(1);
  }
  const args = process.argv.slice(2);
  const nextArgs = ["build", ...(args.length ? args : ["--webpack"])];
  const env = buildEnv();
  const heap = /--max-old-space-size=(\d+)/.exec(env.NODE_OPTIONS)?.[1];
  if (heap) console.log(`[build] heap ceiling ${heap} MB`);

  const targetDist = resolveTargetDistDir();
  const targetAbs = resolve(REPO, targetDist);
  const rel = relative(REPO, targetAbs);
  const insideRepo = !isAbsolute(targetDist) && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  if (!insideRepo) {
    // Explicit external dist dir: keep the legacy direct build (nothing to swap safely).
    console.warn(`[build] dist dir "${targetDist}" is not inside the repo — building in place`);
    const child = spawn(process.execPath, [bin, ...nextArgs], { cwd: REPO, env, stdio: "inherit", windowsHide: true });
    child.on("exit", (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      else process.exit(code ?? 1);
    });
    return;
  }

  const tmpDist = buildDirFor(targetDist);
  const tmpAbs = resolve(REPO, tmpDist);
  const lockDir = acquireBuildLock(REPO, targetDist);
  if (!lockDir) process.exit(1);

  const tsconfigPath = join(REPO, "tsconfig.json");
  const nextEnvPath = join(REPO, "next-env.d.ts");
  const tsSnapshot = existsSync(tsconfigPath) ? readFileSync(tsconfigPath, "utf8") : null;
  const nextEnvSnapshot = existsSync(nextEnvPath) ? readFileSync(nextEnvPath, "utf8") : null;
  const hadTarget = existsSync(targetAbs);

  // fresh build dir; keep the previous build's cache by moving it in (fast rename)
  try { rmSync(tmpAbs, { recursive: true, force: true }); } catch { /* ignore */ }
  mkdirSync(tmpAbs, { recursive: true });
  const cacheMovedIn = moveCache(targetAbs, tmpAbs);

  const childEnv = { ...env, PI_WEB_DIST_DIR: tmpDist };
  console.log(`[build] target ${targetDist} — building into ${tmpDist}, atomic swap on success`);
  let finished = false;

  const finish = (code, signal) => {
    if (finished) return;
    finished = true;
    let exitCode = code ?? 1;
    let ok = exitCode === 0 && !signal;
    if (ok && !existsSync(join(tmpAbs, "BUILD_ID"))) {
      console.error(`[build] next build exited 0 but ${tmpDist}/BUILD_ID is missing — keeping the previous build`);
      ok = false;
      exitCode = 1;
    }
    // tsconfig.json: drop the include entries Next added for the temp dist dir
    try {
      if (tsSnapshot !== null && existsSync(tsconfigPath)) {
        const cur = readFileSync(tsconfigPath, "utf8");
        if (cur !== tsSnapshot) {
          const stripped = stripTempDistEntries(cur, tmpDist);
          if (stripped === tsSnapshot) writeFileSync(tsconfigPath, tsSnapshot);
          else if (stripped !== cur) writeFileSync(tsconfigPath, stripped);
          else console.warn(`[build] tsconfig.json changed during the build (not by this script) — left as is`);
        }
      }
    } catch (e) {
      console.warn(`[build] tsconfig cleanup skipped: ${e?.message || e}`);
    }
    // next-env.d.ts: point at the real dist dir when promoting, restore on failure
    try {
      if (ok) {
        const cur = existsSync(nextEnvPath) ? readFileSync(nextEnvPath, "utf8") : null;
        if (cur !== null) {
          const fixed = rewriteNextEnvText(cur, tmpDist, targetDist);
          if (fixed !== cur) writeFileSync(nextEnvPath, fixed);
        }
      } else if (nextEnvSnapshot !== null) {
        writeFileSync(nextEnvPath, nextEnvSnapshot);
      } else if (existsSync(nextEnvPath)) {
        // fresh checkout without next-env.d.ts: never leave it pointing at the removed temp dir
        const cur = readFileSync(nextEnvPath, "utf8");
        const fixed = rewriteNextEnvText(cur, tmpDist, targetDist);
        if (fixed !== cur) writeFileSync(nextEnvPath, fixed);
      }
    } catch (e) {
      console.warn(`[build] next-env.d.ts cleanup skipped: ${e?.message || e}`);
    }
    if (ok) {
      try {
        if (renameStandaloneDistDir(tmpAbs, tmpDist, targetDist)) {
          console.log(`[build] standalone dist dir ${tmpDist} → ${targetDist}`);
        }
        const retargeted = rewriteDistDirRefs(tmpAbs, tmpDist, targetDist);
        if (retargeted > 0) console.log(`[build] retargeted ${retargeted} built file(s) from ${tmpDist} to ${targetDist}`);
        swapBuiltDir(tmpAbs, targetAbs);
        console.log(`[build] ✓ ${tmpDist} → ${targetDist} (atomic swap)`);
      } catch (e) {
        console.error(`[build] swap failed: ${e?.message || e} — previous ${targetDist} kept`);
        ok = false;
        exitCode = 1;
      }
    }
    if (!ok) {
      // keep the previous build intact: give the cache back, drop the partial build
      if (cacheMovedIn && hadTarget) moveCache(tmpAbs, targetAbs);
      try { rmSync(tmpAbs, { recursive: true, force: true }); } catch { /* ignore */ }
      console.error(`[build] build failed — previous ${targetDist} (if any) left untouched`);
    }
    releaseBuildLock(lockDir);
    if (signal) process.kill(process.pid, signal);
    else process.exit(exitCode);
  };

  const child = spawn(process.execPath, [bin, ...nextArgs], { cwd: REPO, env: childEnv, stdio: "inherit", windowsHide: true });
  child.on("error", (e) => {
    console.error(`[build] failed to spawn next: ${e?.message || e}`);
    finish(1, null);
  });
  child.on("exit", (code, signal) => finish(code, signal));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
