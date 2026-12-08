#!/usr/bin/env node
/**
 * link-shared-deps.mjs — materialize the in-repo @aiti-ai/ext-shared link so local
 * builds resolve it, and so `npm install` restores it after wiping node_modules.
 *
 * Why: extensions/_shared IS the @aiti-ai/ext-shared package source (packaged in
 * place). Host builds (next build / tsc) and extension client builds (vite) resolve
 * the bare specifier through node_modules, but node_modules is git-ignored, so the
 * link cannot ship with the repo — without it a fresh clone cannot build locally.
 * CI is unaffected: the release workflows materialize a build root from freshly
 * published tarballs instead (publish.yml probe).
 *
 * Semantics:
 *  - Repo-root link: node_modules/@aiti-ai/ext-shared -> extensions/_shared.
 *    Covers host builds (next/tsc) and any consumer without a closer node_modules.
 *  - Per-extension links: for every extensions/<ext> whose package.json declares the
 *    dependency, extensions/<ext>/node_modules/@aiti-ai/ext-shared -> extensions/_shared.
 *    This level is REQUIRED in practice: extensions/node_modules (the shared BUILD
 *    root, managed by npm) may hold a stale registry copy that would otherwise shadow
 *    the source through ancestor resolution (observed 0.1.29 without the new exports).
 *    Existing correct links are no-ops; wrong-target links or stale registry copies
 *    are replaced (same shadowing rationale as extman's pruneShadowedSharedPackage).
 *  - All targets are ABSOLUTE. Links are machine-local artifacts (node_modules is
 *    git-ignored), but their PHYSICAL location may sit behind a symlinked
 *    node_modules chain (worktree shared roots, /tmp build roots) — a relative
 *    target computed from the lexical directory dangles there (2026-12-06:
 *    `ext-shared -> ../../_shared` written through a worktree's extensions/node_modules
 *    symlink landed in ~/.pi/web-dev/node_modules and resolved to nothing). An
 *    equivalent but relative existing link is re-created as absolute too, so one
 *    run converges the whole machine.
 *  - Tolerant: runs from postinstall on ANY machine installing this package. When
 *    extensions/_shared is absent (npm-package installs exclude it from `files`), the
 *    script explains and exits 0. Every failure path exits 0 — a postinstall helper
 *    must never break `npm install`.
 */
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const repo = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const source = join(repo, "extensions", "_shared");
const EXT = "@aiti-ai/ext-shared";

function skip(reason) {
  console.log(`[link-shared-deps] skip: ${reason}`);
  process.exit(0);
}

function sameTarget(current, expected) {
  try {
    if (!lstatSync(current).isSymbolicLink()) return false;
    // Compare absolute resolutions: the link may be relative or absolute (junction).
    return resolve(dirname(current), readlinkSync(current)) === expected;
  } catch {
    return false;
  }
}

/** True when `link` is a symlink whose stored target is relative. Absolute targets
 *  survive any future symlinked-node_modules rearrangement; relative ones only work
 *  while the lexical and the physical location coincide — they get normalized.
 *  (Windows junctions have no relative form.) */
function isRelativeLink(link) {
  if (process.platform === "win32") return false;
  try {
    return lstatSync(link).isSymbolicLink() && !isAbsolute(readlinkSync(link));
  } catch {
    return false;
  }
}

/** True when `p` lives inside the pi runtime tree (~/.pi/…), which is owned by the
 *  deployments actually running from it (extman reconcile + shared-layer heal). A
 *  checkout whose <extensions>/node_modules is symlinked there (a worktree reusing
 *  the dev shared root) must NOT rewrite that tree: the repaired link would either
 *  dangle (a relative target computed across the symlink) or point at THIS
 *  checkout's _shared, silently feeding another instance foreign code. */
async function insideRuntimeRoot(p) {
  const r = resolve(p);
  const root = await sharedPiRoot();
  if (!root) return false;
  return r === root || r.startsWith(root + sep);
}

/** piRoot() from the shared resolver, resolved lazily. A published pi-web tarball
 *  EXCLUDES extensions/_shared (package.json `files`), so a static import made every
 *  npm-package install die with ERR_MODULE_NOT_FOUND before the "nothing to link" guard
 *  could run. The module is async-loaded (a .ts file under node's type-stripping loader,
 *  which require() cannot do) and the caller awaits it. */
async function sharedPiRoot() {
  const file = join(source, "paths.ts");
  if (!existsSync(file)) return null;
  try {
    const mod = await import(pathToFileURL(file).href);
    return typeof mod.piRoot === "function" ? mod.piRoot() : null;
  } catch {
    return null;
  }
}

/** Ensure one link points at the shared source. Returns true when in place afterwards.
 *  The target is always absolute: the physical location of `link` may sit behind a
 *  symlinked node_modules chain (worktree shared roots, /tmp build roots) — a
 *  relative target computed from the lexical directory would dangle there. An
 *  equivalent but relative existing link is re-created as absolute too. */
function linkOne(link, expected) {
  const rel = relative(repo, link);
  const equivalent = sameTarget(link, expected);
  if (equivalent && !isRelativeLink(link)) {
    console.log(`[link-shared-deps] ok: ${rel} already points at extensions/_shared`);
    return true;
  }
  // lstat (not existsSync): a DANGLING symlink must also be replaced, and existsSync
  // is false for those while the directory entry still blocks symlinkSync (EEXIST).
  let st = null;
  try { st = lstatSync(link); } catch { /* absent */ }
  if (st) {
    let copyName = "";
    if (st.isDirectory()) {
      try {
        copyName = JSON.parse(readFileSync(join(link, "package.json"), "utf8")).name || "";
      } catch { /* unreadable */ }
    } else if (st.isSymbolicLink()) {
      copyName = EXT; // dangling or live link — safe to replace (created by us/npm for this name)
    }
    if (copyName !== EXT) {
      console.warn(`[link-shared-deps] ${rel} exists and is not the shared package — leaving it untouched`);
      return false;
    }
    // unlink for symlinks: rmSync(recursive) silently does NOT remove a DANGLING
    // symlink (observed on tmpfs), and the dangling entry is exactly the case we
    // must clear before re-creating the link.
    if (st.isSymbolicLink()) unlinkSync(link);
    else rmSync(link, { recursive: true, force: true });
  }
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(expected, link, process.platform === "win32" ? "junction" : "dir");
  console.log(`[link-shared-deps] ${equivalent ? "normalized (relative -> absolute)" : "linked"}: ${rel} -> ${expected}`);
  return true;
}

try {
  // Guard: only act inside the source repo (npm-package installs exclude extensions/_shared).
  const pkgPath = join(source, "package.json");
  if (!existsSync(pkgPath)) skip("extensions/_shared not found (packaged installs exclude it) — nothing to link");
  let name = "";
  try {
    name = JSON.parse(readFileSync(pkgPath, "utf8")).name || "";
  } catch { /* treated below */ }
  if (name !== EXT) skip(`extensions/_shared is not ${EXT} (name=${name || "unreadable"})`);

  const expectedReal = realpathSync(source);
  let linked = 0;

  // 1) Repo root: node_modules/@aiti-ai/ext-shared -> extensions/_shared
  if (linkOne(join(repo, "node_modules", "@aiti-ai", "ext-shared"), expectedReal)) linked++;

  // 1.5) Shared BUILD root: extensions/node_modules (npm-installed dev deps) may hold a
  //      stale registry copy that shadows the source for any importer WITHOUT its own
  //      per-extension link (e.g. aiti-folder client sources are compiled into host
  //      bundles and have no node_modules of their own). npm update cannot repair this
  //      level while the registry copy lags the source (unbumped publishes), so mirror
  //      the repo-root fix here with an absolute link — same pattern as inside symlinked
  //      build roots below. Skipped when the dir resolves into the pi runtime tree:
  //      that shared layer belongs to the deployment running there (see above).
  const extsDir = join(repo, "extensions");
  const extsNm = join(extsDir, "node_modules");
  let extsNmReal = extsNm;
  try { extsNmReal = realpathSync(extsNm); } catch { /* missing — treated as local */ }
  if (await insideRuntimeRoot(extsNmReal)) {
    console.log(`[link-shared-deps] skip: ${relative(repo, extsNm)} resolves into ${extsNmReal} (pi runtime tree) — left to the deployment that owns it`);
  } else if (linkOne(join(extsNm, "@aiti-ai", "ext-shared"), expectedReal)) linked++;

  // 2) Per-extension: every extension declaring the dependency needs its resolution to
  //    stop before any stale registry copy. When <ext>/node_modules is itself a symlink
  //    to a shared BUILD root (local mirror of the CI pattern), the link must live
  //    inside that root and be absolute (see linkOne); a plain directory takes a
  //    relative per-extension link.
  const foreign = [];
  for (const dir of readdirSync(extsDir)) {
    if (dir === "_shared" || dir.startsWith(".")) continue;
    const pj = join(extsDir, dir, "package.json");
    if (!existsSync(pj)) continue;
    let deps = null;
    try {
      deps = JSON.parse(readFileSync(pj, "utf8")).dependencies || {};
    } catch { continue; }
    if (deps[EXT] === undefined) continue;
    const nmDir = join(extsDir, dir, "node_modules");
    let nmReal = "";
    try {
      nmReal = realpathSync(nmDir);
    } catch { continue; } // no node_modules yet — the root-level link covers resolution
    if (await insideRuntimeRoot(nmReal)) { foreign.push(dir); continue; }
    if (linkOne(join(nmReal, "@aiti-ai", "ext-shared"), expectedReal)) linked++;
  }
  if (foreign.length > 0) {
    console.log(`[link-shared-deps] skip: ${foreign.length} extension node_modules resolve into the pi runtime tree (${foreign.slice(0, 3).join(", ")}${foreign.length > 3 ? ", …" : ""})`);
  }

  console.log(`[link-shared-deps] done: ${linked} link(s) in place`);
  process.exit(0);
} catch (e) {
  // Non-blocking by contract: warn and succeed so npm install proceeds.
  console.warn(`[link-shared-deps] failed (non-blocking): ${e && e.message}`);
  process.exit(0);
}
