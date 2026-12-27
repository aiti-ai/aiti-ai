/**
 * shared-path.mjs — runner-side read-only shared-root resolution.
 *
 * Mirrors server/shared-root.ts: the server resolves the shared root and puts its
 * realpath in the runner job (`job.sharedRoot`); runners resolve project-relative
 * reads with project-first, shared-fallback semantics. Writes never land here.
 */
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export function normalizeSharedRoot(sharedRoot) {
  const raw = String(sharedRoot || "").trim();
  if (!raw) return null;
  try {
    const real = realpathSync(raw);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function realDir(dir) {
  if (!dir) return null;
  try {
    const real = realpathSync(dir);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function realFileIn(rootReal, rel) {
  const abs = resolve(rootReal, rel);
  if (!abs.startsWith(rootReal + sep)) return null;
  try {
    if (!existsSync(abs)) return null;
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const real = realpathSync(abs);
    if (!real.startsWith(rootReal + sep)) return null;
    return real;
  } catch {
    return null;
  }
}

/** Resolve a read-only relative path: project dir first, then the shared root. */
export function resolveRunnerReadPath(projectDir, sharedRoot, rel) {
  let clean = String(rel || "").trim().replace(/\\/g, "/");
  while (clean.startsWith("./")) clean = clean.slice(2);
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;
  if (clean.split("/").some((part) => !part || part === "." || part === "..")) return null;
  const projectReal = realDir(projectDir);
  if (projectReal) {
    const hit = realFileIn(projectReal, clean);
    if (hit) return { abs: hit, shared: false };
  }
  const sharedReal = normalizeSharedRoot(sharedRoot);
  if (sharedReal) {
    const hit = realFileIn(sharedReal, clean);
    if (hit) return { abs: hit, shared: true };
  }
  return null;
}

/**
 * Resolve a trusted project script (`scripts/*.mjs`): project scripts/ first, then
 * the shared root's scripts/. Keeps the same containment/symlink/size checks.
 */
export function resolveRunnerScript(projectDir, modulePath, sharedRoot) {
  if (!projectDir) throw new Error("script steps require projectDir in runner-job.json");
  const raw = String(modulePath || "").trim();
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
    throw new Error(`script.module must be relative under scripts/: ${JSON.stringify(raw)}`);
  }
  const candidates = [];
  for (const [dir, shared] of [[projectDir, false], [normalizeSharedRoot(sharedRoot), true]]) {
    if (!dir) continue;
    const scriptsDir = join(dir, "scripts");
    let root = null;
    try { if (existsSync(scriptsDir)) root = realpathSync(scriptsDir); } catch { /* missing */ }
    if (root) candidates.push({ dir, root, shared });
  }
  if (!candidates.length) throw new Error("project has no scripts/ directory");
  for (const cand of candidates) {
    const absRaw = resolve(cand.dir, raw);
    if (!existsSync(absRaw)) continue;
    if (lstatSync(absRaw).isSymbolicLink()) throw new Error(`script must not be a symlink: ${JSON.stringify(raw)}`);
    const abs = realpathSync(absRaw);
    if (!abs.startsWith(cand.root + sep)) throw new Error(`script escapes scripts/: ${JSON.stringify(raw)}`);
    if (!/\.mjs$/i.test(abs)) throw new Error(`script must be .mjs: ${JSON.stringify(raw)}`);
    if (statSync(abs).size > 1024 * 1024) throw new Error(`script too large: ${raw}`);
    return abs;
  }
  throw new Error(`script not found: ${raw}`);
}
