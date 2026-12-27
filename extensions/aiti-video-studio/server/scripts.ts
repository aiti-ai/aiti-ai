/**
 * scripts — project-local Playwright modules and the project-level trust gate.
 *
 * A scene step `{action:"script", module:"scripts/foo.mjs", entry:"login"}` runs a
 * trusted module. Trust is per project and bound to a content hash of the scripts
 * tree: editing/adding/removing a script invalidates trust until the user approves
 * the new tree again. This is NOT a sandbox — scripts run with the extension's user
 * privileges.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isSharedOnlyPath, resolveProjectRead, resolveSharedRoot } from "./shared-root.ts";
import type { DemoScene } from "./scene.ts";

export const SCRIPT_MAX_BYTES = 1024 * 1024; // 1 MB per script
const SCRIPT_EXT = new Set([".mjs"]); // P0: .mjs; .js with a package type arrives in P1
const META_FILE = "project.json";
const META_VERSION = 1;

export interface ScriptFile {
  /** Relative to project root, e.g. scripts/login.mjs. */
  path: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  /** Resolved from the read-only shared root (no project-local override). */
  readOnly?: boolean;
}

export interface ScriptTrust {
  enabled: boolean;
  /** Hash recorded at the last approval. */
  hash: string | null;
  trustedAt: number | null;
  /** Hash of the current scripts tree. */
  currentHash: string;
  /** enabled && recorded hash === current hash && scripts exist? */
  trusted: boolean;
  /** Enabled but scripts changed since approval. */
  changed: boolean;
}

export interface ProjectMeta { version: number; trustScripts?: boolean; scriptsHash?: string | null; trustedAt?: number | null }

export function scriptsDir(projectDir: string): string {
  return join(projectDir, "scripts");
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function walkFiles(root: string, base = ""): Array<{ rel: string; abs: string }> {
  if (!existsSync(root)) return [];
  const out: Array<{ rel: string; abs: string }> = [];
  for (const name of readdirSync(root).sort()) {
    const abs = join(root, name);
    const rel = base ? `${base}/${name}` : name;
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue; // symlinks are not part of trust / execution surface
    if (st.isDirectory()) out.push(...walkFiles(abs, rel));
    else if (st.isFile()) out.push({ rel, abs });
  }
  return out;
}

/** Shared-root scripts not overridden by the project (sorted project-relative rels). */
function sharedScriptFiles(projectDir: string): Array<{ rel: string; abs: string }> {
  const sharedRoot = resolveSharedRoot(projectDir);
  if (!sharedRoot) return [];
  const root = join(sharedRoot, "scripts");
  if (!existsSync(root)) return [];
  return walkFiles(root);
}

/** Hash every regular file under scripts/ (relative path + content), including shared scripts. */
export function scriptsTreeHash(projectDir: string): string {
  const root = scriptsDir(projectDir);
  const files = walkFiles(root);
  const overridden = new Set(files.map((f) => f.rel));
  const sharedFiles = sharedScriptFiles(projectDir).filter((f) => !overridden.has(f.rel));
  const h = createHash("sha256");
  for (const f of files) {
    h.update(`${f.rel}\0`);
    h.update(readFileSync(f.abs));
    h.update("\0");
  }
  for (const f of sharedFiles) {
    h.update(`shared:${f.rel}\0`);
    h.update(readFileSync(f.abs));
    h.update("\0");
  }
  return h.digest("hex");
}

export function listProjectScripts(projectDir: string): ScriptFile[] {
  const root = scriptsDir(projectDir);
  const rows: ScriptFile[] = walkFiles(root)
    .filter((f) => SCRIPT_EXT.has(f.rel.slice(f.rel.lastIndexOf("."))))
    .map((f) => {
      const st = statSync(f.abs);
      return { path: `scripts/${f.rel}`.replace(/\\/g, "/"), size: st.size, mtimeMs: st.mtimeMs, sha256: sha256(readFileSync(f.abs)) };
    });
  const seen = new Set(rows.map((row) => row.path));
  for (const f of sharedScriptFiles(projectDir)) {
    if (!SCRIPT_EXT.has(f.rel.slice(f.rel.lastIndexOf(".")))) continue;
    const path = `scripts/${f.rel}`.replace(/\\/g, "/");
    if (seen.has(path)) continue;
    const st = statSync(f.abs);
    rows.push({ path, size: st.size, mtimeMs: st.mtimeMs, sha256: sha256(readFileSync(f.abs)), readOnly: true });
  }
  rows.sort((a, b) => a.path.localeCompare(b.path, "en"));
  return rows;
}

function validateScriptFile(abs: string, raw: string): string {
  const ext = abs.slice(abs.lastIndexOf("."));
  if (!SCRIPT_EXT.has(ext)) throw new Error(`script must be .mjs: ${JSON.stringify(raw)}`);
  const st = statSync(abs);
  if (!st.isFile()) throw new Error(`script is not a file: ${JSON.stringify(raw)}`);
  if (st.size > SCRIPT_MAX_BYTES) throw new Error(`script too large (${st.size} > ${SCRIPT_MAX_BYTES} bytes): ${raw}`);
  return abs;
}

/** Resolve a module path with realpath containment; used by trust checks and runner. Falls back to shared scripts/. */
export function resolveProjectScript(projectDir: string, modulePath: unknown): string {
  const raw = String(modulePath ?? "").trim();
  if (!raw) throw new Error("script.module is required");
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
    throw new Error(`script.module must be a relative path under scripts/: ${JSON.stringify(raw)}`);
  }
  const rootRaw = scriptsDir(projectDir);
  if (existsSync(rootRaw)) {
    const root = realpathSync(rootRaw);
    const absRaw = resolve(projectDir, raw);
    if (existsSync(absRaw)) {
      if (lstatSync(absRaw).isSymbolicLink()) throw new Error(`script must not be a symlink: ${JSON.stringify(raw)}`);
      const abs = realpathSync(absRaw);
      if (!abs.startsWith(root + sep)) throw new Error(`script escapes scripts/: ${JSON.stringify(raw)}`);
      return validateScriptFile(abs, raw);
    }
  }
  const shared = resolveProjectRead(projectDir, raw, { subdir: "scripts" });
  if (shared) return validateScriptFile(shared.abs, raw);
  if (!existsSync(rootRaw) && sharedScriptFiles(projectDir).length === 0) throw new Error("project has no scripts/ directory");
  throw new Error(`script not found: ${raw}`);
}

/** Read a project script for the built-in editor (shared scripts are read-only). */
export function readProjectScript(projectDir: string, modulePath: unknown): { path: string; content: string; size: number; readOnly?: boolean } {
  const abs = resolveProjectScript(projectDir, modulePath);
  const raw = readFileSync(abs, "utf8");
  return {
    path: String(modulePath).replace(/\\/g, "/"),
    content: raw,
    size: Buffer.byteLength(raw),
    ...(isSharedOnlyPath(projectDir, modulePath) ? { readOnly: true } : {}),
  };
}

/** Save a project script; any write invalidates the project's script trust. */
export function writeProjectScript(projectDir: string, modulePath: unknown, content: string): { path: string; bytes: number } {
  const raw = String(modulePath ?? "").trim();
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) throw new Error("script.path must be relative under scripts/");
  if (isSharedOnlyPath(projectDir, raw) && !existsSync(resolve(projectDir, raw))) {
    throw new Error(`script is in the read-only shared root and cannot be modified: ${raw} (copy it into the project to edit)`);
  }
  const rootRaw = scriptsDir(projectDir);
  mkdirSync(rootRaw, { recursive: true });
  const root = realpathSync(rootRaw);
  const abs = resolve(projectDir, raw);
  if (!abs.startsWith(root + sep)) throw new Error("script.path escapes scripts/");
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) throw new Error("script must not be a symlink");
  const parent = dirname(abs);
  if (existsSync(parent)) {
    const realParent = realpathSync(parent);
    if (realParent !== root && !realParent.startsWith(root + sep)) throw new Error("script.path escapes scripts/");
  }
  if (!/\.mjs$/i.test(abs)) throw new Error("script must be .mjs");
  if (/\/(node_modules|__MACOSX)(\/|$)/.test(raw)) throw new Error("script.path is not allowed");
  mkdirSync(parent, { recursive: true });
  const buf = Buffer.from(String(content), "utf8");
  if (buf.length > SCRIPT_MAX_BYTES) throw new Error(`script too large (${buf.length} > ${SCRIPT_MAX_BYTES} bytes)`);
  writeFileSync(abs, buf);
  setScriptTrust(projectDir, false);
  return { path: raw.replace(/\\/g, "/"), bytes: buf.length };
}

function readMeta(projectDir: string): ProjectMeta {
  const p = join(projectDir, META_FILE);
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as ProjectMeta;
    return { version: Number(raw.version) || META_VERSION, ...raw };
  } catch {
    return { version: META_VERSION };
  }
}

function writeMeta(projectDir: string, patch: Partial<ProjectMeta>): ProjectMeta {
  const next: ProjectMeta = { ...readMeta(projectDir), ...patch, version: META_VERSION };
  writeFileSync(join(projectDir, META_FILE), JSON.stringify(next, null, 2), "utf8");
  return next;
}

export function getScriptTrust(projectDir: string): ScriptTrust {
  const meta = readMeta(projectDir);
  const currentHash = scriptsTreeHash(projectDir);
  const enabled = meta.trustScripts === true;
  const hash = meta.scriptsHash || null;
  return {
    enabled,
    hash,
    trustedAt: meta.trustedAt ?? null,
    currentHash,
    trusted: enabled && !!hash && hash === currentHash,
    changed: enabled && !!hash && hash !== currentHash,
  };
}

export function setScriptTrust(projectDir: string, enabled: boolean): ScriptTrust {
  const hash = scriptsTreeHash(projectDir);
  writeMeta(projectDir, {
    trustScripts: enabled,
    scriptsHash: enabled ? hash : null,
    trustedAt: enabled ? Date.now() : null,
  });
  return getScriptTrust(projectDir);
}

export function sceneScriptSteps(scene: DemoScene): Array<{ module?: unknown; entry?: unknown }> {
  const out: Array<{ module?: unknown; entry?: unknown }> = [];
  for (const s of scene.steps || []) {
    if (s.action === "script" || s.action === "dynamic") out.push(s as { module?: unknown; entry?: unknown });
    // guard/expect script checks run project code too: same trust surface.
    for (const gate of [s.guard, s.expect]) {
      if (!Array.isArray(gate)) continue;
      for (const item of gate) {
        if (item && typeof item === "object" && (item as { kind?: unknown }).kind === "script") out.push(item as { module?: unknown; entry?: unknown });
      }
    }
  }
  return out;
}

/** Fail fast before TTS/display work when the project references untrusted scripts.
 * setup.launch (spawns processes) and setup.postComplete (runs a script) live on the same
 * trust surface as script/dynamic steps: the project must have scripts trust enabled. */
export function assertScriptsRunnable(projectDir: string, scene: DemoScene): void {
  const setup = (scene as { setup?: { launch?: unknown[]; postComplete?: unknown } }).setup;
  const needsTrust = !!setup?.launch?.length || !!setup?.postComplete;
  const steps = sceneScriptSteps(scene);
  if (!steps.length && !needsTrust) return;
  const trust = getScriptTrust(projectDir);
  if (!trust.trusted) {
    const why = trust.changed
      ? "scripts changed since the last approval"
      : trust.enabled ? "scripts trust is stale" : "project scripts are not trusted";
    throw new Error(`cannot run script/dynamic steps, script checks or setup.launch/postComplete: ${why} — open the Scene tab, review scripts, and enable "allow project scripts"`);
  }
  for (const [i, step] of steps.entries()) {
    try { resolveProjectScript(projectDir, step.module); }
    catch (e) { throw new Error(`script/dynamic step ${i}: ${(e as Error).message}`); }
  }
}
