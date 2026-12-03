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
 *  - Repo-root link: node_modules/@aiti-ai/ext-shared -> extensions/_shared (relative).
 *    Covers host builds (next/tsc) and any consumer without a closer node_modules.
 *  - Per-extension links: for every extensions/<ext> whose package.json declares the
 *    dependency, extensions/<ext>/node_modules/@aiti-ai/ext-shared -> ../../../_shared.
 *    This level is REQUIRED in practice: extensions/node_modules (the shared BUILD
 *    root, managed by npm) may hold a stale registry copy that would otherwise shadow
 *    the source through ancestor resolution (observed 0.1.29 without the new exports).
 *    Existing correct links are no-ops; wrong-target links or stale registry copies
 *    are replaced (same shadowing rationale as extman's pruneShadowedSharedPackage).
 *  - Tolerant: runs from postinstall on ANY machine installing this package. When
 *    extensions/_shared is absent (npm-package installs exclude it from `files`), the
 *    script explains and exits 0. Every failure path exits 0 — a postinstall helper
 *    must never break `npm install`.
 */
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

/** Ensure one link points at the shared source. Returns true when in place afterwards.
 *  useAbsolute: required when the parent node_modules chain contains symlinks (e.g. a
 *  per-extension node_modules -> /tmp build root): the runtime resolves the whole chain
 *  through realpath, so a relative target computed from the lexical directory would
 *  dangle; an absolute target survives. */
function linkOne(link, expected, useAbsolute = false) {
  const rel = relative(repo, link);
  if (sameTarget(link, expected)) {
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
  const target = useAbsolute ? expected : relative(dirname(link), expected);
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  console.log(`[link-shared-deps] linked ${rel} -> ${target}${useAbsolute ? " (absolute: symlinked node_modules chain)" : ""}`);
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

  const expected = resolve(source);
  const expectedReal = realpathSync(source);
  let linked = 0;

  // 1) Repo root: node_modules/@aiti-ai/ext-shared -> extensions/_shared
  if (linkOne(join(repo, "node_modules", "@aiti-ai", "ext-shared"), expected)) linked++;

  // 1.5) Shared BUILD root: extensions/node_modules (npm-installed dev deps) may hold a
  //      stale registry copy that shadows the source for any importer WITHOUT its own
  //      per-extension link (e.g. aiti-folder client sources are compiled into host
  //      bundles and have no node_modules of their own). npm update cannot repair this
  //      level while the registry copy lags the source (unbumped publishes), so mirror
  //      the repo-root fix here with an absolute link — same pattern as inside symlinked
  //      build roots below.
  const extsDir = join(repo, "extensions");
  if (linkOne(join(extsDir, "node_modules", "@aiti-ai", "ext-shared"), expectedReal, true)) linked++;

  // 2) Per-extension: every extension declaring the dependency needs its resolution to
  //    stop before any stale registry copy. When <ext>/node_modules is itself a symlink
  //    to a shared BUILD root (local mirror of the CI pattern), the link must live
  //    inside that root and be absolute (see linkOne); a plain directory takes a
  //    relative per-extension link.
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
    const throughSymlink = nmReal !== resolve(nmDir);
    if (linkOne(join(nmReal, "@aiti-ai", "ext-shared"), expectedReal, throughSymlink)) linked++;
  }

  console.log(`[link-shared-deps] done: ${linked} link(s) in place`);
  process.exit(0);
} catch (e) {
  // Non-blocking by contract: warn and succeed so npm install proceeds.
  console.warn(`[link-shared-deps] failed (non-blocking): ${e && e.message}`);
  process.exit(0);
}
