/**
 * Shared-layer self-heal — the fix for the 2026-11-23 outage class.
 *
 * Failure mode: a batch of agent extensions (qoder/pi/zcode/omp/codebuddy/…) is
 * deployed with code that imports a NEW export from `@aiti-ai/ext-shared`, while
 * the shared-root copy (`<webRoot>/node_modules/@aiti-ai/ext-shared`, installed
 * by aiti-extman's reconcile from the npm registry) still predates that export.
 * Every jiti load of those extensions then fails ("(0, _x.newFn) is not a
 * function" / "Cannot find module './new-file.ts'"), their sessionProviders never
 * register, and every click on those agents' history rows 404s into the
 * read-only viewer — with the state persisting across reloads until a later
 * reconcile happens to upgrade the package.
 *
 * Heal: when the repo checkout itself is the running cwd (dev machine form —
 * `extensions/_shared` exists next to the process cwd), copy the repo's
 * `_shared` code files over the shared-root package and let the caller reload.
 * The repo is the authoritative source on a dev machine, so this converges the
 * shared root to exactly what the deployed extension code expects. Install
 * forms (Docker / bare npm) have no repo checkout → the guard fails and this
 * is a no-op; they rely on the normal publish → reconcile path instead.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { webRoot, extensionsRoot } from "./data-dir.ts";

/**
 * Load-failure messages worth healing. Deliberately narrow: both patterns
 * indicate a missing module-graph member (jiti/bundler import-interop call or
 * a missing relative module), not an ordinary TypeError from extension code
 * (a plain "x.y is not a function" bug must NOT trigger file copies).
 */
// The bare-specifier branch is deliberately narrow to the shared package itself:
// a missing `@aiti-ai/ext-shared/...` export means the shared-root copy predates the
// deployed code (stale package OR a dangling link at the slot) — both are healed by
// converging from the repo source. Arbitrary bare specifiers (e.g. `react`) stay out:
// a genuinely wrong dependency declaration is a manifest bug, not something to fix
// by copying files.
const HEALABLE = /\(0\s*,\s*[\w$][\w$.]*\) is not a function|Cannot find module '\.\/|Cannot find module '\.\.\/|Cannot find module '@aiti-ai\/ext-shared\//;

export function healCandidate(failures: Map<string, string>): boolean {
  for (const msg of failures.values()) {
    if (HEALABLE.test(msg)) return true;
  }
  return false;
}

/** Code file extensions copied by the heal; tests and the package manifest never move. */
const COPYABLE = /\.(ts|mjs|js|cjs)$/;

/**
 * Copy the repo's `extensions/_shared` code files over the shared-root
 * `@aiti-ai/ext-shared` package. Same-name overwrite only (no deletions — the
 * installed package may legitimately carry files the worktree no longer has);
 * package.json is never touched (the installed version stays npm-owned and the
 * next publish/reconcile converges it).
 *
 * A DANGLING symlink at the shared-root slot (observed 2026-12-06: a relative
 * `ext-shared -> ../../_shared` written through a symlinked build root — the old
 * existsSync guard treated it as "not installed" and gave up, defeating the heal
 * exactly when it was needed) is removed and the full package is materialized
 * from the repo source instead (see materializeFromRepo). A LIVE symlink is left
 * alone: it already points at an authoritative tree. An EMPTY slot (never
 * installed) is materialized too — with a repo checkout present there is no
 * reason to leave the extension broken until the next reconcile.
 *
 * Writes go through temp-file + rename so a concurrent jiti read can never see
 * a half-written file. Returns the number of files written; 0 when any guard
 * fails (no repo checkout, package name mismatch, live non-package slot).
 */
export function syncSharedLayerFromRepo(cwd = process.cwd()): number {
  const repoShared = join(cwd, "extensions", "_shared");
  let name = "";
  try {
    name = (JSON.parse(readFileSync(join(repoShared, "package.json"), "utf8")) as { name?: unknown }).name as string;
  } catch {
    return 0;
  }
  if (name !== "@aiti-ai/ext-shared") return 0;
  const sharedRoot = dirname(extensionsRoot());
  const target = join(sharedRoot, "node_modules", "@aiti-ai", "ext-shared");
  let st: ReturnType<typeof lstatSync> | null = null;
  try { st = lstatSync(target); } catch { /* absent */ }
  if (st?.isSymbolicLink()) {
    let live = false;
    try { live = statSync(target).isDirectory(); } catch { /* dangling */ }
    if (live) return 0; // live link (e.g. at the repo source) is already authoritative — nothing to heal
    try { unlinkSync(target); } catch { return 0; }
    st = null; // dangling link cleared — fall through to materialize a full package
  }
  if (!st) return materializeFromRepo(repoShared, target);
  if (!existsSync(join(target, "package.json"))) return 0;
  let copied = 0;
  for (const file of readdirSync(repoShared)) {
    if (!COPYABLE.test(file) || /\.test\.(mjs|js|cjs|ts)$/.test(file)) continue;
    const src = join(repoShared, file);
    let isFile = false;
    try {
      isFile = statSync(src).isFile();
    } catch {
      continue;
    }
    if (!isFile) continue;
    const dest = join(target, file);
    const tmp = `${dest}.heal-${process.pid}-${Date.now()}`;
    try {
      copyFileSync(src, tmp);
      renameSync(tmp, dest);
      copied++;
    } catch {
      // copy or first rename failed (locked dest on Windows / read-only fs):
      // best-effort direct overwrite before giving up on this file
      try {
        copyFileSync(src, dest);
        copied++;
      } catch {
        /* skip this file — the reload retry will surface the residual failure */
      }
    }
  }
  return copied;
}

/**
 * Materialize a FULL package from the repo `_shared` source at the shared-root
 * slot (nothing usable there: never installed, or a dangling link just cleared).
 * Unlike the overwrite path, package.json MUST be copied — the exports subpath
 * map lives there and bare-specifier resolution (`@aiti-ai/ext-shared/...`)
 * depends on it. Staged into a sibling temp dir and renamed into place, so a
 * concurrent reader either sees the old (broken) state or the complete package,
 * never an intermediate one. Same top-level file set as the overwrite path
 * (code files only — subdirectories like icons/ are client-build concerns).
 */
function materializeFromRepo(repoShared: string, target: string): number {
  const staging = `${target}.materialize-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(staging, { recursive: true });
    copyFileSync(join(repoShared, "package.json"), join(staging, "package.json"));
    let copied = 1;
    for (const file of readdirSync(repoShared)) {
      if (!COPYABLE.test(file) || /\.test\.(mjs|js|cjs|ts)$/.test(file)) continue;
      const src = join(repoShared, file);
      let isFile = false;
      try {
        isFile = statSync(src).isFile();
      } catch {
        continue;
      }
      if (!isFile) continue;
      copyFileSync(src, join(staging, file));
      copied++;
    }
    renameSync(staging, target);
    return copied;
  } catch {
    try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    return 0;
  }
}

/** webRoot re-exported for tests (env-matrix assertions). */
export const _webRootForTest = webRoot;
