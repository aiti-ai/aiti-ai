/**
 * aiti-git-ops · commit work-item hook management (plan §5.2, rev 9).
 *
 * Installs a chainable `prepare-commit-msg` into real repositories so agent
 * bash / terminal / IDE commits all get the session's work-item refs. Hard rules:
 *
 *   - NEVER overwrite foreign hooks: an existing hook is renamed to
 *     `prepare-commit-msg-post-aiti` and chained via `.git/aiti/chain.json`
 *     (sha256 recorded; uninstall restores it only when the hash still matches).
 *   - runner + chain.json live in the COMMON git dir → one install covers every
 *     linked worktree (R31); hooks go through `--git-path hooks`.
 *   - the runner is GENERATED (tools/build-runner.mjs) from _shared/commit-policy.ts;
 *     this module only installs it and embeds the store path + node fallback.
 *   - non-default `core.hooksPath` (husky etc.) is refused unless explicitly forced.
 *   - every failure is reported, nothing is ever silently skipped.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, basename, isAbsolute, resolve, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { commonDirOf, hooksPathOf, isRepo, repoRootOf, ruleKeyOf } from "./repo-scope.ts";
import { extDir } from "@aiti-ai/ext-shared/paths";

export const HOOK_MARKER = "aiti-commit-workitem-hook";
export const RUNNER_VERSION = "v2";
export const CHAINED_NAME = "prepare-commit-msg-post-aiti";
const HOOK_SCRIPT = "prepare-commit-msg";
const RUNNER_REL_DIR = "aiti";
const RUNNER_FILE = "commit-msg.mjs";
const CHAIN_FILE = "chain.json";
const TEMPLATE_FILE = "hook/prepare-commit-msg.sh";
const RUNNER_SOURCE = "hook/commit-msg.mjs";

export interface HookStatus {
  repo: boolean;
  repoRoot?: string;
  ruleKey?: string;
  installed: boolean;
  /** True when the script exists and starts with our marker. */
  ours?: boolean;
  hooksPath?: string;
  defaultHooksPath?: boolean;
  chained?: string | null;
  chainOrder?: "pre" | "post";
  chainedSha256?: string;
  chainNeedsManualRestore?: boolean;
  runnerVersion?: string;
  outdated?: boolean;
  writable?: boolean;
  commitlintDetected?: boolean;
  store?: string;
  registeredAt?: number;
  error?: string;
}

export interface HookOpResult {
  ok: boolean;
  code?: string;
  reason?: string;
  chained?: string | null;
  order?: "pre" | "post";
  commitlintDetected?: boolean;
  needsManualRestore?: boolean;
  modified?: boolean;
  hashes?: Record<string, string>;
  status?: HookStatus;
}

/* ───────────────────────── codehub store root (C1: resolved, never hardcoded) ───────────────────────── */

/** The commit-policy store lives in aiti-codehub's extension dirs (§5.1). */
export function codehubStore(): { config: string; state: string } {
  const dirs = extDir("aiti-codehub");
  return { config: dirs.config, state: dirs.state };
}

function sha256File(file: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

function isWritableDir(dir: string): boolean {
  try {
    const probe = join(dir, `.aiti-hook-probe-${process.pid}`);
    writeFileSync(probe, "");
    rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** `C:\a\b` → `/c/a/b` for Git-for-Windows sh; POSIX paths pass through. */
export function toShPath(p: string): string {
  if (process.platform !== "win32") return p;
  const m = p.match(/^([A-Za-z]):[/\\](.*)$/);
  if (!m) return p;
  return `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
}

function jsStringLiteral(p: string): string {
  return JSON.stringify(p);
}

function readTemplate(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(join(here, TEMPLATE_FILE), "utf8");
}

function readRunnerSource(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(join(here, RUNNER_SOURCE), "utf8");
}

/** The committed runner carries neutral placeholders — embed the real roots at install time.
 *  configDir holds the rules; stateDir (its sibling in the host layout) holds sessions/projects/pending. */
function renderRunner(store: string, storeState: string): string {
  return readRunnerSource()
    .replace(/"@@AITI_COMMIT_STORE@@"/g, jsStringLiteral(store))
    .replace(/"@@AITI_COMMIT_STORE_STATE@@"/g, jsStringLiteral(storeState))
    .replace(/@@AITI_COMMIT_STORE@@/g, store)
    .replace(/@@AITI_COMMIT_STORE_STATE@@/g, storeState);
}

function renderHookScript(opts: { store: string; order: "pre" | "post"; chained: string }): string {
  const nodeFallback = toShPath(process.execPath);
  return readTemplate()
    .replace(/@@STORE@@/g, jsStringLiteral(opts.store))
    .replace(/@@ORDER@@/g, opts.order)
    .replace(/@@CHAINED@@/g, opts.chained || "")
    .replace(/@@NODE_FALLBACK@@/g, nodeFallback);
}

/* ───────────────────────── commitlint detection (R29) ───────────────────────── */

export function detectCommitlint(cwd: string, hooksDir: string | null): boolean {
  const names = [
    ".commitlintrc", ".commitlintrc.json", ".commitlintrc.yaml", ".commitlintrc.yml",
    ".commitlintrc.js", ".commitlintrc.cjs", ".commitlintrc.mjs", ".commitlintrc.ts",
    "commitlint.config.js", "commitlint.config.cjs", "commitlint.config.mjs", "commitlint.config.ts",
  ];
  for (const n of names) {
    if (existsSync(join(cwd, n))) return true;
  }
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    if (pkg.commitlint && typeof pkg.commitlint === "object") return true;
    const dev = pkg.devDependencies || {};
    const deps = pkg.dependencies || {};
    if (dev.commitlint || deps.commitlint) return true;
  } catch { /* no package.json */ }
  if (hooksDir) {
    const cm = join(hooksDir, "commit-msg");
    if (existsSync(cm)) {
      try {
        if (readFileSync(cm, "utf8").includes("commitlint")) return true;
      } catch { /* unreadable */ }
    }
  }
  return false;
}

/* ───────────────────────── hooks registry (state layer) ───────────────────────── */

interface HooksRegistry {
  version: 1;
  repos: Record<string, {
    repoRoot: string;
    hooksPath: string;
    order: "pre" | "post";
    chained: string | null;
    chainedSha256: string | null;
    scriptSha256: string | null;
    runnerVersion: string;
    installedAt: number;
  }>;
}

function registryFile(): string {
  return join(codehubStore().state, "commit-policy", "hooks.json");
}

function readRegistry(): HooksRegistry {
  try {
    const raw = JSON.parse(readFileSync(registryFile(), "utf8"));
    if (raw && raw.version === 1 && raw.repos && typeof raw.repos === "object") return raw as HooksRegistry;
  } catch { /* absent / corrupt → fresh */ }
  return { version: 1, repos: {} };
}

function writeRegistry(reg: HooksRegistry): void {
  const file = registryFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(reg, null, 2));
  try {
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
  }
}

function updateRegistry(repoKey: string, entry: HooksRegistry["repos"][string] | null): void {
  const reg = readRegistry();
  if (entry) reg.repos[repoKey] = entry;
  else delete reg.repos[repoKey];
  writeRegistry(reg);
}

/* ───────────────────────── chain.json helpers ───────────────────────── */

interface ChainRecord {
  version: 1;
  chained: string | null;
  sha256: string | null;
  order: "pre" | "post";
  installedAt: number;
}

function readChain(commonDir: string): ChainRecord | null {
  try {
    const raw = JSON.parse(readFileSync(join(commonDir, RUNNER_REL_DIR, CHAIN_FILE), "utf8"));
    if (raw && raw.version === 1) return raw as ChainRecord;
  } catch { /* absent */ }
  return null;
}

function writeChain(commonDir: string, rec: ChainRecord): void {
  const dir = join(commonDir, RUNNER_REL_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CHAIN_FILE), JSON.stringify(rec, null, 2) + "\n");
}

function removeRunnerDir(commonDir: string): void {
  const dir = join(commonDir, RUNNER_REL_DIR);
  try {
    const entries = readdirSync(dir);
    if (entries.length === 0) rmSync(dir, { recursive: true, force: true });
  } catch { /* already gone */ }
}

/* ───────────────────────── status ───────────────────────── */

export async function hookStatus(cwd: string): Promise<HookStatus> {
  const store = codehubStore();
  if (!(await isRepo(cwd))) return { repo: false, installed: false, store: store.config };
  const repoRoot = (await repoRootOf(cwd)) || undefined;
  const ruleKey = (await ruleKeyOf(cwd)) || undefined;
  const hooksDir = await hooksPathOf(cwd);
  const commonDir = await commonDirOf(cwd);
  if (!hooksDir || !commonDir) {
    return { repo: true, repoRoot, ruleKey, installed: false, store: store.config, error: "git rev-parse failed" };
  }
  const script = join(hooksDir, HOOK_SCRIPT);
  const post = join(hooksDir, CHAINED_NAME);
  const runner = join(commonDir, RUNNER_REL_DIR, RUNNER_FILE);
  const chain = readChain(commonDir);
  let ours = false;
  let runnerVersion: string | undefined;
  let outdated = false;
  if (existsSync(script)) {
    try {
      ours = readFileSync(script, "utf8").split("\n").slice(0, 2).some((l) => l.includes(HOOK_MARKER));
    } catch { ours = false; }
  }
  const installed = ours;
  if (installed) {
    try {
      const head = readFileSync(script, "utf8");
      outdated = !head.includes(RUNNER_VERSION) || (existsSync(runner) && !readFileSync(runner, "utf8").includes("POLICY_VERSION"));
    } catch { outdated = true; }
  }
  if (existsSync(runner)) {
    try {
      runnerVersion = readFileSync(runner, "utf8").match(/POLICY_VERSION = "([^"]+)"/)?.[1];
    } catch { /* unreadable */ }
  }
  let scriptOrder: "pre" | "post" | undefined;
  if (existsSync(script)) {
    try {
      const m = readFileSync(script, "utf8").match(/order=(pre|post)/);
      scriptOrder = m?.[1] as "pre" | "post" | undefined;
    } catch { /* unreadable */ }
  }
  const chainNeedsManualRestore = Boolean(chain?.chained && existsSync(post) && sha256File(post) !== chain.sha256);
  const reg = readRegistry().repos[ruleKey || ""];
  return {
    repo: true,
    repoRoot,
    ruleKey,
    installed,
    ours,
    hooksPath: hooksDir,
    defaultHooksPath: resolve(hooksDir) === resolve(join(commonDir, "hooks")),
    chained: chain?.chained ?? null,
    chainOrder: chain?.order ?? scriptOrder,
    chainedSha256: chain?.sha256 ?? undefined,
    chainNeedsManualRestore,
    runnerVersion,
    outdated,
    writable: isWritableDir(hooksDir),
    commitlintDetected: detectCommitlint(cwd, hooksDir),
    store: store.config,
    registeredAt: reg?.installedAt,
  };
}

/* ───────────────────────── install ───────────────────────── */

export async function hookInstall(cwd: string, opts: { order?: "pre" | "post"; forceHooksPath?: boolean; store?: string } = {}): Promise<HookOpResult> {
  const order: "pre" | "post" = opts.order === "post" ? "post" : "pre";
  const store = opts.store || codehubStore().config;
  if (!(await isRepo(cwd))) return { ok: false, code: "notRepo", reason: "not a git repository" };
  const repoRoot = (await repoRootOf(cwd)) || cwd;
  const ruleKey = (await ruleKeyOf(cwd)) || repoRoot;
  const hooksDir = await hooksPathOf(cwd);
  const commonDir = await commonDirOf(cwd);
  if (!hooksDir || !commonDir) return { ok: false, code: "gitFailed", reason: "git rev-parse failed" };

  const expectedHooks = join(commonDir, "hooks");
  if (resolve(hooksDir) !== resolve(expectedHooks) && !opts.forceHooksPath) {
    return {
      ok: false,
      code: "hooksPath",
      reason: `core.hooksPath is not the default (${hooksDir}) — the repo may be managed by husky/lefthook; pass forceHooksPath to install there`,
      status: await hookStatus(cwd),
    };
  }
  if (!isWritableDir(hooksDir)) return { ok: false, code: "readOnly", reason: `hooks dir not writable: ${hooksDir}` };

  const script = join(hooksDir, HOOK_SCRIPT);
  const post = join(hooksDir, CHAINED_NAME);
  let chained: string | null = null;

  if (existsSync(script)) {
    const head = readFileSync(script, "utf8");
    const firstLine = head.split("\n", 1)[0] || "";
    const secondLine = head.split("\n")[1] || "";
    if (firstLine.includes(HOOK_MARKER) || secondLine.includes(HOOK_MARKER)) {
      // Our own hook: idempotent reinstall (refresh store/order/runner), keep the chain.
      const chain = readChain(commonDir);
      chained = chain?.chained ?? (existsSync(post) ? CHAINED_NAME : null);
    } else if (existsSync(post)) {
      const chain = readChain(commonDir);
      const postSha = sha256File(post);
      if (!chain || !chain.chained || chain.sha256 !== postSha) {
        return {
          ok: false,
          code: "chainConflict",
          reason: `a foreign ${HOOK_SCRIPT} and ${CHAINED_NAME} already exist without a matching chain record — resolve manually`,
          hashes: {
            [CHAINED_NAME]: postSha || "?",
            chainRecord: chain?.sha256 || "(missing)",
          },
        };
      }
      chained = chain.chained;
    } else {
      // Rename (never overwrite): preserves the exec bit and symlinks.
      renameSync(script, post);
      const postSha = sha256File(post);
      chained = CHAINED_NAME;
      writeChain(commonDir, {
        version: 1,
        chained,
        sha256: postSha,
        order,
        installedAt: Date.now(),
      });
    }
  }

  mkdirSync(join(commonDir, RUNNER_REL_DIR), { recursive: true });
  writeFileSync(join(commonDir, RUNNER_REL_DIR, RUNNER_FILE), renderRunner(store, codehubStore().state));
  writeFileSync(script, renderHookScript({ store, order, chained: chained || "" }));
  try {
    const st = statSync(script);
    const next = st.mode | 0o755;
    if (next !== st.mode) chmodSync(script, next);
  } catch { /* best effort; git checks the exec bit but our wrapper sh-runs it either way */ }

  const commitlintDetected = detectCommitlint(cwd, hooksDir);
  updateRegistry(ruleKey, {
    repoRoot,
    hooksPath: hooksDir,
    order,
    chained: chained || null,
    chainedSha256: chained ? sha256File(post) : null,
    scriptSha256: sha256File(script),
    runnerVersion: RUNNER_VERSION,
    installedAt: Date.now(),
  });

  return { ok: true, chained: chained || null, order, commitlintDetected, status: await hookStatus(cwd) };
}

/* ───────────────────────── uninstall ───────────────────────── */

export async function hookUninstall(cwd: string, opts: { force?: boolean } = {}): Promise<HookOpResult> {
  if (!(await isRepo(cwd))) return { ok: false, code: "notRepo", reason: "not a git repository" };
  const ruleKey = (await ruleKeyOf(cwd)) || undefined;
  const hooksDir = await hooksPathOf(cwd);
  const commonDir = await commonDirOf(cwd);
  if (!hooksDir || !commonDir) return { ok: false, code: "gitFailed", reason: "git rev-parse failed" };

  const script = join(hooksDir, HOOK_SCRIPT);
  const post = join(hooksDir, CHAINED_NAME);
  const reg = readRegistry().repos[ruleKey || ""];

  if (!existsSync(script)) {
    // Chain leftovers without our script: still offer restoration of a renamed hook.
    const chain = readChain(commonDir);
    if (chain?.chained && existsSync(post)) {
      const postSha = sha256File(post);
      if (chain.sha256 === postSha) {
        renameSync(post, script);
        removeRunnerDir(commonDir);
        if (ruleKey) updateRegistry(ruleKey, null);
        return { ok: true, needsManualRestore: false };
      }
      return { ok: false, code: "needsManualRestore", reason: `${CHAINED_NAME} hash drifted from chain.json — not restored`, needsManualRestore: true };
    }
    if (ruleKey) updateRegistry(ruleKey, null);
    return { ok: false, code: "notInstalled", reason: "hook is not installed" };
  }

  const curSha = sha256File(script);
  const head = readFileSync(script, "utf8");
  const ours = head.split("\n").slice(0, 2).some((l) => l.includes(HOOK_MARKER));
  if (!ours) {
    return { ok: false, code: "foreign", reason: "existing prepare-commit-msg is not ours — refusing to touch it" };
  }
  if (reg?.scriptSha256 && curSha !== reg.scriptSha256 && !opts.force) {
    return { ok: false, code: "modified", modified: true, reason: "hook script was modified after install — pass force to discard those changes", hashes: { current: curSha || "?", recorded: reg.scriptSha256 } };
  }

  rmSync(script, { force: true });
  let needsManualRestore = false;
  const chain = readChain(commonDir);
  if (chain?.chained) {
    const postSha = sha256File(post);
    if (existsSync(post) && chain.sha256 === postSha) {
      renameSync(post, script);
      try { rmSync(join(commonDir, RUNNER_REL_DIR, CHAIN_FILE), { force: true }); } catch { /* ignore */ }
    } else {
      needsManualRestore = true; // keep chain.json: the drifted -post-aiti stays auditable
    }
  }
  try { rmSync(join(commonDir, RUNNER_REL_DIR, RUNNER_FILE), { force: true }); } catch { /* ignore */ }
  removeRunnerDir(commonDir);
  if (ruleKey) updateRegistry(ruleKey, null);
  return { ok: true, needsManualRestore };
}

/* ───────────────────────── batch (§6.4) ───────────────────────── */

export interface BatchItem { path: string; ok: boolean; code?: string; reason?: string; chained?: string | null }

export async function hookInstallMany(paths: string[], opts: { order?: "pre" | "post"; forceHooksPath?: boolean } = {}): Promise<{ installed: string[]; chained: string[]; skipped: BatchItem[] }> {
  const installed: string[] = [];
  const chained: string[] = [];
  const skipped: BatchItem[] = [];
  for (const p of paths) {
    try {
      const r = await hookInstall(p, opts);
      if (r.ok) {
        installed.push(p);
        if (r.chained) chained.push(p);
      } else {
        skipped.push({ path: p, ok: false, code: r.code, reason: r.reason });
      }
    } catch (e) {
      skipped.push({ path: p, ok: false, code: "error", reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { installed, chained, skipped };
}

export async function hookUninstallMany(paths: string[], opts: { force?: boolean } = {}): Promise<{ removed: string[]; skipped: BatchItem[] }> {
  const removed: string[] = [];
  const skipped: BatchItem[] = [];
  for (const p of paths) {
    try {
      const r = await hookUninstall(p, opts);
      if (r.ok) removed.push(p);
      else skipped.push({ path: p, ok: false, code: r.code, reason: r.reason });
    } catch (e) {
      skipped.push({ path: p, ok: false, code: "error", reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { removed, skipped };
}

/** Registry entries as a project-settings surface (no disk scan). */
export function hookRegistryList(): { ruleKey: string; repoRoot: string; order: string; chained: string | null; installedAt: number }[] {
  const reg = readRegistry();
  return Object.entries(reg.repos).map(([ruleKey, e]) => ({
    ruleKey,
    repoRoot: e.repoRoot,
    order: e.order,
    chained: e.chained,
    installedAt: e.installedAt,
  }));
}
