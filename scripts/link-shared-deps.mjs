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
 *    The same mechanism maintains node_modules/@aiti-ai/secret-mask-core ->
 *    packages/secret-mask-core: packages/secret-vault-core imports it by name and
 *    tsc has no other path to the in-repo sources (an npm-installed registry copy
 *    would shadow them). npm prunes both links on every install — npm run setup
 *    restores them.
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
 *  - Physical ownership: a run only rewrites links into node_modules trees that
 *    physically live inside THIS checkout (realpath containment). Worktrees may share
 *    a node_modules root with the main checkout via symlink; before this guard a
 *    worktree run wrote the repo-root link through that shared root and repointed the
 *    OWNER's link at the worktree _shared — the owner's host build then resolved
 *    ext-shared to an out-of-project path and Turbopack failed every import with
 *    Module not found (2026-12-12). Non-owned trees are skipped with a note; the
 *    owner converges them on its own runs.
 *  - Windows link type: a real directory symlink is preferred, with a junction as the
 *    fallback when SeCreateSymbolicLinkPrivilege is unavailable. Junctions are free to
 *    create but esbuild's Go runtime refuses to traverse IO_REPARSE_TAG_MOUNT_POINT
 *    ("The path cannot be traversed because it contains an untrusted mount point"),
 *    which broke the service-tunnels client bundle on a Windows checkout. The two link
 *    types are indistinguishable through lstat/readlink, so on Windows (with the
 *    privilege available) an equivalent link is rebuilt once per run: it is a cheap
 *    unlink+symlink and it migrates junctions left by older runs.
 *  - Tolerant: runs from postinstall on ANY machine installing this package. When
 *    extensions/_shared is absent (npm-package installs exclude it from `files`), the
 *    script explains and exits 0. Every failure path exits 0 — a postinstall helper
 *    must never break `npm install`.
 */
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

/** Ownership test for node_modules trees: `p` (already realpath-resolved) physically
 *  lives inside `root` (also realpath-resolved). A checkout must only rewrite
 *  ext-shared links into trees it physically owns — a symlinked tree owned by
 *  ANOTHER checkout (worktree shared root) would receive this checkout's _shared
 *  target and silently feed the owner foreign code. */
function physicallyInside(p, root) {
  return p === root || p.startsWith(root + sep);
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

/** Link type used for every directory link this script creates. Windows junction is
 *  the fallback only: esbuild cannot traverse one (see the header note). Probed once per
 *  run against the real shared source so the capability check mirrors the actual link. */
let winLinkType = null;
function linkType() {
  if (process.platform !== "win32") return "dir";
  if (winLinkType) return winLinkType;
  const probe = join(tmpdir(), `aiti-ext-shared-link-probe-${process.pid}-${Date.now()}`);
  try {
    symlinkSync(source, probe, "dir");
    winLinkType = "dir";
  } catch {
    winLinkType = "junction";
  } finally {
    try { unlinkSync(probe); } catch { /* never created */ }
  }
  if (winLinkType === "junction") {
    console.log("[link-shared-deps] note: no symlink privilege — using junctions (esbuild cannot traverse them)");
  }
  return winLinkType;
}

/** True when `p` is a link whose target is gone. A dangling <extensions>/node_modules
 *  link is machine-local debris (a sandbox shared root that was removed): every write
 *  through it fails with ENOENT, so the level is skipped instead of aborting the run. */
function danglingLink(p) {
  try {
    return lstatSync(p).isSymbolicLink() && !existsSync(p);
  } catch {
    return false;
  }
}

/** Ensure one link points at the shared source. Returns true when in place afterwards.
 *  The target is always absolute: the physical location of `link` may sit behind a
 *  symlinked node_modules chain (worktree shared roots, /tmp build roots) — a
 *  relative target computed from the lexical directory would dangle there. An
 *  equivalent but relative existing link is re-created as absolute too. */
function linkOne(link, expected) {
  const rel = relative(repo, link);
  const type = linkType();
  // Windows: junctions and dir symlinks look identical to lstat/readlink, so an
  // equivalent link is rebuilt to guarantee the preferred type (see header).
  const rebuildForType = process.platform === "win32" && type === "dir";
  const equivalent = sameTarget(link, expected);
  if (equivalent && !isRelativeLink(link) && !rebuildForType) {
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
  symlinkSync(expected, link, type);
  const why = equivalent
    ? (rebuildForType ? `re-linked (${type}, absolute)` : "normalized (relative -> absolute)")
    : "linked";
  console.log(`[link-shared-deps] ${why}: ${rel} -> ${expected}`);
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
  //    Ownership guard: when this checkout's node_modules is itself a symlink into
  //    ANOTHER checkout's tree (worktree shared root), writing through it repoints
  //    the OWNER's root link at this checkout's _shared (see header). Only the
  //    tree's physical owner converges the root link; everyone else skips.
  const repoReal = realpathSync(repo);
  const rootNm = join(repo, "node_modules");
  let rootNmReal = rootNm;
  try { rootNmReal = realpathSync(rootNm); } catch { /* absent — linkOne creates it */ }
  if (!physicallyInside(rootNmReal, repoReal)) {
    console.log(`[link-shared-deps] skip: node_modules resolves to ${rootNmReal} — owned by another checkout; repo-root link left for the owner (run this script there)`);
  } else {
    try {
      if (linkOne(join(rootNm, "@aiti-ai", "ext-shared"), expectedReal)) linked++;
    } catch (e) {
      console.warn(`[link-shared-deps] repo root link failed: ${e && e.message}`);
    }
    try {
      if (linkOne(join(rootNm, "@aiti-ai", "secret-mask-core"), join(repoReal, "packages", "secret-mask-core"))) linked++;
    } catch (e) {
      console.warn(`[link-shared-deps] repo root secret-mask-core link failed: ${e && e.message}`);
    }
  }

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
  if (danglingLink(extsNm)) {
    console.log(`[link-shared-deps] skip: ${relative(repo, extsNm)} is a dangling link — nothing to write through until the shared build root is restored`);
  } else if (await insideRuntimeRoot(extsNmReal)) {
    console.log(`[link-shared-deps] skip: ${relative(repo, extsNm)} resolves into ${extsNmReal} (pi runtime tree) — left to the deployment that owns it`);
  } else if (!physicallyInside(extsNmReal, repoReal)) {
    console.log(`[link-shared-deps] skip: ${relative(repo, extsNm)} resolves to ${extsNmReal} (outside this checkout) — shared build root left to its owner`);
  } else {
    try {
      if (linkOne(join(extsNm, "@aiti-ai", "ext-shared"), expectedReal)) linked++;
    } catch (e) {
      console.warn(`[link-shared-deps] ${relative(repo, extsNm)} link failed: ${e && e.message}`);
    }
  }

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
    if (!physicallyInside(nmReal, repoReal)) { foreign.push(dir); continue; }
    try {
      if (linkOne(join(nmReal, "@aiti-ai", "ext-shared"), expectedReal)) linked++;
    } catch (e) {
      console.warn(`[link-shared-deps] ${dir}: link failed: ${e && e.message}`);
    }
  }
  if (foreign.length > 0) {
    console.log(`[link-shared-deps] skip: ${foreign.length} extension node_modules resolve outside this checkout (pi runtime tree or another checkout's shared root): ${foreign.slice(0, 3).join(", ")}${foreign.length > 3 ? ", …" : ""}`);
  }

  console.log(`[link-shared-deps] done: ${linked} link(s) in place`);
  process.exit(0);
} catch (e) {
  // Non-blocking by contract: warn and succeed so npm install proceeds.
  console.warn(`[link-shared-deps] failed (non-blocking): ${e && e.message}`);
  process.exit(0);
}
