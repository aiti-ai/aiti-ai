/**
 * aiti-updater — pi-web host upgrade panel extension.
 *
 * Talks to service-tunnels (st CLI) over API and provides, inside the pi-web UI:
 *   - version check (current vs latest, npm compare)
 *   - upgrade trigger (--yes production gate injected server-side; never visible to the browser)
 *
 * Panel UI shows ONLY version state + two actions (check again / upgrade that
 * opens the assistant window) — no progress stepper, no SSE, no run history:
 * a stale lock.json from a finished upgrade used to render as a fake progress
 * list. Live-run observation stays in the assistant's own status page (and the
 * /events + /status routes remain for tooling/rollback flows).
 *
 * Backup channel: the standalone st upgrade page (st proxy + ?tk=). During the pi-web
 * self-upgrade downtime window it takes over observation and recover (plan §11.4).
 *
 * Runtime dependency: a local st (default ~/workspace/service-tunnels/dist/cli.js,
 * overridable via updater-settings.json (dev flavor: updater-settings.dev.json) / AITI_ST_CLI). Routes are daemon-first:
 * status/run/stop/service verbs go through the `st daemon call` RPC bridge (§11.2;
 * daemon unreachable → CLI subprocess fallback); SSE/rollback hit the live assistant directly.
 *
 * Out-of-tree extension: no host type imports — structured contracts only (experiment-area convention).
 */

import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { networkInterfaces, userInfo } from "node:os";

// ============================================================================
// Structured contracts (mirror of the used surface of lib/ext/types.ts)
// ============================================================================

interface ExtApiContext extends ExtServerContext {
  method: string;
  path: string[];
  searchParams: URLSearchParams;
  /** Legacy read on assistant routes; the host's built context does not set it — callers default it. */
  query?: Record<string, string>;
}

interface ExtServerContext {
  configDir?: string;
  dir?: string;
  /** Cross-extension service locator (the host's real server/api context carries it). */
  services?: { get?(name: string): unknown };
}

interface ExtServerHooks {
  startup?(ctx: ExtServerContext): Promise<void> | void;
  shutdown?(ctx: ExtServerContext): Promise<void> | void;
  api?(req: Request, ctx: ExtApiContext): Promise<Response | null | undefined> | Response | null | undefined;
}

interface UpdaterSettings {
  /** st CLI entry (dist/cli.js). */
  stCli: string;
  /** upgrade.json path (launch.json-style upgrade/service config). */
  upgradeConfig: string;
  /** Expose mode (proxy/tunnel/portmap), default proxy. */
  exposeMode?: string;
  /** Git repo being upgraded (fetch/rev-list dir for the version compare). */
  upgradeGitDir?: string;
  
  npmCheck?: { pkgDir: string; pkgName: string; registry?: string };
  /** Port shown by the version API (display only; default 20341). */
  piWebPort?: number;
  /** Running package dir (PI_WEB_PKG_DIR): the install the two-phase update acts on. */
  pkgDir?: string;
  /** Git channel: dependency install command (default: the CLI's own `npm ci`). */
  installCmd?: string;
  /** Git channel: build command (default `npm run build`; Windows turbopack hosts pass
   *  `node node_modules/next/dist/bin/next build --turbopack`). */
  buildCmd?: string;
  /** Git channel: build output dir (default `.next`; a DIST_DIR host passes `.next-prod`). */
  distDir?: string;
  /** Git channel: extra build env (`K=V,K=V`), forwarded to `--build-env`
   *  (basePath / DIST_DIR / NODE_ENV); the CLI whitelists the accepted prefixes. */
  buildEnv?: string;
  /** Git channel: how the commit moves HEAD — auto | ff | pin. */
  updateMode?: string;
  /** Git channel: target ref (default `origin/main`; a tag-pinned host passes `vX.Y.Z`). */
  updateRef?: string;
  /** Self-hosted bore server address for the tunnel expose (e.g. "192.0.2.10").
   *  Default: bore.pub (community server — may be unreachable from some networks).
   *  Kept for compatibility; `tunnelParams.bore.server` is the general form. */
  boreServer?: string;
  /** Per-provider tunnel parameters forwarded to the assistant as `--tunnel-set k=v`,
   *  e.g. { frpc: { server: "frps.example.com", serverPort: "7000", subdomain: "app" },
   *        ngrok: { token: "…" }, natapp: { token: "…" } }.
   *  Keys/values are validated (identifier-like key, no control chars) before they reach
   *  the argv. Anything omitted falls back to the provider's own default/env. */
  tunnelParams?: Record<string, Record<string, string | number>>;
  /** Start the assistant INSIDE an aiti-cmd PTY session instead of a detached launcher.
   *  Off by default: `st upgrade run` hands off to a detached copy anyway, but if that
   *  handoff ever fails the assistant would live in the host's process tree and die with
   *  the service — exactly when the upgrade needs it alive. The safe default keeps the
   *  platform-specific detached launcher and only WATCHES the boot log in a terminal. */
  launchViaCmd?: boolean;
  /** How long `launch` waits for the assistant to publish its lock before answering
   *  "still starting". First boots (extension reconcile, prefetch) can take a minute. */
  launchTimeoutMs?: number;
  /** Operator's service-manager preference: "auto" (runtime chain decides) or
   *  a plugin id (win-svchost/win-task/win-service/...). Only explicit choices
   *  are stored — consistency for an existing registration comes from the
   *  incumbent fingerprint, not from this field. */
  serviceManager?: string;
  /** Runtime for the registered pi-web service: auto | bun | node
   *  (default auto = Bun when installed, else Node; PI_WEB_RUNTIME also counts). */
  runtime?: string;
}

interface LockShape {
  pid?: number;
  phase?: string;
  runDir?: string;
  port?: number;
  ts?: string;
  /** Written by the st CLI alongside the resolved upgrade config copy. */
  configPath?: string;
}

// ============================================================================
// Settings resolution (settings file > env > probed default)
// ============================================================================

/** Settings file name per instance flavor: dev servers (PI_WEB_DEV_DIST=1) read
 *  updater-settings.dev.json. Hosts that share one data root between dev and prod
 *  (PI_WEB_DATA_DIR pointing at the production data dir) would otherwise share a
 *  single settings file — and the dev card's service verbs would act on the
 *  production unit. Per-flavor files keep each instance wired to its own service. */
function settingsFileName(): string {
  return process.env.PI_WEB_DEV_DIST === "1" ? "updater-settings.dev.json" : "updater-settings.json";
}

/** Instance flavor suffix for generated one-shot configs. Dev and prod share one
 *  configDir on hosts where PI_WEB_DATA_DIR points at the production data root —
 *  unsuffixed names would let the two instances overwrite each other's generated
 *  config between generation and launch (dev could hijack a prod orchestration). */
function genFlavor(): string {
  return process.env.PI_WEB_DEV_DIST === "1" ? "-dev" : "";
}

/** st CLI auto-discovery, AFTER explicit settings/env: the auto-install
 *  mechanism (extman reconcile / deploy tooling) lands the service-tunnels
 *  package — CLI included — either as the sibling service-tunnels extension's
 *  dependency or in the webRoot node_modules tree; the legacy path is a dev
 *  clone of the repo. Probing these is what makes the updater work on full
 *  installs without a hand-written updater-settings.json. */
export function stCliAutoCandidates(ctx?: ExtServerContext): string[] {
  const candidates: string[] = [];
  if (ctx?.dir) {
    candidates.push(join(dirname(ctx.dir), "service-tunnels", "node_modules", "service-tunnels", "dist", "cli.js"));
    // Shared extension dependency root: the bundled npm install hoists every extension's
    // runtime deps to <extensionsRoot>/node_modules (still inside the package), not into a
    // per-extension node_modules and not beside the package — missing this fell through to
    // the legacy dev clone path and launched nothing.
    candidates.push(join(dirname(ctx.dir), "node_modules", "service-tunnels", "dist", "cli.js"));
    // Shared extension root (<webRoot>/node_modules): the reconcile convention puts
    // runtime deps there, and an extension dir without its own node_modules tree
    // (npm-installed extensions) resolves through it — without this candidate the
    // discovery fell through to the legacy dev clone and reported a wrong path.
    candidates.push(join(dirname(dirname(ctx.dir)), "node_modules", "service-tunnels", "dist", "cli.js"));
  }
  // npm-global installs: the running package root (same root npmCheck uses) may
  // carry service-tunnels as a plain dependency; a host started by a service or
  // task has no PI_WEB_PKG_DIR, so the package's own root has to be probed too.
  const roots = [process.env.PI_WEB_PKG_DIR || "", process.env.__PI_WEB_SELF_PKG_DIR || ""];
  for (const webRoot of roots) {
    if (!webRoot) continue;
    candidates.push(join(webRoot, "node_modules", "service-tunnels", "dist", "cli.js"));
    candidates.push(join(dirname(webRoot), "service-tunnels", "dist", "cli.js"));
  }
  candidates.push(join(homeDir(), "workspace", "service-tunnels", "dist", "cli.js"));
  return candidates;
}

/** Path of the one-shot upgrade config the /prefetch route generates for
 *  self-managed installs (npm/archive): the launch falls back to it so the
 *  two-phase flow needs zero hand configuration. */
function generatedUpgradeConfigPath(ctx?: ExtServerContext): string {
  return join(ctx?.configDir || homeDir(), `assist-upgrade${genFlavor()}.generated.json`);
}

/** This server's own listening port, read from the launch parameters that made it
 *  listen (`next start -p 20341`, `--port 20341`, `PORT=...`).
 *
 *  The launcher's run record is the primary source, but a host started directly
 *  (`next start -p`, a scheduler task, a service wrapper) writes no record, and
 *  the upgrade config cannot be generated without the port. argv/env are the
 *  flags the process actually bound to — reading them is resolution, not a
 *  guess: nothing is invented when they are absent (then the caller reports
 *  "port unresolved" instead of pretending). */
export function ownPortFromLaunchArgs(argv: string[] = process.argv, env: NodeJS.ProcessEnv = process.env): number | null {
  const valid = (raw: unknown): number | null => {
    const text = String(raw ?? "").trim();
    if (!/^\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? "");
    if (arg === "-p" || arg === "--port") {
      const n = valid(argv[i + 1]);
      if (n !== null) return n;
      continue;
    }
    const eq = /^--port=(.+)$/.exec(arg);
    if (eq) { const n = valid(eq[1]); if (n !== null) return n; continue; }
    const short = /^-p(.+)$/.exec(arg);
    if (short) { const n = valid(short[1]); if (n !== null) return n; }
  }
  return valid(env.PORT);
}

export interface OwnPortResolution {
  port: number;
  /** Where the number came from: explicit setting > launcher run record > launch args. */
  source: "setting" | "run-record" | "launch-args";
}

/** Port this instance serves on: launcher run record → launch parameters →
 *  explicit setting. The runtime facts identify THIS process; a settings file
 *  shared between instances (one data root, dev + service) must not let another
 *  instance's piWebPort hijack who we think we are (it pointed the service
 *  instance at a source checkout and misread its install mode as git). */
export function resolveOwnPort(
  settings: UpdaterSettings,
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): OwnPortResolution | null {
  const run = resolveSelfRun();
  if (run?.port) return { port: run.port, source: "run-record" };
  const fromArgs = ownPortFromLaunchArgs(argv, env);
  if (fromArgs !== null) return { port: fromArgs, source: "launch-args" };
  if (settings.piWebPort) return { port: settings.piWebPort, source: "setting" };
  return null;
}

/** Why the two-phase upgrade cannot run on this host — the panel renders a
 *  different hint per reason (a stale "missing st CLI" line for every
 *  unavailable case was actively misleading: the CLI is usually installed and
 *  the real blocker is the install shape or an unresolvable port). */
export type UpgradeUnavailableReason = "channel-unsupported" | "st-cli-missing" | "launcher-missing" | "port-unresolved";

export type UpgradeCapability =
  | { ok: true; port: number | null; portSource: OwnPortResolution["source"] | null; channel: string | null }
  | { ok: false; reason: UpgradeUnavailableReason; channel: string | null };

/** Whether this host can actually run the two-phase st upgrade flow, and why not.
 *  Drives the preflight `configured` flag — the client arms the Update-button
 *  takeover and enables the panel's phase buttons only when ok. */
export function upgradeCapability(
  settings: UpdaterSettings,
  ctx: ExtServerContext | undefined,
  status: PiWebUpdateStatus | null,
): UpgradeCapability {
  const channel = status?.channel ?? null;
  const explicitConfig = Boolean(settings.upgradeConfig);
  // npx has no install dir to stage into (PREFETCH_HANDLERS has no npx entry), so
  // the two-phase flow cannot apply — the host keeps the built-in guide instead.
  // git checkouts DO support it (prefetchGit: git archive the target commit into a
  // staging dir, build, smoke-boot, then commitGit swaps it in), so the channel
  // must not be mistaken for "unsupported" there.
  if (!explicitConfig && channel === "npx") {
    return { ok: false, reason: "channel-unsupported", channel };
  }
  if (!settings.stCli || !existsSync(settings.stCli)) return { ok: false, reason: "st-cli-missing", channel };
  // An existing config needs no port: only generating one does (the launcher is
  // told the port at generation time).
  const own = resolveOwnPort(settings);
  const generable = explicitConfig || existsSync(generatedUpgradeConfigPath(ctx));
  if (generable) return { ok: true, port: own?.port ?? null, portSource: own?.source ?? null, channel };
  if (!own) return { ok: false, reason: "port-unresolved", channel };
  if (upgradeCommandBlocks(settings, status) === null) return { ok: false, reason: "launcher-missing", channel };
  return { ok: true, port: own.port, portSource: own.source, channel };
}

/** Boolean view of upgradeCapability (callers that only branch on capability). */
function upgradeCapable(settings: UpdaterSettings, ctx: ExtServerContext | undefined, status: PiWebUpdateStatus | null): boolean {
  return upgradeCapability(settings, ctx, status).ok;
}

export function resolveSettings(ctx?: ExtServerContext): UpdaterSettings {
  let fileCfg: Partial<UpdaterSettings> = {};
  const cfgDir = ctx?.configDir || "";
  if (cfgDir) {
    try {
      fileCfg = JSON.parse(readFileSync(join(cfgDir, settingsFileName()), "utf8")) as Partial<UpdaterSettings>;
      if (process.env.AITI_UPDATER_DEBUG) console.error("[settings-dbg] cfgDir:", cfgDir, "fileCfg:", JSON.stringify(fileCfg));
    } catch (e) {
      if (process.env.AITI_UPDATER_DEBUG) console.error("[settings-dbg] read failed:", (e as Error).message);
    }
  }
  return finishSettings(fileCfg, ctx);
}

/** Async variant of resolveSettings — same semantics, reads the settings file
 *  via fs/promises so polling routes never block the event loop on disk IO. */
export async function resolveSettingsAsync(ctx?: ExtServerContext): Promise<UpdaterSettings> {
  let fileCfg: Partial<UpdaterSettings> = {};
  const cfgDir = ctx?.configDir || "";
  if (cfgDir) {
    try {
      fileCfg = JSON.parse(await readFile(join(cfgDir, settingsFileName()), "utf8")) as Partial<UpdaterSettings>;
      if (process.env.AITI_UPDATER_DEBUG) console.error("[settings-dbg] cfgDir:", cfgDir, "fileCfg:", JSON.stringify(fileCfg));
    } catch (e) {
      if (process.env.AITI_UPDATER_DEBUG) console.error("[settings-dbg] read failed:", (e as Error).message);
    }
  }
  return finishSettings(fileCfg, ctx);
}

/** Settings file > env > auto-discovery (see stCliAutoCandidates). */
function finishSettings(fileCfg: Partial<UpdaterSettings>, ctx?: ExtServerContext): UpdaterSettings {
  let stCli = fileCfg.stCli || process.env.AITI_ST_CLI || "";
  if (!stCli) {
    const candidates = stCliAutoCandidates(ctx);
    stCli = candidates.find((p) => existsSync(p)) || candidates[candidates.length - 1];
  }
  const upgradeConfig = fileCfg.upgradeConfig || process.env.AITI_UPDATER_CONFIG || "";
  const npmCheck = fileCfg.npmCheck
    || (process.env.AITI_UPDATER_NPM_PKG_DIR
      ? {
          pkgDir: process.env.AITI_UPDATER_NPM_PKG_DIR,
          pkgName: process.env.AITI_UPDATER_NPM_PKG_NAME || "@aiti-ai/pi-web",
          registry: process.env.AITI_UPDATER_NPM_REGISTRY || undefined,
        }
      : probeNpmCheckFromHostEnv());
  const boreServer = fileCfg.boreServer || process.env.AITI_UPDATER_BORE_SERVER || "";
  // Display default only — upgrade-config generation must NOT fall back to a
  // hardcoded port; it resolves the real one from pi-web's run records instead.
  const piWebPort = fileCfg.piWebPort
    ?? (process.env.AITI_UPDATER_PIWEB_PORT ? Number(process.env.AITI_UPDATER_PIWEB_PORT) : undefined);
  return {
    stCli,
    upgradeConfig,
    // The running process's own package root (injected by the launcher) is the
    // install being upgraded. A shared settings file can carry another instance's
    // pkgDir (dev checkout next to a service install) and must only be a fallback.
    pkgDir: process.env.PI_WEB_PKG_DIR || fileCfg.pkgDir || (npmCheck ? npmCheck.pkgDir : undefined),
    installCmd: fileCfg.installCmd || process.env.AITI_UPDATER_INSTALL_CMD || undefined,
    buildCmd: fileCfg.buildCmd || process.env.AITI_UPDATER_BUILD_CMD || undefined,
    distDir: fileCfg.distDir || process.env.AITI_UPDATER_DIST_DIR || undefined,
    buildEnv: fileCfg.buildEnv || process.env.AITI_UPDATER_BUILD_ENV || undefined,
    updateMode: fileCfg.updateMode || process.env.AITI_UPDATER_MODE || undefined,
    updateRef: fileCfg.updateRef || process.env.AITI_UPDATER_REF || undefined,
    exposeMode: fileCfg.exposeMode || process.env.AITI_UPDATER_EXPOSE_MODE || "proxy",
    upgradeGitDir: fileCfg.upgradeGitDir || process.env.AITI_UPDATER_GIT_DIR || "",
    npmCheck,
    piWebPort,
    boreServer,
    ...(fileCfg.launchViaCmd ? { launchViaCmd: true } : {}),
    ...(fileCfg.launchTimeoutMs ? { launchTimeoutMs: Number(fileCfg.launchTimeoutMs) } : {}),
    // pass-through: the interface declared this field, but the explicit object built here
    // dropped it, so every consumer saw undefined (provider parameters silently ignored).
    ...(fileCfg.tunnelParams ? { tunnelParams: fileCfg.tunnelParams } : {}),
    serviceManager: fileCfg.serviceManager || process.env.AITI_UPDATER_SERVICE_MANAGER || "auto",
    runtime: fileCfg.runtime || process.env.AITI_UPDATER_RUNTIME || process.env.PI_WEB_RUNTIME || "auto",
  };
}

function homeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || "";
}

/** Auto-detect the version-compare target from the host's own env: pi-web injects
 * PI_WEB_PKG_DIR (the running package dir, npm-global or repo checkout alike). When
 * it carries a readable package.json with a name, use it — this is what makes the
 * service card's up-to-date flag work without a hand-written updater-settings.json.
 * Silent undefined when the env is absent or the dir is not a package. */
function probeNpmCheckFromHostEnv(): { pkgDir: string; pkgName: string; registry?: string } | undefined {
  const pkgDir = process.env.PI_WEB_PKG_DIR || "";
  if (!pkgDir) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { name?: string };
    if (!pkg.name) return undefined;
    return { pkgDir, pkgName: pkg.name, registry: process.env.AITI_UPDATER_NPM_REGISTRY || undefined };
  } catch {
    return undefined;
  }
}

// ============================================================================
// Pure helpers (unit-test surface)
// ============================================================================

export function buildRunArgv(
  settings: UpdaterSettings,
  opts: { config?: string; expose?: boolean; exposeMode?: string; tunnelSets?: string[] },
): string[] {
  const cfg = opts.config || settings.upgradeConfig;
  if (!cfg) throw new Error("no upgrade config (settings.upgradeConfig empty)");
  const argv = ["upgrade", "run", "--config", cfg, "--yes"];
  if (!opts.expose) argv.push("--no-expose");
  const mode = opts.exposeMode || (opts.expose ? settings.exposeMode : undefined);
  if (opts.expose && mode) argv.push("--expose", mode); // st CLI flag is --expose <mode>
  // Provider parameters ride the same flag the CLI's own expose uses. `upgrade run`
  // carries them into the isolated copy and on to the assistant's expose step.
  const sets = opts.tunnelSets ?? tunnelParamSets(settings, mode?.startsWith("tunnel:") ? mode.slice("tunnel:".length) : undefined);
  for (const kv of sets) argv.push("--tunnel-set", kv);
  return argv;
}

/** Tunnel parameters for the selected provider, as `--tunnel-set` k=v pairs.
 *  Sources merged in order: legacy settings.boreServer (bore only) then
 *  settings.tunnelParams[provider]. Rejects keys that could break argv and values
 *  carrying control characters — these strings end up in a spawn() argument list. */
export function tunnelParamSets(
  settings: UpdaterSettings,
  provider?: string,
  explicit?: Record<string, string> | null,
): string[] {
  if (!provider) return [];
  const out: string[] = [];
  const push = (k: string, v: unknown) => {
    const key = String(k);
    const val = v === undefined || v === null ? "" : String(v);
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) return;
    if (!val || /[\u0000-\u001f]/.test(val)) return;
    out.push(`${key}=${val}`);
  };
  if (provider === "bore" && settings.boreServer) push("server", settings.boreServer);
  const perProvider = settings.tunnelParams?.[provider];
  if (perProvider && typeof perProvider === "object") {
    for (const [k, v] of Object.entries(perProvider)) push(k, v);
  }
  // Last writer wins in the de-dup below, so params typed in the launch card override the
  // saved settings for this one run (without mutating settings).
  if (explicit && typeof explicit === "object") {
    for (const [k, v] of Object.entries(explicit)) push(k, v);
  }
  // de-duplicate: the last value of a key wins (tunnelParams over the legacy field)
  const seen = new Map<string, string>();
  for (const kv of out) seen.set(kv.slice(0, kv.indexOf("=")), kv);
  return [...seen.values()];
}

/** True when settings.tunnelParams carries parameters for this provider.
 *  Supplying them (frpc server/subdomain, ngrok token, natapp token…) is enough to
 *  attempt the provider — waiting for a saved `st tunnel add` entry as well made the
 *  panel reject a launcher that had the parameters in hand. */
function hasTunnelParams(settings: UpdaterSettings, provider: string): boolean {
  const block = settings.tunnelParams?.[provider];
  return !!block && typeof block === "object"
    && Object.values(block).some((v) => v !== undefined && v !== null && String(v) !== "");
}

/** Providers that work with their built-in defaults (no saved preset required). */
const PROVIDER_NEEDS_PRESET_EXEMPT = ["bore", "serveo", "localtunnel", "cloudflared"];

/** service-tunnels config dir, mirroring the library's own precedence
 *  (`src/config.ts` in service-tunnels): explicit env > platform default.
 *  The previous POSIX-only path (~/.config/...) never exists on Windows, so every
 *  credential-gated provider looked unconfigured there. */
export function stConfigDir(): string {
  const env = process.env.SERVICE_TUNNELS_CONFIG_DIR?.trim();
  if (env) return env;
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homeDir(), "AppData", "Roaming"), "service-tunnels");
  }
  return join(process.env.XDG_CONFIG_HOME || join(homeDir(), ".config"), "service-tunnels");
}

/** True when tunnels.json declares at least one tunnel of this provider TYPE.
 *  The entries are {name, type, server, token…} — `name` is the operator's own label
 *  ("frpc-1", "natapp-1"), so matching it against the provider id never hit. */
export function providerHasSavedTunnel(provider: string, ctx?: ExtServerContext): boolean {
  const candidates = [
    ...(ctx?.configDir ? [join(ctx.configDir, "tunnels.json")] : []),
    join(stConfigDir(), "tunnels.json"),
  ];
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8")) as Array<{ name?: string; type?: string }>;
      if (Array.isArray(cfg) && cfg.some((x) => x && x.type === provider)) return true;
    } catch { /* missing/unreadable → try the next candidate */ }
  }
  return false;
}

function svcAssistDir(): string {
  return join(homeDir(), ".svc-assistant");
}

// Env keys sampled from the registering process into register-service configs
// (parent.start.env + service.install.env). The runtime keys describe the
// server itself; the per-user keys exist for Windows: services spawned by
// NSSM/SCM inherit a scrubbed environment, and without USERPROFILE (plus the
// APPDATA/LOCALAPPDATA pair bin/pi-web.js derives from it) os.homedir()
// resolves to systemprofile — the hosted server would run against an empty
// ~/.pi and `pi-web update` would misplace installs. The st win-service plugin
// writes each sampled pair as an NSSM AppEnvironmentExtra entry, so listing
// them here is all it takes.
const REGISTER_ENV_KEYS = [
  "PORT", "NODE_ENV", "PI_WEB_HOSTNAME",
  "PI_WEB_BASE_PATH", "PI_WEB_BUILD_BASEPATH", "PI_WEB_DEV_DIST", "PI_WEB_DIST_DIR",
  "PI_WEB_BUNDLED_EXTENSIONS_DIR", "PI_WEB_EXTENSIONS_DIR", "PI_WEB_DATA_DIR", "PI_WEB_PKG_DIR",
  "PI_WEB_DEFER_RELOAD", "PI_WEB_RUNTIME", "AITI_DEV_PORT", "AITI_PROD_PORT",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA",
] as const;

function sampledRegisterEnv(): Record<string, string> {
  const sampled: Record<string, string> = {};
  for (const k of REGISTER_ENV_KEYS) if (process.env[k] !== undefined) sampled[k] = process.env[k] as string;
  return sampled;
}

/** Bun binary for a registered service, if installed: PATH first, then the
 * global install dir a service's minimal environment may not have on PATH.
 * Windows only trusts an .exe (a .cmd shim cannot be a runtime). */
export function findBunForService({ env = process.env, platform = process.platform, exists = existsSync, home = homeDir() } = {}): string | null {
  const dirs = String(env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  dirs.push(join(env.BUN_INSTALL || join(home, ".bun"), "bin"));
  for (const dir of dirs) {
    if (platform === "win32") {
      if (exists(join(dir, "bun.exe"))) return join(dir, "bun.exe");
      if (exists(join(dir, "bun.cmd")) && exists(join(dir, "node_modules", "bun", "bin", "bun.exe"))) return join(dir, "node_modules", "bun", "bin", "bun.exe");
      continue;
    }
    if (exists(join(dir, "bun"))) return join(dir, "bun");
  }
  return null;
}

/** Command that starts pi-web for a service registration. Bun is preferred
 * (faster start, smaller resident set) when the operator chose auto and it is
 * installed, or chose bun; node is used when it is missing or refused. The
 * argv keeps naming the pi-web JS entry, so the unit is still a pi-web unit. */
export function serviceLaunchCommand(scriptArgs: string[], {
  choice = "auto",
  versions = process.versions,
  execPath = process.execPath,
  findBun = findBunForService,
}: { choice?: string; versions?: Record<string, string | undefined>; execPath?: string; findBun?: () => string | null } = {}): { cmd: string; args: string[]; runtime: "bun" | "node" } {
  const wanted = String(choice || "auto").toLowerCase();
  if (wanted !== "node") {
    const bun = versions.bun ? execPath : findBun();
    if (bun) return { cmd: bun, args: ["--bun", ...scriptArgs], runtime: "bun" };
  }
  return { cmd: execPath, args: scriptArgs, runtime: "node" };
}

/** launch record (cmd/args/cwd) for a service registration, runtime included. */
function serviceLaunch(scriptArgs: string[], cwd: string, choice: string): { cmd: string; args: string[]; cwd: string } {
  const { cmd, args } = serviceLaunchCommand(scriptArgs, { choice });
  return { cmd, args, cwd };
}

// ============================================================================
// Launch pipeline (ui-takeover plan): runner-based spawn + ready wait + candidate probing
// ============================================================================

export type LaunchDeps = {
  probeSudoFn?: () => Promise<boolean>;
  probeUserManagerFn?: () => Promise<boolean>;
  spawnRunnerFn?: (argv: string[], opts: { env?: Record<string, string> }) => Promise<{ code: number; stderr: string }>;
  detachedSpawnFn?: (argv: string[]) => { pid: number };
  waitForReadyFn?: (prevLockMtime: number) => Promise<LockShape | null>;
  probeCandidatesFn?: (port: number, tk: string | null, browserHost: string | null) => Promise<UrlCandidate[]>;
};
const launchDeps: LaunchDeps = {};
/** Server context of this extension instance: `services` lives here, while the api
 *  handler only receives the slim request context. Kept so launch can reach aiti-cmd. */
let serverCtx: ExtServerContext | null = null;
/** Last launch's aiti-cmd terminal session (the boot-log tailer). Remembered so any
 *  consumer - the panel, another extension's service card - can offer "view launch log"
 *  without repeating the launch. */
let lastLaunch: { cmdSessionId?: string; port?: number; at: string; stillStarting?: boolean } | null = null;
/** Candidate addresses of the most recent launch (already carry ?tk=). The operator's first move
 *  is to click one of these — expose only exists for when none of them opens from where they are. */
let lastAssistantUrls: Array<{ url: string; reachable?: boolean; source?: string }> = [];
let lastLaunchRebuildAt = 0;
/** Two-phase launch sessions (phase "start" → phase "wait"): the start call spawns the
 *  assistant and answers within seconds (so the operator gets the terminal button at
 *  once); the wait call resumes the session here and runs the long ready wait. Entries
 *  are single-use and GC'd after 20 min (a wait that never came is dropped). */
interface LaunchSession {
  startedAt: number;
  prevMtime: number;
  exposeMode?: string;
  activeConfig: string;
  providerConfigured?: boolean;
  launched: { runner: string; stderr?: string };
  viaCmd: { sessionId: string } | null;
  cmdError?: string;
  at: number;
}
const launchSessions = new Map<string, LaunchSession>();
function gcLaunchSessions(): void {
  const cutoff = Date.now() - 20 * 60_000;
  for (const [k, s] of launchSessions) if (s.at < cutoff) launchSessions.delete(k);
}
/** Test injection point: all three external effects of the launch pipeline are replaceable. */
export function setLaunchDeps(d: LaunchDeps): void {
  launchDeps.probeSudoFn = d.probeSudoFn;
  launchDeps.probeUserManagerFn = d.probeUserManagerFn;
  launchDeps.spawnRunnerFn = d.spawnRunnerFn;
  launchDeps.detachedSpawnFn = d.detachedSpawnFn;
  launchDeps.waitForReadyFn = d.waitForReadyFn;
  launchDeps.probeCandidatesFn = d.probeCandidatesFn;
}
export function resetLaunchDeps(): void {
  launchDeps.probeSudoFn = undefined;
  launchDeps.probeUserManagerFn = undefined;
  launchDeps.spawnRunnerFn = undefined;
  launchDeps.detachedSpawnFn = undefined;
  launchDeps.waitForReadyFn = undefined;
  launchDeps.probeCandidatesFn = undefined;
}

export type UrlCandidate = { url: string; reachable: boolean; source: "browser-host" | "nic" | "loopback" };

/** Candidate hosts: browser origin first (non-loopback, non-local-virtual-host), then loopback, then NIC IPv4s. */
export function buildCandidateHosts(browserHost: string | null): { host: string; source: UrlCandidate["source"] }[] {
  const out: { host: string; source: UrlCandidate["source"] }[] = [];
  const seen = new Set<string>();
  const push = (host: string, source: UrlCandidate["source"]) => {
    const h = host.toLowerCase();
    if (!h || seen.has(h)) return;
    seen.add(h);
    out.push({ host, source });
  };
  const bh = (browserHost || "").split(":").slice(0, -1).join(":").replace(/^\[|\]$/g, "").trim();
  const isLocalVirtual = /^[\w.-]*\.?(localhost|st\.localhost)$/i.test(bh);
  if (bh && bh !== "127.0.0.1" && bh !== "::1" && !isLocalVirtual) push(bh, "browser-host");
  push("127.0.0.1", "loopback");
  for (const ifs of Object.values(networkInterfaces())) {
    for (const a of ifs || []) {
      if (a.family === "IPv4" && !a.internal) push(a.address, "nic");
    }
  }
  return out;
}

/** Rank: reachable first, then browser-host > loopback > nic (plan §6 priority). */
export function rankUrls(urls: UrlCandidate[]): UrlCandidate[] {
  const w: Record<UrlCandidate["source"], number> = { "browser-host": 0, loopback: 1, nic: 2 };
  return [...urls].sort((a, b) => (b.reachable ? 1 : 0) - (a.reachable ? 1 : 0) || w[a.source] - w[b.source]);
}

function userMgrEnv(): Record<string, string> {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return { XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${join(runtimeDir, "bus")}` };
}

/** Passwordless sudo probe (`sudo -n true`): the non-interactive-safe path for
 *  remote/headless hosts. On success we launch a SYSTEM-level transient unit via
 *  sudo — no polkit dialog can appear (the polkit prompt of `systemd-run --user`
 *  fired from a system service context is unanswerable over remote sessions). */
function probeSudoNonInteractive(): Promise<boolean> {
  // double-probe: sudo intermittently fails once (PAM/session rate limits after
  // many sudo calls) then works again — a single false negative would silently
  // downgrade the whole launch to the plain runner
  return new Promise((resolve) => {
    execFile("sudo", ["-n", "true"], {
 windowsHide: true, timeout: 5000 }, (err) => {
      if (!err) return resolve(true);
      setTimeout(() => execFile("sudo", ["-n", "true"], { timeout: 5000 }, (err2) => resolve(!err2)), 400);
    });
  });
}

/** User manager probe (same semantics as agent-starter/runner.ts: degraded/starting count as usable). */
function probeUserManager(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "is-system-running"], {
 windowsHide: true, env: { ...process.env, ...userMgrEnv() }, timeout: 4000 }, (err, stdout) => {
      if (err) {
        const state = String(stdout ?? "").trim();
        resolve(state === "degraded" || state === "starting");
        return;
      }
      resolve(true);
    });
  });
}

async function defaultSpawnRunner(argv: string[], opts: { env?: Record<string, string> }): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), {
 windowsHide: true, env: { ...process.env, ...(opts.env || {}) }, timeout: 15000 }, (err, _stdout, stderr) => {
      const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
      resolve({ code, stderr: String(stderr || "") });
    });
  });
}

function defaultDetachedSpawn(argv: string[], envOverride?: Record<string, string>): { pid: number } {
  // Phase-1 output (config parse / copy / handoff lines) used to be discarded
  // (stdio ignore) — the first boot's only visible progress vanished. Route it
  // into ~/.svc-assistant/launch-phase1.log: the early log watcher dumps it while no
  // run dir exists yet, so the operator sees SOMETHING from second one.
  let stdio: Array<number | "ignore"> = ["ignore", "ignore", "ignore"];
  try {
    mkdirSync(svcAssistDir(), { recursive: true });
    const fd = openSync(join(svcAssistDir(), "launch-phase1.log"), "a");
    stdio = ["ignore", fd, fd];
  } catch { /* dir unavailable — fall back to discard */ }
  const child = spawn(argv[0], argv.slice(1), {
 windowsHide: true, detached: true, stdio,
 ...(envOverride && Object.keys(envOverride).length ? { env: { ...process.env, ...envOverride } } : {}) });
  child.unref();
  return { pid: child.pid ?? 0 };
}

/** Orchestrator launch decision chain:
 *  1. passwordless sudo → SYSTEM-level transient unit (`sudo -n systemd-run --uid=<user>`):
 *     fully non-interactive — no polkit dialog, safe over remote sessions, immune to
 *     the parent cgroup kill (sibling unit in the system manager). The preferred path.
 *  2. user manager (`systemd-run --user`): local-desktop fallback. May raise a polkit
 *     prompt that only a locally-seated user can answer — documented, not remote-safe.
 *  3. plain detached: last resort (survives restarts, not a cgroup-wide kill). */
async function runnerLaunch(stCli: string, argv: string[], extraEnv?: Record<string, string>): Promise<{ runner: "sudo-systemd-run" | "systemd-run" | "plain"; pid?: number; stderr?: string }> {
  const js = /\.(js|mjs|cjs)$/.test(stCli);
  const full = js ? [process.execPath, stCli, ...argv] : [stCli, ...argv];
  const unit = `piweb-upgrade-assist-${new Date().toISOString().replace(/[-:T]/g, "").replace(/\..+$/, "")}`;
  // Type=forking is the handoff semantics: the CLI copies itself to run-<ts>/,
  // spawns the detached orchestrator copy and exits — systemd then adopts the
  // copy as the unit's main process (with plain Type the unit exiting kills
  // the whole cgroup, copy included). KillMode=mixed keeps external stops
  // from reaching it; --collect reaps the unit when the assistant self-stops.
  const props = ["--property=KillMode=mixed", "--property=Type=forking"];
  // systemd-run --uid=<user> starts the process with THAT account's home (from passwd),
  // not ours. When the host runs with an overridden HOME (container, CI, a unit with
  // Environment=HOME=), the launcher then waits in <ourHome>/.svc-assistant while the
  // assistant writes <passwdHome>/.svc-assistant — the handoff looks like a timeout.
  // Carry the directory-defining env explicitly so both sides agree.
  const dirEnv = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_WEB_DATA_DIR", "PI_DIR"]
    .map((k) => [k, process.env[k]])
    .filter(([, v]) => typeof v === "string" && v !== "")
    .map(([k, v]) => `${k}=${v}`);
  // Every launcher path must carry the same env: the directory-defining keys AND the
  // caller's extraEnv. The user-manager path used to drop extraEnv entirely, so a
  // non-root host (the common case) started the assistant without
  // SERVICE_TUNNELS_CONFIG/CACHE and its expose step read ~/.config/service-tunnels
  // instead of this instance's store.
  const envPairs: Array<[string, string]> = [
    ...dirEnv.map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as [string, string]),
    ...Object.entries(extraEnv || {}),
  ];
  const setenvFlags = envPairs.map(([k, v]) => `--setenv=${k}=${v}`);
  let userMgrErr: string | null = null;
  if (await (launchDeps.probeSudoFn || probeSudoNonInteractive)()) {
    let uid = "root";
    try { uid = userInfo().username || uid; } catch { /* keep root */ }
    const r = await (launchDeps.spawnRunnerFn || defaultSpawnRunner)(
      ["sudo", "-n", "systemd-run", `--unit=${unit}`, "--collect", ...props, ...setenvFlags, `--uid=${uid}`, ...full],
      {},
    );
    if (r.code === 0) return { runner: "sudo-systemd-run" };
    // fall through to the user-manager path on failure
  }
  if (await (launchDeps.probeUserManagerFn || probeUserManager)()) {
    const r = await (launchDeps.spawnRunnerFn || defaultSpawnRunner)(
      ["systemd-run", "--user", `--unit=${unit}`, "--collect", ...props, ...setenvFlags, ...full],
      { env: userMgrEnv() },
    );
    if (r.code === 0) return { runner: "systemd-run" };
    // No user bus (typical for a system service: XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS are
    // absent) — do NOT return here. Fall through to the plain detached spawn, which needs no
    // manager and still carries `envPairs` (this used to hard-fail every launch on such hosts).
    userMgrErr = r.stderr.slice(0, 200);
  }
  if (launchDeps.detachedSpawnFn) {
    // test hook: the plain-detached spawn is replaced wholesale
    const r = launchDeps.detachedSpawnFn(full);
    return { runner: "plain", pid: r.pid };
  }
  if (process.platform === "win32") {
    // The CLI self-hands-off via a one-shot scheduled task, which fails under
    // service contexts (SYSTEM): /RL HIGHEST without /RU cannot map the
    // implicit account. Capture the attempt and repair the handoff with the
    // explicit SYSTEM principal when (and only when) that exact failure fires.
    return await windowsHandoffSpawn(full) as { runner: "sudo-systemd-run" | "systemd-run" | "plain"; pid?: number; stderr?: string };
  }
  const r = defaultDetachedSpawn(full, Object.fromEntries(envPairs));
  return { runner: "plain", pid: r.pid, ...(userMgrErr ? { stderr: userMgrErr } : {}) };
}

/** Start the assistant through aiti-cmd when that extension is installed, so the command's
 *  output lands in a real PTY session the operator can watch (and kill) instead of being
 *  discarded with the detached child. Returns the session id, or null to use the normal
 *  launcher. */
async function launchViaCmd(
  ctx: ExtServerContext,
  stCli: string,
  argv: string[],
  extraEnv?: Record<string, string>,
): Promise<{ sessionId: string } | { error: string } | null> {
  try {
    const svc = (ctx as unknown as { services?: { get?: (n: string) => unknown } }).services?.get?.("aiti-cmd.runner") as
      | { run?: (o: Record<string, unknown>) => { ok?: boolean; sessionId?: string } }
      | undefined;
    if (!svc) return { error: "aiti-cmd.runner service not registered (extension absent or not started)" };
    if (typeof svc.run !== "function") return { error: `aiti-cmd.runner has no run() (got ${typeof svc})` };
    const js = /\.(js|mjs|cjs)$/.test(stCli);
    // aiti-cmd's runner takes ONE shell command string (`command`), not cmd+args.
    const parts = js ? [process.execPath, stCli, ...argv] : [stCli, ...argv];
    const command = parts.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, "'\\''")}'`)).join(" ");
    const env = Object.entries({ ...(extraEnv || {}) })
      .filter(([, v]) => typeof v === "string" && v !== "")
      .reduce<Record<string, string>>((acc, [k, v]) => { acc[k] = v; return acc; }, {});
    const r = svc.run({
      command,
      cwd: homeDir() || process.cwd(),
      env,
      name: "升级助手 启动",
      source: "service",
    });
    if (r && r.ok && r.sessionId) return { sessionId: r.sessionId };
    // Surface why: a silent fallback hides a broken PTY channel (and the user loses the
    // terminal entry point without any hint).
    return { error: `aiti-cmd run rejected: ${JSON.stringify(r ?? null).slice(0, 200)}` };
  } catch (e) {
    return { error: `aiti-cmd unavailable: ${String((e as Error)?.message ?? e).slice(0, 200)}` };
  }
}

/** Watch a detached assistant's boot log inside an aiti-cmd terminal session.
 *  This is the observation channel: the assistant itself stays detached (its own
 *  platform-specific launcher), and only this tailer lives in the host's process tree —
 *  if the service stops during the upgrade, the tailer dies and the assistant keeps
 *  running, which is exactly the trade-off the upgrade needs. */
/** Last N lines of a run's boot.log — the expose/launch diagnostics that used to be
 *  unreachable from the browser. Returns "" when the file is missing or unreadable. */
function readLogTailSync(runDir: string | null, lines: number): string {
  if (!runDir) return "";
  try {
    const file = join(runDir, "boot.log");
    if (!existsSync(file)) return "";
    const rows = readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0);
    return rows.slice(-lines).join("\n").slice(-4000);
  } catch {
    return "";
  }
}

/** Install form from the host's own probe (mode/supported) — the console must not
 *  guess: docker reports supported:false and gets a packaging-channel hint. */
/** The st store this pi-web instance actually uses. service-tunnels publishes its live
 *  instance on globalThis (same process, same object the host middleware uses), so read it
 *  directly — an HTTP probe depends on port/basePath guesses and silently returned nothing.
 *  Every spawned `st` gets these as SERVICE_TUNNELS_CONFIG / SERVICE_TUNNELS_CACHE so the
 *  assistant's expose step reads the store the panel writes (~/.config/service-tunnels is
 *  the CLI default and a DIFFERENT store). */
function serviceTunnelsDirEnv(): Record<string, string> {
  try {
    const st = (globalThis as unknown as { __piServiceTunnels?: { dirs?: { configDir?: string; cacheDir?: string } } }).__piServiceTunnels;
    const out: Record<string, string> = {};
    if (st?.dirs?.configDir) out.SERVICE_TUNNELS_CONFIG = st.dirs.configDir;
    if (st?.dirs?.cacheDir) out.SERVICE_TUNNELS_CACHE = st.dirs.cacheDir;
    return out;
  } catch {
    return {};
  }
}

/** Register the assistant's port with service-tunnels so it shows up as a normal service
 *  port (🔌 external) and its expose panel is reachable from the Ports tab. Same-process
 *  handle (globalThis) — no HTTP, no port guessing. Best effort: no panel → no registration. */
function enrollAssistantPort(port: number | null | undefined, token?: string | null, selfPort?: number | null): void {
  try {
    if (!port) return;
    const st = (globalThis as unknown as { __piServiceTunnels?: { proxy?: { enroll?: (p: number) => void } } }).__piServiceTunnels;
    st?.proxy?.enroll?.(port);
    // Hand service-tunnels this port's token so IT builds openable URLs (?tk=). Extensions share
    // one process, so write the map directly — an HTTP round trip needed the instance port and
    // basePath to be guessed correctly, and silently did nothing when they were not. The map is
    // created here when service-tunnels has not been materialized yet: after a pi-web restart
    // the in-memory token registry starts empty and every exposed URL would lose its ?tk=.
    if (token) {
      const g = globalThis as unknown as { __piStPortTokens?: Map<number, string> };
      const registry = (g.__piStPortTokens ??= new Map<number, string>());
      registry.set(port, token);
    }
    void selfPort;
  } catch { /* best effort */ }
}

/** Drop the registration when the assistant stops, so no ghost row stays behind. */
function unenrollAssistantPort(port: number | null | undefined): void {
  try {
    if (!port) return;
    const st = (globalThis as unknown as { __piServiceTunnels?: { proxy?: { unenroll?: (p: number) => void } } }).__piServiceTunnels;
    st?.proxy?.unenroll?.(port);
    const g = globalThis as unknown as { __piStPortTokens?: Map<number, string> };
    g.__piStPortTokens?.delete(port);
  } catch { /* best effort */ }
}

async function readInstallMode(settings: UpdaterSettings): Promise<{ mode?: string; supported?: boolean } | null> {
  try {
    const base = process.env.PI_WEB_BASE_PATH || "";
    const r = await fetch(`http://127.0.0.1:${resolveSelfPort(settings)}${base}/api/app-update`, { signal: AbortSignal.timeout(4000) });
    const j = (await r.json()) as { install?: { mode?: string; supported?: boolean } };
    const i = j?.install;
    return i ? { mode: i.mode, supported: i.supported } : null;
  } catch {
    return null;
  }
}



/** Carry the assistant token onto a URL that did not come with one (the tunnel/portmap
 *  address from /status is bare). Every other candidate gets `?tk=` from the probe, so a
 *  bare public URL would land on the assistant's auth gate with no way in. */
function withAssistantToken(url: string, token: string | null | undefined): string {
  if (!token) return url;
  if (/[?&]tk=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}tk=${encodeURIComponent(token)}`;
}

/** PowerShell via `-EncodedCommand` (UTF-16LE base64): the script never passes through
 *  the outer shell, so aiti-cmd's shell on Windows (Git Bash) cannot expand `$_`,
 *  `$()` or quotes inside the double-quoted argument before PowerShell sees it. */
export function powershellEncodedCommand(script: string): string {
  return `powershell -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

/** The `tail -f boot.log` command handed to aiti-cmd (pure, unit-tested). `runDir`
 *  known → follow that run's log; unknown (assistant still starting) → newest run. */
export function buildLogWatcherCommand(platform: NodeJS.Platform, runDir: string | null, assistDir: string): string {
  if (platform === "win32") {
    const script = runDir
      ? `Get-Content -LiteralPath '${join(runDir, "boot.log").replace(/'/g, "''")}' -Tail 200 -Wait`
      : // No run dir yet (boot still in its silent copy/handoff phase): show what
        // phase 1 printed (launch-phase1.log), then wait for the newest run's boot.log
        // and follow it. The bounded loop is a terminal-session idiom standing in
        // for tail -F on a not-yet-existing glob — not an application poller.
        `$p='${assistDir.replace(/'/g, "''")}\\launch-phase1.log'; if (Test-Path -LiteralPath $p) { Get-Content -LiteralPath $p -Tail 100 }` +
        `$f=$null; for ($i=0; $i -lt 300; $i++) { $f = Get-ChildItem -Path '${assistDir.replace(/'/g, "''")}' -Filter boot.log -Recurse -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1; if ($f) { break }; Start-Sleep -Seconds 2 }` +
        `if ($f) { Get-Content -LiteralPath $f.FullName -Tail 200 -Wait } else { Write-Output 'no run-* boot.log appeared under ${assistDir.replace(/'/g, "''")}' }`;
    return powershellEncodedCommand(script);
  }
  if (runDir) return `tail -n +1 -f ${JSON.stringify(join(runDir, "boot.log"))}`;
  // Same contract as the Windows branch: prefetch context first, then follow the
  // newest run's boot.log as soon as it appears.
  return `tail -n 100 ${JSON.stringify(join(assistDir, "launch-phase1.log"))} 2>/dev/null; i=0; f=""; while [ $i -lt 600 ]; do f=$(ls -dt ${JSON.stringify(assistDir)}/run-*/boot.log 2>/dev/null | head -1); [ -n "$f" ] && break; sleep 2; i=$((i+2)); done; if [ -n "$f" ]; then tail -n +1 -F "$f"; else echo "no run dir appeared under ${assistDir} within 20min"; fi`;
}

async function openLogWatcher(ctx: ExtServerContext, runDir: string | null): Promise<{ sessionId: string } | { error: string } | null> {
  try {
    type Runner = { run?: (o: Record<string, unknown>) => { ok?: boolean; sessionId?: string; error?: string } };
    const runner = (ctx as unknown as { services?: { get?: (n: string) => unknown } }).services?.get?.("aiti-cmd.runner") as Runner | undefined;
    if (!runner) return null; // not installed: the panel falls back to the log-path hint
    if (typeof runner.run !== "function") return { error: `aiti-cmd.runner has no run() (got ${typeof runner})` };
    // tail -f equivalent per platform: keep following, and show what already happened.
    const command = buildLogWatcherCommand(process.platform, runDir, svcAssistDir());
    const r = runner.run({ command, cwd: homeDir() || process.cwd(), name: "助手 启动日志", source: "service" });
    if (r && r.ok && r.sessionId) return { sessionId: r.sessionId };
    return { error: `aiti-cmd watcher rejected: ${JSON.stringify(r ?? null).slice(0, 160)}` };
  } catch (e) {
    return { error: `aiti-cmd watcher failed: ${String((e as Error)?.message ?? e).slice(0, 160)}` };
  }
}

// ----------------------------------------------------------------------------
// Two-phase launch helpers: phase "start" = spawn + observation terminal within
// seconds; phase "wait" (or the legacy synchronous flow) = ready wait → response.
// ----------------------------------------------------------------------------

/** The st CLI exited with a refusal (no assistant will ever appear): the error
 *  must reach the click instead of a silent ready-wait timeout. */
const HARD_LAUNCH_FAIL_RE = /refusing to start|leftover upgrade lock found/;

/** Spawn the assistant through the configured channel (aiti-cmd PTY when opted in,
 *  platform detached launcher otherwise). Hard failures (systemd-run stderr, the st
 *  CLI refusing to start) return early reasons so the click gets an honest error. */
async function launchSpawnAssistant(
  ctx: ExtServerContext,
  settings: UpdaterSettings,
  argv: string[],
  extraEnv?: Record<string, string>,
): Promise<{ viaCmd: { sessionId: string } | null; cmdError?: string; launched: { runner: string; stderr?: string }; systemdFail?: string; hardFail?: string }> {
  let viaCmd: { sessionId: string } | null = null;
  let cmdError: string | undefined;
  if (settings.launchViaCmd) {
    const cmdLaunch = await launchViaCmd(ctx, settings.stCli, argv, extraEnv);
    viaCmd = cmdLaunch && "sessionId" in cmdLaunch ? cmdLaunch : null;
    cmdError = cmdLaunch && "error" in cmdLaunch ? cmdLaunch.error : undefined;
  }
  const launched: { runner: string; stderr?: string } = viaCmd
    ? { runner: "aiti-cmd" }
    : await runnerLaunch(settings.stCli, argv, extraEnv);
  if (launched.runner === "systemd-run" && launched.stderr) {
    return { viaCmd, cmdError, launched, systemdFail: launched.stderr };
  }
  if (launched.stderr && HARD_LAUNCH_FAIL_RE.test(launched.stderr)) {
    return { viaCmd, cmdError, launched, hardFail: launched.stderr };
  }
  return { viaCmd, cmdError, launched };
}

/** Build the /launch success responder: enroll the assistant port + token,
 *  probe candidate URLs from the request's browser host, and answer with the
 *  launch payload (plan comes from the config the session was started with —
 *  NOT from whatever the caller's default config happens to be). */
function makeRespondWithUrls(opts: {
  settings: UpdaterSettings;
  activeConfig: string;
  providerConfigured: () => boolean | undefined;
  req: Request;
}) {
  return async (
    runner: string,
    lock: LockShape,
    alreadyRunning: boolean,
    exposedUrl?: { kind: string; url: string },
  ) => {
    const tk = assistantToken(lock);
    // Re-register port + token on every response (idempotent reopen included):
    // the service-tunnels token map is memory-only and dies with a host restart.
    enrollAssistantPort(lock.port, tk, resolveSelfPort(opts.settings));
    const browserHost = opts.req.headers.get("host");
    const urls = await (launchDeps.probeCandidatesFn || defaultProbeCandidates)(lock.port!, tk, browserHost);
    lastAssistantUrls = urls as typeof lastAssistantUrls;
    if (exposedUrl) urls.unshift({ url: exposedUrl.url, reachable: true, source: "expose" } as any);
    const rec = urls.find((u) => u.reachable);
    return jsonResponse({
      launched: true,
      runner,
      port: lock.port,
      plan: readPlanFromConfigFile(opts.activeConfig),
      urls,
      recommended: rec?.url ?? null,
      allUnreachable: !rec,
      providerConfigured: opts.providerConfigured(),
      ...(alreadyRunning ? { alreadyRunning: true } : {}),
    });
  };
}

/** Shared launch tail: ready wait → (timeout: still-starting 504 carrying the
 *  terminal session) → expose wait → port enrollment → candidate probing response.
 *  Used by BOTH the legacy synchronous flow and the two-phase "wait" call. */
async function launchWaitAndRespond(opts: {
  ctx: ExtServerContext;
  settings: UpdaterSettings;
  launched: { runner: string; stderr?: string };
  viaCmd: { sessionId: string } | null;
  cmdError?: string;
  startedAt: number;
  prevMtime: number;
  exposeMode?: string;
  respond: (runner: string, lock: LockShape, alreadyRunning: boolean, exposedUrl?: { kind: string; url: string }) => Promise<Response>;
}): Promise<Response> {
  const { settings, launched, respond } = opts;
  const ctx = opts.ctx;
  let viaCmd = opts.viaCmd;
  let cmdError = opts.cmdError;
  const launchTimeoutMs = Math.max(5000, Number(settings.launchTimeoutMs) || 240_000);
  const lock = await (launchDeps.waitForReadyFn || ((m: number) => defaultWaitForReady(m, launchTimeoutMs, opts.startedAt)))(opts.prevMtime);
  if (!lock?.port && !viaCmd) {
    // still starting: hand the operator a live tail of whichever run dir appeared
    const watch = await openLogWatcher(ctx, null);
    if (watch && "sessionId" in watch) viaCmd = { sessionId: watch.sessionId };
    else if (watch && "error" in watch) cmdError = watch.error;
  }
  if (!lock?.port) {
    // Not a dead end any more: the assistant may still be booting, and the operator
    // can watch it when it was started through a terminal session.
    lastLaunch = {
      ...(viaCmd ? { cmdSessionId: viaCmd.sessionId } : {}),
      at: new Date().toISOString(),
      stillStarting: true,
    };
    return jsonResponse({
      error: `assistant not ready after ${Math.round((Date.now() - opts.startedAt) / 1000)}s`,
      stillStarting: true,
      runner: launched.runner,
      ...(viaCmd ? { cmdSessionId: viaCmd.sessionId } : {}),
      ...(cmdError ? { cmdError } : {}),
      hint: viaCmd
        ? "watch the launch output with the 'view details' button (aiti-cmd terminal)"
        : "check the assistant boot log under ~/.svc-assistant/",
    }, 504);
  }
  // With an explicit expose mode the tunnel/portmap URL lands ASYNCHRONOUSLY
  // (~10-25s after boot: bore/cloudflared handshake). Bounded wait on
  // /status until a non-local URL appears so the launch response carries it
  // (bounded probe, not a poll loop — the user explicitly requested expose).
  let exposedUrl: { kind: string; url: string } | undefined;
  // Expose trace: every attempt is recorded so a stalled/failed expose can be
  // diagnosed from the browser instead of ending at "exposing…". Without it the
  // only visible state was the spinner line the user reported getting stuck on.
  const exposeTrace: string[] = [];
  let exposeLastStatus: unknown = null;
  if (opts.exposeMode) {
    const tickMs = 3000;
    const maxTicks = 8;
    // The assistant gates /status behind X-Assistant-Token. Without it every tick
    // answered 401 ("bad token"), so the wait could never observe the tunnel URL
    // and the browser sat on "exposing…" for the whole bound — the reported hang.
    const exposeToken = (await assistantTokenAsync(lock)) ?? assistantToken(lock);
    if (!exposeToken) exposeTrace.push("no assistant token found (run dir .assistant-token missing) → /status stays unauthorized");
    for (let i = 0; i < maxTicks; i++) {
      await new Promise((r) => setTimeout(r, tickMs));
      const st = await fetch(`http://127.0.0.1:${lock.port}/status`, { headers: exposeToken ? { "X-Assistant-Token": exposeToken } : {}, signal: AbortSignal.timeout(3000) })
        .then((r) => r.json()).catch(() => null);
      exposeLastStatus = st ?? exposeLastStatus;
      const all = (st?.urls || []) as Array<{ kind?: string; url?: string }>;
      exposedUrl = all.find((u) => u.kind && u.kind !== "local") as typeof exposedUrl;
      if (exposedUrl) {
        const withToken = withAssistantToken(exposedUrl.url, exposeToken);
        if (withToken !== exposedUrl.url) exposeTrace.push(`token appended for ${exposedUrl.kind}`);
        exposedUrl = { ...exposedUrl, url: withToken };
      }
      exposeTrace.push(
        `${(i + 1) * (tickMs / 1000)}s: ${st ? `${all.length} url(s)` : "no /status response"}` +
        `${st ? ` [${all.map((u) => u.kind ?? "?").join(",") || "none"}]` : ""}` +
        (exposedUrl ? ` → ${exposedUrl.kind}` : ""),
      );
      if (exposedUrl) break;
    }
  }
  // Observation channel (unless the launch itself ran in the PTY, which already
  // carries the output): tail the detached assistant's boot log in a terminal.
  if (!viaCmd) {
    const watch = await openLogWatcher(ctx, lock.runDir ?? null);
    if (watch && "sessionId" in watch) viaCmd = { sessionId: watch.sessionId };
    else if (watch && "error" in watch) cmdError = watch.error;
  }

  lastLaunch = {
    ...(viaCmd ? { cmdSessionId: viaCmd.sessionId } : {}),
    port: lock.port,
    at: new Date().toISOString(),
  };
  // The assistant is just another service port: register it so the Ports tab lists it
  // and its expose panel (mode/tunnel/auth/params) is one click away. Each launch gets a
  // new port, so drop the previous one first — otherwise every restart left another
  // dead "external process" row behind (the operator saw five stale rows for one assistant).
  if (lastLaunch?.port && lastLaunch.port !== lock.port) unenrollAssistantPort(lastLaunch.port);
  // Also drop any other assistant port this process knows about: each launch gets a fresh
  // port, and the previous one must not stay enrolled as a dead "external process" row.
  try {
    const reg = (globalThis as unknown as { __piStPortTokens?: Map<number, string> }).__piStPortTokens;
    if (reg) for (const p of [...reg.keys()]) if (p !== lock.port) { unenrollAssistantPort(p); reg.delete(p); }
  } catch { /* best effort */ }
  enrollAssistantPort(lock.port, (await assistantTokenAsync(lock)) ?? assistantToken(lock), resolveSelfPort(settings));
  const okResp = await respond(launched.runner, lock, false, exposedUrl);
  // Expose did not produce a public URL inside the bounded wait: carry the trace
  // and the boot log tail so the browser can show WHY (provider rate limit, missing
  // token, download failure) instead of leaving the spinner as the last word.
  const exposeDetail = opts.exposeMode && !exposedUrl
    ? { mode: opts.exposeMode, timedOut: true, waitedSec: exposeTrace.length * 3, trace: exposeTrace, lastStatus: exposeLastStatus ?? null, logPath: lock.runDir ? join(lock.runDir, "boot.log") : null, logTail: readLogTailSync(lock.runDir ?? null, 40) }
    : undefined;
  if (!viaCmd) {
    if (!cmdError && !exposeDetail) return okResp;
    // Keep the reason the PTY channel was skipped: otherwise the panel shows a
    // successful launch with no terminal button and nobody can tell why.
    try {
      const body = await okResp.json();
      return jsonResponse({ ...body, ...(cmdError ? { cmdError } : {}), ...(exposeDetail ? { expose: exposeDetail } : {}) });
    } catch { return okResp; }
  }
  // Attach the terminal session id to the success body so the panel can always
  // offer "view details", not only on slow starts.
  try {
    const body = await okResp.json();
    return jsonResponse({ ...body, cmdSessionId: viaCmd.sessionId, runner: launched.runner, ...(cmdError ? { cmdError } : {}), ...(exposeDetail ? { expose: exposeDetail } : {}) });
  } catch { return okResp; }
}

/** A run dir created after `sinceMs` whose assistant already publishes its management
 *  port (.assistant-port is written before the lock, straight after the HTTP server
 *  binds) — a secondary ready signal for the window where lock.json lands late
 *  (expose handshake still running, slow copy, watch events lost). */
function readFreshAssistantFromRunDir(dir: string, sinceMs: number): { port: number; runDir: string } | null {
  try {
    const runs = readdirSync(dir).filter((f) => f.startsWith("run-")).sort().reverse();
    for (const name of runs) {
      const rd = join(dir, name);
      let mtimeMs = 0;
      try { mtimeMs = statSync(rd).mtimeMs; } catch { continue; }
      if (mtimeMs <= sinceMs) continue; // a run dir older than this launch is not ours
      try {
        const port = Number(readFileSync(join(rd, ".assistant-port"), "utf8").trim());
        if (Number.isInteger(port) && port > 0 && port <= 65535) return { port, runDir: rd };
      } catch { /* this run has not bound its port yet */ }
    }
  } catch { /* dir missing */ }
  return null;
}

/** Ready wait: fs.watch on lock.json (event-driven, no polling) + a one-shot timeout.
 *  prevLockMtime ignores stale locks; `sinceMs` (the launch click time) gates the
 *  run-dir fallback so a fresh run's live management port also resolves the wait —
 *  field logs show the lock can land many seconds after the assistant is actually
 *  usable, and the old wait answered "still starting" for a live assistant. */
export function defaultWaitForReady(prevLockMtime: number, timeoutMs = 20000, sinceMs = prevLockMtime): Promise<LockShape | null> {
  return new Promise((resolve) => {
    let settled = false;
    const dir = svcAssistDir();
    let watcher: ReturnType<typeof watch> | null = null;
    // `let` + guarded clear: the raced-fast case (first check() resolves at once)
    // runs before the timeout below is scheduled — a plain const would throw.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (v: LockShape | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try { watcher?.close(); } catch { /* already closed */ }
      resolve(v);
    };
    const check = () => {
      try {
        const p = join(dir, "lock.json");
        const st = statSync(p);
        if (st.mtimeMs > prevLockMtime) {
          const lock = readLock();
          if (lock && lock.port && lock.runDir) { finish(lock); return; }
        }
      } catch { /* not there yet */ }
      const fresh = readFreshAssistantFromRunDir(dir, sinceMs);
      if (fresh) finish({ port: fresh.port, runDir: fresh.runDir });
    };
    // Watcher BEFORE the first check: the raced-fast path (first check() already
    // resolves) must not leave a freshly-opened watcher behind it — that handle
    // would keep the event loop alive forever (test run never exited).
    try {
      watcher = watch(dir, (_ev, file) => { if (!file || String(file) === "lock.json" || String(file).startsWith("run-")) check(); });
    } catch { /* dir missing — timeout path still works */ }
    check(); // raced-fast case: lock already fresh
    // Final read before giving up: fs.watch delivers nothing on some filesystems
    // (overlayfs in containers, network mounts), and the assistant may well be ready
    // while the event never arrived — the timeout must not fail a live assistant.
    timer = setTimeout(() => { check(); finish(null); }, timeoutMs);
  });
}

/** Upgrade-semantics fingerprint of an upgrade.json (plan/target/service/parent/commands/
 *  verify — core-injected meta fields excluded). Null when unreadable. */
/** Test seam: the fingerprint is module-private; tests import this wrapper. */
export function configFingerprintForTest(p: string): string | null {
  return configFingerprint(p);
}

function configFingerprint(cfgPath: string | undefined | null): string | null {
  try {
    const c = JSON.parse(readFileSync(String(cfgPath), "utf8")) as Record<string, any>;
    return JSON.stringify({
      plan: c?.plan ?? null,
      target: c?.upgrade?.target ?? null,
      service: c?.service ?? null,
      parent: c?.parent ?? null,
      preCommands: c?.upgrade?.preCommands ?? null,
      rollbackCommands: c?.upgrade?.rollbackCommands ?? null,
      verify: c?.upgrade?.verify ?? null,
    });
  } catch {
    return null;
  }
}

/** Same upgrade semantics for the idempotent reopen: prefer the resolved
 *  copy's _meta.resolvedFrom (byte-level fingerprints always differ —
 *  loadConfig materializes defaults into the copy); fall back to the
 *  field-level fingerprint for copies without provenance. */
function sameUpgradeSemantics(existingCopyPath: string | undefined | null, activeConfig: string): boolean {
  try {
    const copy = JSON.parse(readFileSync(String(existingCopyPath), "utf8")) as { _meta?: { resolvedFrom?: string } };
    const from = copy?._meta?.resolvedFrom;
    if (from && String(from).toLowerCase() === String(activeConfig).toLowerCase()) return true;
  } catch { /* unreadable copy → fingerprint compare */ }
  const fpExisting = configFingerprint(existingCopyPath);
  return fpExisting !== null && fpExisting === configFingerprint(activeConfig);
}

/** Candidate probing: GET / per candidate with a 2.5s timeout (the page itself has no token gate — enough for reachability);
 * the URLs returned to the frontend popup MUST carry ?tk= — the status page stores the token
 * in sessionStorage from it; without it the in-window confirm hits POST /upgrade 401 bad token. */
async function defaultProbeCandidates(port: number, tk: string | null, browserHost: string | null): Promise<UrlCandidate[]> {
  const hosts = buildCandidateHosts(browserHost);
  const results = await Promise.all(hosts.map(async ({ host, source }) => {
    const probeUrl = `http://${host}:${port}/`;
    let reachable = false;
    try {
      const res = await fetch(probeUrl, { signal: AbortSignal.timeout(2500) });
      reachable = res.status >= 200 && res.status < 500;
    } catch { /* unreachable */ }
    const shown = `http://${host}:${port}/${tk ? `?tk=${tk}` : ""}`;
    return { url: shown, reachable, source };
  }));
  return rankUrls(results);
}

export function readLock(): LockShape | null {
  try {
    return JSON.parse(readFileSync(join(svcAssistDir(), "lock.json"), "utf8")) as LockShape;
  } catch {
    return null;
  }
}

/** Async variant of readLock — hot-path polling routes use this. */
export async function readLockAsync(): Promise<LockShape | null> {
  try {
    return JSON.parse(await readFile(join(svcAssistDir(), "lock.json"), "utf8")) as LockShape;
  } catch {
    return null;
  }
}

/** An ownerless lock older than this is garbage. */
export const LOCK_STALE_MS = 10 * 60_000;
/** Grace before a dead-pid lock is cleared: the st core hands off between
 *  processes (prefetch → assistant) and the next owner may not have rewritten
 *  the lock yet. */
export const LOCK_DEAD_GRACE_MS = 60_000;

export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = the process exists but belongs to someone else: still alive.
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Why a lock file may be cleared before a launch, or null when it must be kept.
 *  The st core refuses to start while ANY lock exists, so one leftover lock from
 *  a crashed run blocked every future launch forever (a lock without a port was
 *  never cleared: the /launch cleanup only handled once-live assistants).
 *  A LIVE pid is never cleared — a slow prefetch legitimately holds the lock for
 *  many minutes; only a really gone owner or an ancient ownerless lock is. */
export function staleLockReason(
  lock: LockShape | null,
  opts: { now?: number; mtimeMs?: number; pidAlive?: (pid: number) => boolean } = {},
): string | null {
  if (!lock) return null;
  const now = opts.now ?? Date.now();
  const mtime = Number(opts.mtimeMs);
  const ts = Date.parse(String(lock.ts ?? ""));
  const age = now - (Number.isFinite(mtime) ? mtime : Number.isFinite(ts) ? ts : now);
  const ageText = age >= 60_000 ? `${Math.round(age / 60_000)} min` : `${Math.max(0, Math.round(age / 1000))}s`;
  const pid = Number(lock.pid);
  if (Number.isInteger(pid) && pid > 0) {
    const alive = (opts.pidAlive ?? pidIsAlive)(pid);
    if (!alive && age > LOCK_DEAD_GRACE_MS) return `owner pid ${pid} is gone (lock ${ageText} old)`;
    return null;
  }
  if (age > LOCK_STALE_MS) return `no owner pid and lock is ${ageText} old`;
  return null;
}

/** Is the lock's assistant still running? Used to avoid re-opening a boot-log watcher on a
 *  leftover lock of a stopped assistant. EPERM counts as alive (pid exists, other owner);
 *  a lock without a pid cannot be judged, so it passes. */
function lockAssistantAlive(lock: LockShape | null): boolean {
  if (!lock?.pid) return true;
  try {
    process.kill(lock.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function readLastReport(): Record<string, unknown> | null {
  try {
    const histDir = join(svcAssistDir(), "history");
    const files = readdirSync(histDir).filter((f) => f.endsWith(".json")).sort().reverse();
    if (!files[0]) return null;
    return JSON.parse(readFileSync(join(histDir, files[0]), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Async variant of readLastReport — hot-path routes use this. */
export async function readLastReportAsync(): Promise<Record<string, unknown> | null> {
  try {
    const histDir = join(svcAssistDir(), "history");
    const files = (await readdir(histDir)).filter((f) => f.endsWith(".json")).sort().reverse();
    if (!files[0]) return null;
    return JSON.parse(await readFile(join(histDir, files[0]), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The plan of a generated assistant config (restart-service, stop-service, ...).
 *  Absent/invalid plan keeps the legacy "upgrade" semantics. */
function readPlanFromConfigFile(file: string | null | undefined): string | null {
  if (!file) return null;
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { plan?: string };
    return typeof j?.plan === "string" && j.plan ? j.plan : "upgrade";
  } catch { return null; }
}

/** Plan of the assistant recorded in the lock (the run-dir config copy keeps it). */
function readLockPlan(lock: LockShape | null): string | null {
  if (!lock) return null;
  const runCfg = lock.runDir ? join(lock.runDir, "upgrade.json") : null;
  return readPlanFromConfigFile(runCfg ?? lock.configPath);
}

function assistantToken(lock: LockShape): string | null {
  if (!lock.runDir || !lock.port) return null;
  try {
    return readFileSync(join(lock.runDir, ".assistant-token"), "utf8").trim();
  } catch {
    return null;
  }
}

/** Async variant of assistantToken — hot-path routes use this. */
async function assistantTokenAsync(lock: LockShape): Promise<string | null> {
  if (!lock.runDir || !lock.port) return null;
  try {
    return (await readFile(join(lock.runDir, ".assistant-token"), "utf8")).trim();
  } catch {
    return null;
  }
}

/** Live assistant (the isolated orchestrator copy) HTTP request: token/port from lock + runDir. */
export async function liveRequest(
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; json: unknown } | null> {
  const lock = await readLockAsync();
  const token = lock ? await assistantTokenAsync(lock) : null;
  if (!token || !lock?.port) return null;
  // leftover-lock fast skip: a dead pid means the port is not ours anymore —
  // skip the fetch instead of burning a socket wait on it (EPERM still counts
  // as alive: the process exists but is owned by another user)
  if (lock.pid) {
    try {
      process.kill(lock.pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "EPERM") return null;
    }
  }
  try {
    const res = await fetch(`http://127.0.0.1:${lock.port}${apiPath}`, {
      method,
      headers: { "X-Assistant-Token": token, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(8000),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  } catch {
    return null;
  }
}

/** Live SSE passthrough: returns the upstream Response (streaming body) or null (no live run). */
export async function liveEventsStream(): Promise<Response | null> {
  const lock = await readLockAsync();
  const token = lock ? await assistantTokenAsync(lock) : null;
  if (!token || !lock?.port) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${lock.port}/events?tk=${encodeURIComponent(token)}`, {
      headers: { Accept: "text/event-stream" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok || !res.body) return null;
    return new Response(res.body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" },
    });
  } catch {
    return null;
  }
}

// ============================================================================
// st subprocess executor (replaceable for unit tests)
// ============================================================================

export type SpawnRunner = (
  stCli: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

let spawnRunner: SpawnRunner = defaultRunner;

/** Bare names of system tools this extension spawns by hardcoded literals at
 *  probe/persist call sites ("systemctl", "ps", "bash", "lsof" and the win32
 *  natives). These are code constants — NOT operator input — so they may be
 *  resolved through PATH; the resolved path gets the same regular-file
 *  verification as an operator-configured st CLI. Any bare name outside this
 *  set stays rejected, preserving the "never spawn the raw config value"
 *  invariant for updater-settings / AITI_ST_CLI values. Positive resolutions
 *  are cached (a tool's PATH location is stable for the process lifetime);
 *  misses retry so a PATH that gains the tool later still works. */
const SYSTEM_CMD_NAMES = new Set(["systemctl", "bash", "ps", "lsof", "powershell.exe", "net.exe", "where.exe"]);
const systemCmdCache = new Map<string, string>();

export function resolveSystemCmd(name: string): string | null {
  const cached = systemCmdCache.get(name);
  if (cached) return cached;
  if (!SYSTEM_CMD_NAMES.has(name)) return null; // bare non-system name → guard rejects below
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const cand = join(dir, name);
    try {
      if (statSync(cand).isFile()) { systemCmdCache.set(name, cand); return cand; }
    } catch { /* next dir */ }
  }
  return null;
}

export function defaultRunner(stCli: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // Two command kinds reach this runner: the st CLI — operator config
    // (updater-settings file / AITI_ST_CLI env / auto-discovery), only ever
    // spawned as a verified regular file at an absolute path, never the raw
    // config value — and hardcoded system tools passed by bare name, resolved
    // via resolveSystemCmd. Everything else (relative config values etc.) is
    // rejected with the same guard error as before.
    const cmd = isAbsolute(stCli) ? stCli : resolveSystemCmd(stCli);
    if (!cmd) return resolve({ code: 1, stdout: "", stderr: `st cli path is not absolute: ${stCli}` });
    try {
      if (!statSync(cmd).isFile()) return resolve({ code: 1, stdout: "", stderr: `st cli is not a regular file: ${cmd}` });
    } catch {
      return resolve({ code: 1, stdout: "", stderr: `st cli not found: ${cmd}` });
    }
    // JS entry (dist/cli.js): exec via node — the file carries a shebang but
    // local checkouts are usually NOT +x (published bin shims are)
    const isJs = /\.(js|mjs|cjs)$/.test(cmd);
    const [exe, argv] = isJs ? [process.execPath, [cmd, ...args]] : [cmd, args];
    execFile(exe, argv, { encoding: "utf8", timeout: 120000, windowsHide: true }, (err, stdout, stderr) => {
      const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
      resolve({ code, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

/** Inject a fake st for unit tests. */
export function setSpawnRunner(r: SpawnRunner): void {
  spawnRunner = r;
}

// ---- Service-manager selection (register preflight/matrix + consistency) ----
//
// The runtime's resolveManager hard-fails on an explicitly requested manager
// that is unavailable, and silently walks the platform chain when the config
// carries none. This layer pins the choice explicitly:
//   1. incumbent (port-occupier fingerprint) — same service ⇒ same manager
//   2. persisted explicit preference (updater-settings.json serviceManager)
//   3. "auto" — no service.manager in the config; the runtime chain decides
// sc/schtasks console output is UTF-16LE-mixed: probes go through PowerShell
// /CIM or exit codes, never raw text parsing.

const MANAGER_ID_ALLOWLIST: string[] = ["auto", "manual", "win-task", "win-service", "win-svchost", "unitup", "systemd", "launchd"];

/** Service PathName / exec line → manager fingerprint. "foreign" = a managed
 *  binary this protocol doesn't know; null = nothing to fingerprint. */
export function managerFromPathName(pathName: string): "nssm" | "win-svchost" | "foreign" | null {
  const s = String(pathName || "");
  if (!s) return null;
  if (/nssm/i.test(s)) return "nssm";
  if (/svc-host/i.test(s)) return "win-svchost";
  return "foreign";
}

/** Admin-token probe via `net session` (exit-code only — locale-proof:
 *  0 = elevated, anything else = access denied). */
export async function isAdminToken(run: SpawnRunner): Promise<boolean> {
  try {
    const r = await run("net.exe", ["session"]);
    return r.code === 0;
  } catch {
    return false;
  }
}

/** nssm resolvable WITHOUT the runtime download chain: PATH (`where`) or the
 *  st assistant cache dir (~/.svc-assistant/bin/nssm.exe). Download-only
 *  availability reports false — the matrix never offers unusable choices. */
export async function nssmLocallyResolvable(run: SpawnRunner, home?: string): Promise<boolean> {
  try {
    const w = await run("where.exe", ["nssm.exe"]);
    if (w.code === 0 && String(w.stdout || "").trim()) return true;
  } catch { /* fall through */ }
  try {
    const base = process.env.SERVICE_TUNNELS_ASSISTANT_DIR || (home ? join(home, ".svc-assistant") : "");
    if (base && existsSync(join(base, "bin", "nssm.exe"))) return true;
  } catch { /* fall through */ }
  return false;
}

/** True when the st runtime ships the win-svchost plugin: the plugin file sits
 *  beside win-service.js in the runtime dist tree (stCli → <dist>/upgrade/
 *  vendor/lib/plugins/). The capability is the file — no version parsing. */
export function winSvchostProvidedAt(stCli: string, existsFn: (p: string) => boolean = existsSync): boolean {
  if (!stCli) return false;
  const distDir = dirname(stCli); // .../service-tunnels/dist
  return existsFn(join(distDir, "upgrade", "vendor", "lib", "plugins", "win-svchost.js"));
}

export interface ManagerMatrixEntry { id: string; available: boolean; note?: string }

/** Build the preflight manager matrix from probed inputs (pure — test seam). */
export function buildManagerMatrix(inputs: {
  platform: string;
  admin: boolean;
  winSvchostProvided: boolean;
  nssmResolvable: boolean;
}): ManagerMatrixEntry[] {
  if (inputs.platform !== "win32") return [];
  const matrix: ManagerMatrixEntry[] = [
    { id: "auto", available: true, note: "runtime chain decides; same-service re-registration follows the incumbent via fingerprint" },
  ];
  if (inputs.winSvchostProvided && inputs.admin) {
    matrix.push({ id: "win-svchost", available: true, note: "native SCM + svc-host wrapper; needs admin; crash auto-restart; log dir self-healing" });
  }
  matrix.push({ id: "win-task", available: true, note: "scheduled task; no elevation; no crash auto-restart" });
  matrix.push({ id: "win-service", available: inputs.nssmResolvable, note: inputs.nssmResolvable ? "NSSM" : "nssm not found locally — downloaded at execution time (nssm.cc)" });
  return matrix;
}

/** Incumbent manager id for <port>: SCM-owner fingerprint, else the scheduled
 *  task with the target name. null = no incumbent / foreign (never guess). */
export async function incumbentManagerId(
  platform: string,
  port: number,
  run: SpawnRunner,
  opts: { targetName?: string | null; home?: string } = {},
): Promise<string | null> {
  if (platform !== "win32") return null;
  const pid = await probeListenerPid(platform, port, run);
  if (!pid) return null;
  const svc = await winServiceOwnerOf(run, pid);
  if (svc?.pathName) {
    const fp = managerFromPathName(svc.pathName);
    if (fp === "nssm") return "win-service";
    if (fp === "win-svchost") return "win-svchost";
    return null; // foreign binary: don't guess
  }
  if (svc?.name) return null; // SCM service with an unrecognized binary
  if (opts.targetName) {
    try {
      const taskName = String(opts.targetName);
      // Scheduled-task names are generated locally ("piweb-upgrade-assist-<ts>"); anything
      // outside this allowlist is not ours — skip the probe instead of interpolating it into
      // the PowerShell -Command string ('' doubling kept as defense in depth).
      if (!/^[A-Za-z0-9_.-]+$/.test(taskName)) return null;
      const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `if (Get-ScheduledTask -TaskName '${taskName.replace(/'/g, "''")}' -ErrorAction SilentlyContinue) { 'present' } else { 'absent' }`]);
      if (/present/i.test(String(r.stdout || ""))) return "win-task";
    } catch { /* probe failed → no claim */ }
  }
  return null;
}

/** Merge a whitelisted patch into updater-settings.json (atomic replace via
 *  same-volume rename; a fresh file is created when none exists). */
export function mergeSettingsFields(file: string, patch: Record<string, string>): void {
  let cur: Record<string, unknown> = {};
  try { cur = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { /* fresh */ }
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...cur, ...patch }, null, 2));
  renameSync(tmp, file);
}

// ---- Cross-platform port-occupier probing (register-preflight) ----
//
// Linux keeps the original semantics (cgroup → systemd unit → UnitFileState);
// win32 maps the SCM service owning the occupier's pid chain to the same
// response fields; darwin has no supervisor st can drive, so a same-program
// occupier is the same-condition host and anything else is a bare process.

export interface WinServiceOwner {
  name: string;
  state?: string;
  pathName?: string;
}

export interface PreflightProbes {
  /** Command runner (spawnRunner-compatible; the unit-test seam). */
  run: SpawnRunner;
  /** win32: SCM service owning <pid> (or an ancestor); null = bare process. */
  serviceOwner: (pid: number) => Promise<WinServiceOwner | null>;
  /** linux: /proc/<pid>/cgroup content, null when unreadable. */
  cgroupOf?: (pid: number) => string | null;
  /** Process command line (bare-occupier display + darwin match). */
  cmdlineOf?: (pid: number) => Promise<string>;
}

const parseIntSafe = (s: string): number | null => {
  const v = parseInt(String(s || "").trim(), 10);
  return Number.isInteger(v) && v > 0 ? v : null;
};

/** Listener pid on <port>, per platform. Returns null when nothing listens or
 *  the platform probe fails — the caller reports state "free" either way. */
export async function probeListenerPid(platform: string, port: number, run: SpawnRunner): Promise<number | null> {
  // port is config/request-derived: pin it to a real TCP port number before it may appear in
  // any command text below (digits-only after this point).
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  try {
    if (platform === "win32") {
      const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-NetTCPConnection -LocalPort ${p} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`]);
      return parseIntSafe(String(r.stdout || ""));
    }
    if (platform === "darwin") {
      const r = await run("lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"]);
      return parseIntSafe(String(r.stdout || "").split("\n")[0]);
    }
    // linux: ss-based pid lookup (same script the assistant uses)
    const r = await run("bash", ["-c", `ss -tlnp 2>/dev/null | grep ":${p} " | grep -oP 'pid=\\K[0-9]+' | head -1`]);
    return parseIntSafe(String(r.stdout || ""));
  } catch {
    return null;
  }
}

/** win32: SCM service owning <pid>'s ancestor chain, Name/State/PathName.
 *  PathName is the ExecStart equivalent (for NSSM it shows the nssm.exe
 *  command line — the app lives in the registry, so name match alone decides
 *  same-condition). */
export async function winServiceOwnerOf(run: SpawnRunner, pid: number): Promise<WinServiceOwner | null> {
  let out = "";
  try {
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildWinServiceProbeScript(pid, "Name, State, PathName")]);
    out = String(r.stdout || "");
  } catch {
    return null;
  }
  try {
    const j = JSON.parse(out.trim()) as { Name?: string; State?: string; PathName?: string } | Array<{ Name?: string; State?: string; PathName?: string }>;
    const svc = Array.isArray(j) ? j[0] : j;
    if (svc?.Name) return { name: String(svc.Name), state: svc.State ? String(svc.State) : undefined, pathName: svc.PathName ? String(svc.PathName) : undefined };
  } catch { /* no owning service → bare */ }
  return null;
}

/** Per-process command line: Win32_Process.CommandLine (win32) / ps (else). */
export async function processCmdlineOf(platform: string, run: SpawnRunner, pid: number): Promise<string> {
  // pid comes from probe runs: pin it to a positive integer before it may appear in the
  // PowerShell -Command filter string (digits-only after this point).
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return "";
  try {
    if (platform === "win32") {
      const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${p}" | Select-Object -First 1).CommandLine`]);
      return String(r.stdout || "").trim();
    }
    const r = await run("ps", ["-o", "command=", "-p", String(p)]);
    return String(r.stdout || "").trim();
  } catch {
    return "";
  }
}

/** Loose same-program check (path-separator agnostic): the sampled launch's
 *  executable or first argument appears in the occupier's command line. */
export function cmdlineMatchesLaunch(cmdline: string, launch: { cmd: string; args: string[] }): boolean {
  const norm = String(cmdline || "").replace(/\\/g, "/");
  if (!norm) return false;
  const exe = String(launch.cmd || "").replace(/\\/g, "/").split("/").pop() || "";
  if (exe && norm.includes(exe)) return true;
  const arg0 = String(launch.args?.[0] || "").replace(/\\/g, "/").split("/").pop() || "";
  return !!(arg0 && norm.includes(arg0));
}

/** Service PathName → executable path (quote-aware; NSSM PathName may carry
 *  trailing service arguments: `"D:\\apps\\nssm.exe" svc` or bare). */
export function extractExecutablePath(pathName: string): string {
  const s = String(pathName || "").trim();
  if (!s) return "";
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    if (end > 0) return s.slice(1, end);
  }
  const sp = s.indexOf(" ");
  return sp > 0 ? s.slice(0, sp) : s;
}

export type PersistEnvResult =
  | { ok: true; serviceName?: string; unit?: string; updated: string[]; effective: "next-restart" }
  | { ok: false; error: string; hint?: string };

export interface PersistEnvDeps {
  run: SpawnRunner;
  /** win32: SCM owner probe (NSSM detection needs the PathName). */
  serviceOwner: (pid: number) => Promise<WinServiceOwner | null>;
  /** linux fs seam for the systemd drop-in (unit-testable). */
  ensureDir?: (dir: string) => void;
  writeText?: (path: string, data: string) => void;
}

/** Persist env pairs into the hosting service WITHOUT stopping it — the panel
 *  itself lives in that service, and a stop-mid-apply that fails to come back
 *  locks the operator out. Everything else on the page takes effect in real
 *  time; this only guarantees the NEXT restart carries the change:
 *  - win32/NSSM: read-modify-write AppEnvironmentExtra (registry-backed; NSSM
 *    reads it at service start). Other pairs are preserved verbatim.
 *  - linux/systemd: drop-in override.conf + daemon-reload (reload never
 *    touches the running process; drop-ins win over the unit file).
 *  - native SCM / darwin / bare: not supported → honest error with hint. */
export async function persistServiceEnv(
  platform: string,
  form: SelfRunForm | null,
  pid: number,
  env: Record<string, string>,
  deps: PersistEnvDeps,
): Promise<PersistEnvResult> {
  if (platform === "win32") {
    if (form?.kind !== "windows-service" || !form.serviceName) {
      return { ok: false, error: "not running under an SCM service", hint: "bare process: put PI_WEB_EXPOSE into the start script instead" };
    }
    const owner = await deps.serviceOwner(pid);
    const exe = extractExecutablePath(owner?.pathName || "");
    const isNssm = /nssm/i.test(exe.split("/").pop() || "");
    if (!exe || !isNssm) {
      return { ok: false, error: `native SCM service (no per-service env)`, hint: "use the assistant re-register flow to change its environment" };
    }
    const cur = await deps.run(exe, ["get", form.serviceName, "AppEnvironmentExtra"]);
    const lines = String(cur.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes("="));
    const map = new Map(lines.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const updated: string[] = [];
    for (const [k, v] of Object.entries(env)) {
      map.set(k, String(v));
      updated.push(k);
    }
    const pairs = [...map.entries()].map(([k, v]) => `${k}=${v}`);
    const set = await deps.run(exe, ["set", form.serviceName, "AppEnvironmentExtra", ...pairs]);
    if (set.code !== 0) {
      return { ok: false, error: `nssm set failed: ${(set.stderr || set.stdout || "exit " + set.code).trim().slice(0, 200)}` };
    }
    return { ok: true, serviceName: form.serviceName, updated, effective: "next-restart" };
  }

  if (platform === "linux") {
    if (form?.kind !== "systemd" || !form.serviceName) {
      return { ok: false, error: "not running under a systemd unit", hint: "bare process: put PI_WEB_EXPOSE into the start script instead" };
    }
    const unit = form.serviceName;
    const dropInDir = `/etc/systemd/system/${unit}.d`;
    // systemd double-quoted value: escape backslashes first, then quotes (escaping quotes
    // alone lets a value's own \" survive as an unescaped quote)
    const lines = Object.entries(env).map(([k, v]) => `Environment="${k}=${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    try {
      (deps.ensureDir ?? ((d: string) => mkdirSync(d, { recursive: true })))(dropInDir);
      (deps.writeText ?? ((p: string, data: string) => writeFileSync(p, data, "utf8")))(join(dropInDir, "aiti-override.conf"), `[Service]\n${lines.join("\n")}\n`);
    } catch (e) {
      return { ok: false, error: `drop-in write failed: ${String((e as Error).message).slice(0, 160)}` };
    }
    const rl = await deps.run("systemctl", ["daemon-reload"]);
    if (rl.code !== 0) {
      return { ok: false, error: `daemon-reload failed: ${(rl.stderr || rl.stdout || "exit " + rl.code).trim().slice(0, 200)}` };
    }
    return { ok: true, unit, updated: Object.keys(env), effective: "next-restart" };
  }

  return { ok: false, error: `persist-env is not supported on ${platform}`, hint: "bare process: put PI_WEB_EXPOSE into the start script instead" };
}

/** Decide the preflight fields from the port occupier's supervisor. Returns
 *  the occupier/state subset the route merges into its response:
 *  state, occupierPid, occupierUnit, occupierUnitFile, occupierActive,
 *  occupierExecStart, matchesCurrent. */
export async function probeRegisterPreflight(
  platform: string,
  port: number,
  launch: { cmd: string; args: string[]; cwd: string },
  targetName: string | null,
  probes: PreflightProbes,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const pid = await probeListenerPid(platform, port, probes.run);
  if (!pid) { out.state = "free"; return out; }
  out.occupierPid = pid;

  if (platform === "win32") {
    const svc = await probes.serviceOwner(pid);
    if (!svc?.name) {
      // a plain bare process: nothing will restart it behind our back
      const cmdline = probes.cmdlineOf ? await probes.cmdlineOf(pid) : "";
      out.occupierUnit = null;
      out.occupierExecStart = String(cmdline || "").slice(0, 200);
      out.state = "bare";
      return out;
    }
    out.occupierUnit = svc.name;
    out.occupierUnitFile = null;
    out.occupierActive = svc.state || null;
    const cmdline = svc.pathName || (probes.cmdlineOf ? await probes.cmdlineOf(pid) : "");
    out.occupierExecStart = String(cmdline || "").slice(0, 200);
    // SCM names are unique system-wide, so the name match alone is the
    // same-condition check (a same-named service IS the same registration)
    const nameMatch = !targetName || svc.name.toLowerCase() === String(targetName).toLowerCase();
    out.matchesCurrent = nameMatch;
    out.state = nameMatch ? "self-managed" : "conflict";
    return out;
  }

  if (platform === "darwin") {
    const cmdline = probes.cmdlineOf ? await probes.cmdlineOf(pid) : "";
    out.occupierUnit = null;
    out.occupierExecStart = String(cmdline || "").slice(0, 200);
    // no supervisor st can drive on darwin: an occupier running the same
    // program is the same-condition host; anything else is a bare process
    // (nothing will restart it — safe to stop-and-take-over)
    const matches = !!cmdline && cmdlineMatchesLaunch(cmdline, launch);
    out.matchesCurrent = matches;
    out.state = matches ? "self-managed" : "bare";
    return out;
  }

  // linux: cgroup → systemd unit → persistent? (UnitFileState non-empty)
  let unit: string | null = null;
  try {
    unit = systemdUnitFromCgroup((probes.cgroupOf ? probes.cgroupOf(pid) : null) ?? "");
  } catch { /* gone */ }
  out.occupierUnit = unit;
  if (!unit) { out.state = "bare"; return out; }

  const show = await probes.run("systemctl", ["show", unit, "--property=UnitFileState,FragmentPath,ExecStart,ActiveState", "--no-pager"]);
  const txt = String(show.stdout || "");
  const ufs = txt.match(/UnitFileState=(\S+)/);
  const frag = (txt.match(/FragmentPath=(\S+)/) || [])[1] || null;
  const active = (txt.match(/ActiveState=(\S+)/) || [])[1] || null;
  const execStart = ((txt.match(/ExecStart={2}([^\n]*)/) || [])[1] || "").trim();
  out.occupierUnitFile = frag;
  out.occupierActive = active;
  if (!ufs) { out.occupierUnit = null; out.state = "bare"; return out; } // transient → bare

  // same-condition check: unit name matches target AND the unit's cwd/cmd
  // fragment matches the sampled launch (loose: first path segment + cwd)
  const unitBase = unit.replace(/\.service$/, "");
  const nameMatch = !targetName || unitBase === targetName;
  const fragMatchesLaunch = !!(frag && launch.cwd && (frag.includes(launch.cwd.split("/").slice(-2).join("/")) || frag.includes(unitBase)));
  const launchPathMatches = Array.isArray(launch.args) && launch.args[0] && String(execStart).includes(String(launch.args[0]).split("/").slice(-3).join("/").split("/")[0] || "pi-web");
  out.matchesCurrent = nameMatch && (fragMatchesLaunch || launchPathMatches);
  out.state = nameMatch ? "self-managed" : "conflict";
  out.occupierExecStart = execStart.slice(0, 200);
  return out;
}

function stResponse(r: { code: number; stdout: string; stderr: string }, json = true): Response {
  const raw = (r.stdout || r.stderr || "").trim();
  if (json) {
    try {
      return jsonResponse(JSON.parse(raw || "{}"), r.code === 0 ? 200 : 500);
    } catch {
      return jsonResponse({ code: r.code, raw: raw.slice(0, 800) }, r.code === 0 ? 200 : 500);
    }
  }
  return jsonResponse({ code: r.code, output: raw.slice(0, 2000) }, r.code === 0 ? 200 : 500);
}

function jsonResponse(v: unknown, status = 200): Response {
  return new Response(JSON.stringify(v, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// ============================================================================
// status snapshot cache: single-flight + TTL
// ============================================================================
// The status route falls back to spawning up to two st CLI child processes per
// miss (~0.5s of CPU each). Polling tabs fire it every few seconds and two
// instances double that — cache the computed snapshot briefly and share one
// in-flight computation across concurrent hits instead of re-spawning per hit.
type StatusSnapshot = { status: number; body: Record<string, unknown> };
const STATUS_CACHE_TTL_MS = 5000;
let statusCache: { at: number; promise: Promise<StatusSnapshot> } | null = null;

/** Test seam: clear the cache so route-level tests stay independent. */
export function resetStatusCacheForTest(): void {
  statusCache = null;
}

async function computeStatusSnapshot(ctx?: ExtServerContext): Promise<StatusSnapshot> {
  const live = await liveRequest("GET", "/status");
  if (live && live.status === 200) {
    return { status: 200, body: { source: "live", ...(live.json as Record<string, unknown>) } };
  }
  const settings = await resolveSettingsAsync(ctx);
  const rpc = await rpcCaller("upgrade.status", undefined, settings);
  if (rpc?.ok) {
    return { status: 200, body: { source: "daemon", ...(rpc.json as Record<string, unknown>) } };
  }
  if (!settings.stCli) {
    // Honest failure instead of an empty {}: a host whose st CLI was auto-discovered
    // to a non-existent candidate used to render as "up to date" with no version data,
    // which hides the real reason the update button does nothing. An explicitly
    // configured path is trusted to the spawn (its own error lands in `error`).
    return { status: 200, body: { source: "cli", error: "st cli not found", stCli: null } };
  }
  const r = await spawnRunner(settings.stCli, ["upgrade", "status"]);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse((r.stdout || "{}").trim() || "{}") as Record<string, unknown>;
  } catch {
    parsed = { raw: (r.stdout || r.stderr || "").trim().slice(0, 400) };
  }
  if (r.code !== 0 && !parsed.error) parsed.error = (r.stderr || "").trim().slice(0, 300) || `st cli exited ${r.code}`;
  return { status: 200, body: { source: "cli", ...parsed } };
}

/** Shared status snapshot: TTL-bounded cache + single in-flight computation. */
function statusSnapshotShared(ctx?: ExtServerContext): Promise<StatusSnapshot> {
  const now = Date.now();
  if (!statusCache || now - statusCache.at > STATUS_CACHE_TTL_MS) {
    const p = computeStatusSnapshot(ctx);
    statusCache = { at: now, promise: p };
    // a failed computation must not poison the cache: drop it so the next hit retries
    p.catch(() => {
      if (statusCache?.promise === p) statusCache = null;
    });
  }
  return statusCache.promise;
}

// ============================================================================
// st daemon RPC bridge (§11.2 third consumer surface: daemon-first, CLI fallback on miss)
// ============================================================================

export type RpcCaller = (
  method: string,
  params?: unknown,
  settings?: UpdaterSettings,
) => Promise<{ ok: boolean; json: unknown } | null>;

let rpcCaller: RpcCaller = defaultRpcCaller;

/** Default bridge: spawn `st daemon call <method> --params <json>` (daemon unreachable → null).
 * settings are passed in by the route layer (resolveSettings reads updater-settings.json
 * via ctx.configDir — without ctx only env/defaults apply and the file is silently missed). */
async function defaultRpcCaller(
  method: string,
  params?: unknown,
  settings?: UpdaterSettings,
): Promise<{ ok: boolean; json: unknown } | null> {
  const s = settings ?? resolveSettings();
  const args = ["daemon", "call", method];
  if (params !== undefined) args.push("--params", JSON.stringify(params));
  const r = await spawnRunner(s.stCli, args);
  if (r.code !== 0) return null;
  try {
    const json: unknown = JSON.parse((r.stdout || "").trim() || "null");
    // daemon unreachable → null; an {error}-shaped result counts as a miss (caller falls back to the CLI)
    if (json === null || typeof json !== "object") return null;
    if ("error" in (json as Record<string, unknown>)) return null;
    return { ok: true, json };
  } catch {
    return null;
  }
}

/** Inject a fake RPC bridge for unit tests. */
export function setRpcCaller(r: RpcCaller): void {
  rpcCaller = r;
}

/** Restore the default bridge (spawn st daemon call) for unit tests. */
export function resetRpcCaller(): void {
  rpcCaller = defaultRpcCaller;
}

// ============================================================================
// Version compare: git fetch (read-only) + rev-list count (injectable runner for unit tests)
// ============================================================================

export type GitRunner = (cwd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
let gitRunner: GitRunner = defaultGitRunner;
function defaultGitRunner(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { encoding: "utf8", timeout: 60000, cwd, windowsHide: true }, (err, stdout, stderr) => {
      const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
      resolve({ code, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}
/** Inject a fake git for unit tests. */
export function setGitRunner(r: GitRunner): void { gitRunner = r; }

export async function gitCompare(gitDir: string): Promise<{ behind: number; remoteHead: string; localHead: string } | null> {
  try {
    await gitRunner(gitDir, ["fetch", "origin", "main"]);
    const behind = await gitRunner(gitDir, ["rev-list", "--count", "main..origin/main"]);
    const head = await gitRunner(gitDir, ["log", "-1", "--format=%h %s", "origin/main"]);
    const local = await gitRunner(gitDir, ["log", "-1", "--format=%h %s", "main"]);
    if (behind.code !== 0) return null;
    return {
      behind: parseInt((behind.stdout || "0").trim(), 10) || 0,
      remoteHead: (head.stdout || "").trim(),
      localHead: (local.stdout || "").trim(),
    };
  } catch {
    return null;
  }
}

function pathJoin2(...parts: string[]): string {
  return parts.filter(Boolean).join("/").replace(/\/+/g, "/");
}
void pathJoin2;

/** Ask the HOST what it thinks about the app version.
 *
 *  The host already exposes /api/app-update (the footer pill uses it) with the installed
 *  version read at runtime and the registry resolved from the same env precedence. Keeping
 *  a second implementation here meant one page could show "update available" while its own
 *  footer said "up to date" — the two were comparing different versions against different
 *  registries. One source of truth: this. Returns null when the host cannot answer (old
 *  host / not configured), so the caller falls back to its own query. */
/** Test hook: replace the host query (default: real HTTP to 127.0.0.1:<port>). */
let hostAppUpdateFn: (() => Promise<Record<string, unknown> | null>) | null = null;
export function setHostAppUpdateFn(fn: (() => Promise<Record<string, unknown> | null>) | null): void {
  hostAppUpdateFn = fn;
}

async function hostAppUpdate(settings?: UpdaterSettings): Promise<Record<string, unknown> | null> {
  if (hostAppUpdateFn) return await hostAppUpdateFn();
  // The HOST we belong to. Never a hardcoded production port, and never a guess from the
  // run-record directory (a dev box has records for both instances): the settings that
  // bring us here always know their own port (piWebPort / resolved self port).
  const p = settings ? resolveSelfPort(settings) : Number(process.env.PORT) || 20341;
  try {
    // basePath matters: an instance served under /dev answers /dev/api/app-update only, so a
  // root-relative call 404s and the panel silently lost its version state.
  const base = (process.env.PI_WEB_BASE_PATH || "").replace(/\/$/, "");
  const res = await fetch(`http://127.0.0.1:${p}${base}/api/app-update`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { currentVersion?: string; latestVersion?: string; updateAvailable?: boolean };
    if (!j || !j.currentVersion || !j.latestVersion) return null;
    return {
      pkgName: "@aiti-ai/pi-web",
      current: j.currentVersion,
      latest: j.latestVersion,
      upToDate: j.updateAvailable !== true,
      error: null,
      source: "host",
    };
  } catch {
    return null;
  }
}

/** App version state — ONE implementation, and it is the host's.
 *
 *  `GET /api/app-update` already answers this for the footer pill: it reads the installed
 *  package.json at runtime and resolves the registry from the documented env precedence.
 *  This extension used to run its own `npm view` next to it, so one page could show
 *  "update available" in the panel and "up to date" in its own footer (different version,
 *  different registry). There is no second query any more.
 *
 *  Returns null when the host cannot answer (very old host, offline) — callers render
 *  "unknown" rather than a guessed answer. */
export async function npmVersionCheck(settings?: UpdaterSettings): Promise<Record<string, unknown> | null> {
  return await hostAppUpdate(settings);
}

// ============================================================================
// Two-phase upgrade (prefetch -> commit) helpers
// ============================================================================
//
// Phase A (`pi-web update --download`) runs while the server keeps serving and
// is intentionally independent of the assistant: the panel starts it through
// `st upgrade prefetch`, which runs the config's prefetchCommands detached and
// reports progress through ~/.svc-assistant/prefetch.json.

type PiWebUpdateStatus = {
  channel?: string;
  state?: {
    status?: string;
    version?: string;
    fromVersion?: string;
    cliPath?: string | null;
    stagedAppDir?: string;
    stagedSrc?: string;
    stagedBytes?: number;
    durationMs?: number;
  } | null;
  stagedReady?: boolean;
};

function piWebBinPath(settings: UpdaterSettings): string | null {
  const dir = settings.pkgDir || "";
  if (!dir) return null;
  const bin = join(dir, "bin", "pi-web.js");
  return existsSync(bin) ? bin : null;
}

/** `pi-web update --prefetch-status --json` from the running install. */
async function readUpdateStatus(settings: UpdaterSettings): Promise<PiWebUpdateStatus | null> {
  const bin = piWebBinPath(settings);
  if (!bin) return null;
  const r = await spawnRunner(process.execPath, [bin, "update", "--prefetch-status", "--json"]);
  const line = (r.stdout || "").trim().split("\n").filter(Boolean).pop() || "";
  try {
    return JSON.parse(line) as PiWebUpdateStatus;
  } catch {
    return null;
  }
}

/** `st upgrade prefetch status --json` (phase-A progress/state). */
async function readPrefetchStatus(settings: UpdaterSettings): Promise<Record<string, unknown> | null> {
  const r = await spawnRunner(settings.stCli, ["upgrade", "prefetch", "status", "--json"]);
  const line = (r.stdout || "").trim().split("\n").filter(Boolean).pop() || "";
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function prefetchStateFile(): string {
  return join(svcAssistDir(), "prefetch.json");
}

/** The update commands the assistant runs inside the stop window. The staged CLI
 *  snapshot is preferred: after the swap the new tree may predate these flags. */
function upgradeCommandBlocks(settings: UpdaterSettings, status: PiWebUpdateStatus | null) {
  const bin = piWebBinPath(settings);
  const installDir = settings.pkgDir || "";
  const cli = status?.state?.cliPath && existsSync(status.state.cliPath) ? status.state.cliPath : bin;
  if (!cli) return null;
  const node = process.execPath;
  const registry = settings.npmCheck?.registry ? ["--registry", settings.npmCheck.registry] : [];
  // The git channel's build spec: without these the prefetch would stage a tree with
  // the wrong install command / build engine / output dir (and a basePath-less build),
  // which the commit window then swaps in over a working install.
  const buildSpec = [
    ...(settings.installCmd ? ["--install-cmd", settings.installCmd] : []),
    ...(settings.buildCmd ? ["--build", settings.buildCmd] : []),
    ...(settings.distDir ? ["--dist-dir", settings.distDir] : []),
    ...(settings.buildEnv ? ["--build-env", settings.buildEnv] : []),
    ...(settings.updateMode ? ["--mode", settings.updateMode] : []),
    ...(settings.updateRef ? ["--ref", settings.updateRef] : []),
  ];
  return {
    prefetch: { cmd: node, args: [bin, "update", "--download", "--json", ...registry, ...buildSpec] },
    commit: { cmd: node, args: [cli, "update", "--commit", "--pkg-dir", installDir, "--json"] },
    rollback: { cmd: node, args: [cli, "update", "--rollback", "--pkg-dir", installDir, "--json"] },
  };
}

/** This server's own port/hostname from pi-web's run records: the extension
 *  host lives inside the Next server process, and the launcher's run record
 *  keys the server by nextPid. Returns null when nothing matches (then the
 *  caller must NOT blind-guess a port — verify/stop would hit the wrong
 *  server, or worse, roll back a healthy upgrade). */
function resolveSelfRun(): { port: number; hostname: string; launcherPid?: number;
  // Legacy read sites (/plan `runform`, generateUpgradeConfig launcher pid):
  // the builder below never sets these today, so the reads stay undefined.
  form?: SelfRunForm; pid?: number } | null {
  const configured = process.env.PI_CODING_AGENT_DIR;
  const agentDir = configured
    ? (configured.startsWith("~") ? join(homeDir(), configured.slice(1)) : configured)
    : join(homeDir(), ".pi", "agent");
  let entries: string[] = [];
  try { entries = readdirSync(join(agentDir, "pi-web-run")); } catch { return null; }
  for (const f of entries) {
    if (!f.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(agentDir, "pi-web-run", f), "utf8")) as { pid?: number; nextPid?: number; port?: number; hostname?: string };
      if ((r.nextPid === process.pid || r.pid === process.pid) && Number.isInteger(r.port) && r.port > 0) {
        // pid = the launcher; nextPid = the Next.js server this extension host lives in.
        return { port: r.port, hostname: r.hostname || "127.0.0.1", launcherPid: r.pid };
      }
    } catch { /* unreadable record → skip */ }
  }
  return null;
}

/** The port pi-web really serves on, for routes that must target THIS server
 *  (register verify, preflight, assist plans, display): explicit setting
 *  first, then the launcher run record. 20341 stays the last-resort default —
 *  guessing it against a server on another port probed nothing and lied
 *  (preflight reported "free" while the real port was occupied). */
function resolveSelfPort(settings: UpdaterSettings): number {
  return resolveOwnPort(settings)?.port ?? 20341;
}

// ---- Self run-form detection (drives the generated upgrade config) ----

export interface SelfRunForm {
  kind: "windows-service" | "systemd" | "manual";
  /** SCM service name (windows-service) or systemd unit (systemd). */
  serviceName?: string;
}

type SelfFormProbe = () => SelfRunForm | null | Promise<SelfRunForm | null>;
let selfFormProbe: SelfFormProbe | null = null;
let selfFormCache: SelfRunForm | null | undefined;
/** Test hook: override run-form detection (like setSpawnRunner). */
export function setSelfFormProbe(fn: SelfFormProbe | null) { selfFormProbe = fn; selfFormCache = undefined; }

let isSystemCache: boolean | undefined;
/** True when this process runs under the local SYSTEM account. The USERDOMAIN
 *  fast-path covers domain-joined hosts; WORKGROUP machines report the machine
 *  domain instead, so the reliable check is the process SID — S-1-5-18 is the
 *  well-known LocalSystem account. Cached: the answer never changes. */
async function isSystemContext(): Promise<boolean> {
  if (isSystemCache !== undefined) return isSystemCache;
  let result = false;
  if ((process.env.USERDOMAIN || "").toLowerCase() === "nt authority") {
    result = true;
  } else {
    const out = await new Promise<string>((resolve) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { timeout: 10_000, windowsHide: true }, (err, stdout) => resolve(err ? "" : String(stdout || "")));
    });
    result = out.trim() === "S-1-5-18";
  }
  isSystemCache = result;
  return result;
}

/** Windows handoff spawn with SYSTEM repair: the st CLI's own one-shot
 *  scheduled-task handoff fails under service contexts (SYSTEM) — schtasks
 *  /Create with /RL HIGHEST and no /RU cannot map the implicit account — and
 *  the CLI exits leaving run-<ts>/ materialized but never booted. This spawn
 *  captures the CLI output, detects that exact failure and re-creates the same
 *  task with the explicit SYSTEM principal, runs it, then leaves the ready-wait
 *  to the caller. Desktop sessions never enter the repair path (their own
 *  create succeeds). */
async function windowsHandoffSpawn(full: string[]): Promise<{ pid: number; stderr?: string }> {
  const esc = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  let output = "";
  try {
    output = await new Promise<string>((resolve) => {
      const child = spawn(full[0], full.slice(1), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let buf = "";
      const grab = (s: Buffer) => { buf += s.toString("utf8"); };
      child.stdout?.on("data", grab);
      child.stderr?.on("data", grab);
      // No kill on the capture deadline: phase 1 (config parse + file copy + the
      // schtasks create/run/delete chain) can legitimately exceed a minute under
      // Defender scans — killing mid-handoff aborts a launch that would have
      // succeeded. Stop capturing instead; the ready wait decides the outcome.
      const timer = setTimeout(() => resolve(buf), 120_000);
      child.on("exit", () => { clearTimeout(timer); resolve(buf); });
      child.on("error", () => { clearTimeout(timer); resolve(buf); });
    });
  } catch { /* capture failed → nothing to salvage from */ }
  try {
    if (output.trim()) {
      mkdirSync(svcAssistDir(), { recursive: true });
      appendFileSync(join(svcAssistDir(), "launch-phase1.log"), `[${new Date().toISOString()}] launch phase-1\n${output.trim()}\n`);
    }
  } catch { /* best effort */ }
  // The CLI refused before any handoff (exit 3): a live/undead lock means NO
  // assistant will ever appear — surface it instead of a silent wait.
  if (/refusing to start|leftover upgrade lock found/.test(output)) {
    return { pid: 0, stderr: output.trim().slice(0, 300) };
  }
  if (!output.includes("handoff task create failed")) {
    // the CLI's own handoff worked (or failed for another reason the ready-wait
    // will surface honestly)
    return { pid: 0 };
  }
  if (!(await isSystemContext())) return { pid: 0 }; // non-SYSTEM failures are honest
  const base = svcAssistDir();
  let runDir: string | null = null;
  try {
    const runs = readdirSync(base).filter((f) => f.startsWith("run-")).sort();
    for (let i = runs.length - 1; i >= 0; i--) {
      const dir = join(base, runs[i]);
      if (existsSync(join(dir, "core.js")) && existsSync(join(dir, "upgrade.json"))) { runDir = dir; break; }
    }
  } catch { runDir = null; }
  if (!runDir) return { pid: 0 };
  // carried flags from the original argv (everything after "--config <cfg>"),
  // pairwise: --expose-mode <v> / --tunnel <v> carry their value along
  const carryFlags: string[] = [];
  for (let i = 6; i < full.length; i++) {
    if (!full[i].startsWith("--")) continue;
    carryFlags.push(full[i]);
    if (i + 1 < full.length && !full[i + 1].startsWith("--")) carryFlags.push(full[i + 1]);
  }
  const tr = (() => {
    // The task runs under SYSTEM's default env — HOME/USERPROFILE point at the
    // systemprofile, which would send the assistant's BASE_DIR (lock.json!) to
    // systemprofile\.svc-assistant while this extension watches the server's
    // real home. Carry the FULL current process env via a set-lines .bat (same
    // pattern as the core's win-task plugin), so the assistant sees exactly the
    // environment the server sees.
    const batPath = join(runDir, "handoff.bat");
    const sets = Object.entries(process.env)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([k, v]) => `set "${k}=${v}"`);
    const cmdPart = [process.execPath, join(runDir, "core.js"), "--isolated", "--config", join(runDir, "upgrade.json"), ...carryFlags]
      .map(esc)
      .join(" ");
    const lines = ["@echo off", ...sets, `${cmdPart} >> "${join(runDir, "boot-task.log")}" 2>&1`, ""];
    try { writeFileSync(batPath, lines.join("\r\n"), "utf8"); } catch { return ""; }
    return esc(batPath);
  })();
  if (!tr) return { pid: 0 };
  // purge leftover definitions from previous attempts (a /Delete issued while
  // the instance ran can leave the definition behind; ONCE tasks would re-fire
  // at their scheduled time otherwise)
  try {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-ScheduledTask | Where-Object { $_.TaskName -like 'svc-assistant-run-*' -and $_.State -ne 'Running' } | Unregister-ScheduledTask -Confirm:$false"],
      { timeout: 15_000, windowsHide: true }, () => { /* best-effort */ });
  } catch { /* best-effort */ }
  const taskName = `svc-assistant-run-${Date.now()}`;
  const schtasks = (args: string[]) => new Promise<{ code: number }>((resolve) => {
    execFile("schtasks.exe", args, { timeout: 15_000, windowsHide: true }, (err) => resolve({ code: err ? 1 : 0 }));
  });
  const mk = await schtasks(["/Create", "/TN", taskName, "/TR", tr, "/SC", "ONCE", "/ST", "23:59", "/RL", "HIGHEST", "/RU", "SYSTEM", "/F"]);
  if (mk.code !== 0) return { pid: 0 }; // honest failure — ready-wait reports it
  const rn = await schtasks(["/Run", "/TN", taskName]);
  await schtasks(["/Delete", "/TN", taskName]); // definition removal keeps the running instance
  void rn;
  return { pid: 0 }; // pid unknown by design (the task scheduler owns the process)
}

/** Build the PowerShell that finds the SCM service owning this server: walk
 *  the ancestor chain (bounded) collecting pid→image, then match the service
 *  whose ProcessId is one of the chain's OWN processes. Shared infrastructure
 *  hosts are EXCLUDED from the match — a schtasks-launched server's chain
 *  reaches the Task Scheduler's shared svchost, and matching it would
 *  attribute the "Schedule" service (sc stop Schedule = disaster). NSSM /
 *  native services own a dedicated process (nssm.exe / the server itself) and
 *  still match. */
export function buildWinServiceProbeScript(startPid: number, props = "Name, State"): string {
  // sshd.exe: ssh-launched servers (probe CLI, manual ops over ssh) otherwise
  // match the sshd service whose listener process sits in the ancestor chain
  // — attributing the server to "sshd" (observed on win32 probes) breaks the
  // bare-process take-over flow exactly like the svchost case below.
  const infra = ["services.exe", "smss.exe", "csrss.exe", "wininit.exe", "winlogon.exe", "lsass.exe", "svchost.exe", "sshd.exe"];
  return [
    `$excl = @('${infra.join("','")}')`,
    "$chain = @{}",
    `$cur = ${startPid}`,
    "for ($i = 0; $i -lt 8 -and $cur; $i++) {",
    '  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" | Select-Object -First 1',
    "  if (-not $proc) { break }",
    '  $chain[[string]$proc.ProcessId] = [string]$proc.Name',
    "  $cur = $proc.ParentProcessId",
    "}",
    "$ids = @($chain.Keys | Where-Object { $excl -notcontains $chain[$_] } | ForEach-Object { [int]$_ })",
    `Get-CimInstance Win32_Service | Where-Object { $ids -contains [int]$_.ProcessId } | Select-Object -First 1 ${props} | ConvertTo-Json -Compress`,
  ].join("; ");
}

/** Extract the systemd unit name from /proc/<pid>/cgroup content: the innermost
 *  `.service` segment (a delegated unit runs inside a subgroup of its unit
 *  cgroup); session scopes and unit-less cgroups yield null. Exported for
 *  tests: /proc files carry a trailing newline and JS `$` anchors do not match
 *  before it, so the previous anchor-based regex silently never matched real
 *  input and systemd-run servers were misreported as bare processes. */
export function systemdUnitFromCgroup(content: string): string | null {
  const segments = content.trim().split("/");
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (seg.endsWith(".service") && !seg.startsWith("session-")) return seg;
  }
  return null;
}

/** Detect how THIS server is run, so the generated upgrade config manages it
 *  through its real supervisor instead of blind pi-web stop/start commands:
 *  win32 → SCM service owning the server/launcher pid (NSSM or native — the
 *  st core's win-service manager handles both); linux → the systemd unit this
 *  cgroup belongs to; anything else → manual (direct commands). */
async function detectSelfRunForm(): Promise<SelfRunForm | null> {
  if (selfFormProbe) return await selfFormProbe();
  if (selfFormCache !== undefined) return selfFormCache;
  const form = await (async () => {
    if (process.platform === "win32") {
      const script = buildWinServiceProbeScript(process.pid);
      const out = await new Promise<string>((resolve) => {
        execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 20_000, windowsHide: true }, (err, stdout) => resolve(err ? "" : String(stdout || "")));
      });
      try {
        const j = JSON.parse(out.trim()) as { Name?: string } | Array<{ Name?: string }>;
        const svc = Array.isArray(j) ? j[0] : j;
        if (svc?.Name) return { kind: "windows-service" as const, serviceName: svc.Name };
      } catch { /* no owning service → manual */ }
      return null;
    }
    if (process.platform === "linux") {
      try {
        const unit = systemdUnitFromCgroup(readFileSync("/proc/self/cgroup", "utf8"));
        if (unit) return { kind: "systemd" as const, serviceName: unit };
      } catch { /* no cgroup → manual */ }
      return null;
    }
    return null;
  })();
  selfFormCache = form;
  return form;
}

async function generateUpgradeConfig(settings: UpdaterSettings, ctx: ExtServerContext, blocks: NonNullable<ReturnType<typeof upgradeCommandBlocks>>, launcherPid?: number): Promise<string | null> {
  // Never blind-guess the port: the self run-record match is the authority,
  // then the launch parameters, then an explicit piWebPort setting/env fallback.
  // Unresolvable → generation fails and the caller degrades (400 → update-guide fallback).
  const own = resolveOwnPort(settings);
  const self = resolveSelfRun()
    ?? (own ? { port: own.port, hostname: "127.0.0.1", launcherPid: undefined as number | undefined } : null);
  if (!self) return null;
  const port = self.port;
  const cli = piWebBinPath(settings) || "";
  const node = process.execPath;
  let svcName = "piweb";
  let svcManager: string | undefined;
  try {
    const c = settings.upgradeConfig ? JSON.parse(readFileSync(settings.upgradeConfig, "utf8")) as Record<string, any> : null;
    if (c?.service?.name) { svcName = c.service.name; svcManager = c.service.manager; }
  } catch { /* unreadable → sampled defaults */ }
  // Managed hosts (service.manager sampled from the hand-written config): the
  // st core drives stop/start through the manager. Otherwise the REAL run form
  // decides how the stop window manages the server: SCM service (NSSM/native)
  // → win-service manager; systemd unit → systemd manager; bare process →
  // pi-web's own stop/start verbs (start runs detached from the assistant, so
  // the server survives the assistant exiting).
  const service: Record<string, unknown> = { name: svcName };
  const form = svcManager ? null : await detectSelfRunForm();
  if (svcManager) {
    service.manager = svcManager;
  } else if (form?.kind === "windows-service" && form.serviceName) {
    service.manager = "win-service";
    service.name = form.serviceName;
  } else if (form?.kind === "systemd" && form.serviceName) {
    service.manager = "systemd";
    service.name = form.serviceName;
  } else if (cli) {
    // The restart spawns the server as a child of the assistant, whose environment
    // (scheduled task / detached launcher) does NOT carry this instance's env.
    // Without it the restarted server silently falls back to the default data /
    // extensions dirs. Same whitelist as register-service.
    service.stop = { cmd: node, args: [cli, "stop", "--port", String(port)], timeout: "60s" };
    service.start = { cmd: node, args: [cli, "start", "-p", String(port), "-H", self.hostname, "--no-open"], env: sampledRegisterEnv(), timeout: "120s" };
  } else {
    return null; // no supervisor identified and no CLI to drive — cannot orchestrate
  }
  const basePath = process.env.PI_WEB_BASE_PATH || "";
  const outPath = join(ctx.configDir || homeDir(), `assist-upgrade${genFlavor()}.generated.json`);
  const cfg = {
    plan: "upgrade",
    parent: { port },
    service,
    upgrade: {
      target: "prefetched",
      prefetchCommands: [{ ...blocks.prefetch, timeout: "45m" }],
      preCommands: [{ ...blocks.commit, timeout: "10m" }],
      rollbackCommands: [{ ...blocks.rollback, timeout: "5m" }],
      verify: { url: `http://127.0.0.1:${port}${basePath}/`, type: "status", timeout: "120s", interval: "2s" },
    },
    assistant: { autoStart: false, maxRuntime: "20m" },
  };
  writeFileSync(outPath, JSON.stringify(cfg, null, 2));
  return outPath;
}

/** node + npm-cli.js invocation resolved from the running node's install dir
 *  (PATH-independent — server envs may not carry npm on PATH, and Windows
 *  cannot spawn npm.cmd without a shell). Falls back to bare "npm" on POSIX
 *  or unusual layouts. */
const SERVICE_VERBS = ["install", "uninstall", "start", "stop", "restart", "status", "logs", "enable", "disable"];

const ext = {
  id: "aiti-updater",

  // client bundle + static UI slot declarations (host renders the toolbar button
  // and dialog from this manifest; the client registers the actual renderers).
  // i18n: zh-CN identity keys are the raw copy strings; en hand-translated (sysmon pattern).
  client: "dist/aiti-updater-client-v2.mjs",
  ui: {
    // Eager batch: the lazy-client path resolves static labels against a trimmed
    // manifest (no ui.i18n) — "i18n:" labels stay untranslated for lazy entries.
    // Eager keeps the full manifest (labels follow the UI locale) and the client
    // in the batch bundle (36KB, acceptable for an ops panel).
    clientImmediately: true,
    toolbar: [{ id: "aiti-updater-open", label: "i18n:up.toolbar.label", title: "i18n:up.toolbar.title", icon: "icons/refresh.svg" }],
    i18n: {
      "zh-CN": {
        "up.toolbar.label": "升级助手",
        "up.toolbar.title": "pi-web 更新面板（版本 / 更新）",
        "up.panel.label": "升级助手",
        "ext.displayName": "升级助手",
        "升级助手": "升级助手",
        "立刻更新": "立刻更新",
        "更新中…": "更新中…",
        "关闭": "关闭",
        "升级完成（v{version}）—— 刷新页面查看新版本": "升级完成（v{version}）—— 刷新页面查看新版本",
        "当前版本": "当前版本",
        "最新版本": "最新版本",
        "已是最新版本": "已是最新版本",
        "有可用更新": "有可用更新",
        "检查更新": "检查更新",
        "更新日志": "更新日志",
        "检查中…": "检查中…",
        "检查失败": "检查失败",
        "安装并重启": "安装并重启",
        "下载更新": "下载更新",
        "预下载并构建": "预下载并构建",
        "下载中…": "下载中…",
        "已就绪": "已就绪",
        "下载失败": "下载失败",
        "该安装形态暂不支持先下载（npx/dev 或旧版本 CLI）": "该安装形态暂不支持先下载（npx/dev 或旧版本 CLI）",
        "本次将执行": "本次将执行",
        "把这次失败交给 AI——已执行命令 / 意图 / 后续命令 / 错误都会附上（不自动发送）": "把这次失败交给 AI——已执行命令 / 意图 / 后续命令 / 错误都会附上（不自动发送）",
        "当前窗口没有可用的 AI 输入框": "当前窗口没有可用的 AI 输入框",
        "当前是 npx 缓存里运行，没有可安装目录 —— 直接运行最新版（npx @aiti-ai/pi-web@latest）": "当前是 npx 缓存里运行，没有可安装目录 —— 直接运行最新版（npx @aiti-ai/pi-web@latest）",
        "未找到两阶段升级组件（service-tunnels 的 st CLI）": "未找到两阶段升级组件（service-tunnels 的 st CLI）",
        "无法确定本实例端口（无启动记录与启动参数）—— 可在 updater-settings.json 设 piWebPort": "无法确定本实例端口（无启动记录与启动参数）—— 可在 updater-settings.json 设 piWebPort",
        "找不到 pi-web 启动器（PI_WEB_PKG_DIR）—— 无法执行更新命令": "找不到 pi-web 启动器（PI_WEB_PKG_DIR）—— 无法执行更新命令",
        "后台下载中，服务照常可用；完成后按钮变为“安装并重启”": "后台下载中，服务照常可用；完成后按钮变为“安装并重启”",
        "服务管理": "服务管理",
        "运行形态 / 注册服务 / 重启 / 停止 / 注销都在服务端口面板的 Pi-web 页": "运行形态 / 注册服务 / 重启 / 停止 / 注销都在服务端口面板的 Pi-web 页",
        "需要 service-tunnels 扩展才能打开升级助手": "需要 service-tunnels 扩展才能打开升级助手",
      },
      en: {
        "up.toolbar.label": "Updater",
        "up.toolbar.title": "pi-web update panel (version / update)",
        "需要 service-tunnels 扩展才能打开升级助手": "The service-tunnels extension is required to open the upgrade assistant",
        "up.panel.label": "pi-web Updater",
        "ext.displayName": "Upgrade Assistant",
        "升级助手": "Upgrade Assistant",
        "立刻更新": "Update now",
        "更新中…": "Updating…",
        "关闭": "Close",
        "升级完成（v{version}）—— 刷新页面查看新版本": "Upgrade done (v{version}) — refresh to see the new version",
        "当前版本": "Current",
        "最新版本": "Latest",
        "已是最新版本": "Up to date",
        "有可用更新": "Update available",
        "检查更新": "Check again",
        "更新日志": "Changelog",
        "检查中…": "Checking…",
        "检查失败": "Version check failed",
        "安装并重启": "Install and restart",
        "下载更新": "Download update",
        "预下载并构建": "Prefetch and build",
        "下载中…": "Downloading…",
        "已就绪": "Ready",
        "下载失败": "Download failed",
        "该安装形态暂不支持先下载（npx/dev 或旧版本 CLI）": "This install shape cannot prefetch yet (npx/dev or an older CLI)",
        "本次将执行": "Will run",
        "把这次失败交给 AI——已执行命令 / 意图 / 后续命令 / 错误都会附上（不自动发送）": "Hand this failure to the AI — command, intent, next steps and the error are appended (nothing is sent)",
        "当前窗口没有可用的 AI 输入框": "no AI input box in this window",
        "当前是 npx 缓存里运行，没有可安装目录 —— 直接运行最新版（npx @aiti-ai/pi-web@latest）": "This pi-web runs from the npx cache, which has no install tree to stage into — run the latest version directly instead (npx @aiti-ai/pi-web@latest)",
        "未找到两阶段升级组件（service-tunnels 的 st CLI）": "The two-phase upgrade component (service-tunnels' st CLI) was not found",
        "无法确定本实例端口（无启动记录与启动参数）—— 可在 updater-settings.json 设 piWebPort": "Cannot determine this instance's port (no run record and no launch -p/--port) — set piWebPort in updater-settings.json",
        "找不到 pi-web 启动器（PI_WEB_PKG_DIR）—— 无法执行更新命令": "The pi-web launcher was not found (PI_WEB_PKG_DIR) — update commands cannot run",
        "后台下载中，服务照常可用；完成后按钮变为“安装并重启”": "Downloading in the background — the server stays available; the button switches to Install and restart when done",
        "服务管理": "Service management",
        "运行形态 / 注册服务 / 重启 / 停止 / 注销都在服务端口面板的 Pi-web 页": "Run form / register / restart / stop / unregister all live on the Pi-web tab of the service ports panel",
      },
    },
  },

  server: {
    async startup(ctx: ExtServerContext): Promise<void> {
      // Keep the server context: only it carries `services` (aiti-cmd.runner).
      serverCtx = ctx;
      // No other startup action; settings resolve per request (hot settings-file updates).
    },

    async shutdown(_ctx: ExtServerContext): Promise<void> {},

    async api(req: Request, ctx: ExtApiContext): Promise<Response | null> {
      const seg = ctx.path[0] ?? "";
      const method = ctx.method.toUpperCase();
      if (process.env.AITI_UPDATER_DEBUG) console.error("[api-dbg]", method, ctx.path.join("/"), "cfgDir:", ctx.configDir ?? "(none)");

      // ---- run-form detection + register-as-service (M2) ----
      // GET /runform: how is THIS pi-web running? The ground truth is the
      // supervisor: win32 → the SCM service owning the pid chain (probe),
      // linux → the process cgroup: a persistent unit (UnitFileState
      // non-empty) = managed ("service"); a transient/session unit (pi
      // sessions, systemd-run, ssh) or no unit at all = bare process
      // ("manual"). The config shape is reported separately (configForm)
      // since it describes the upgrade default, not the current process.
      // GET /last-launch: the most recent launch's terminal session (for "view launch log"
      // buttons in other panels). The id lives in memory, so a reload/restart used to make
      // the entry vanish while the assistant kept running; when an assistant is still locked
      // in, re-open the watcher from the lock's run dir so the button comes back.
      if (seg === "assistant-urls" && method === "GET") {
        const lock = readLock();
        const liveLock = lock?.port && lockAssistantAlive(lock) ? lock : null;
        if (liveLock) {
          // Self-heal after a host restart: re-register the assistant port + its token
          // with service-tunnels and rebuild the candidate list from the lock so the
          // launch card works without another /launch round trip.
          const settings = resolveSettings(ctx);
          const tk = assistantToken(liveLock);
          enrollAssistantPort(liveLock.port, tk, resolveSelfPort(settings));
          if (!lastAssistantUrls.length) {
            try {
              lastAssistantUrls = (await (launchDeps.probeCandidatesFn || defaultProbeCandidates)(liveLock.port, tk, req.headers.get("host"))) as typeof lastAssistantUrls;
            } catch { /* probe is best-effort */ }
          }
        }
        return jsonResponse({ port: liveLock?.port ?? null, urls: liveLock ? lastAssistantUrls : [], plan: readLockPlan(liveLock) });
      }

      if (seg === "last-launch" && method === "GET") {
        const lock = readLock();
        const liveLock = lock?.port && lockAssistantAlive(lock) ? lock : null;
        if (liveLock) {
          const settings = resolveSettings(ctx);
          enrollAssistantPort(liveLock.port, assistantToken(liveLock), resolveSelfPort(settings));
        }
        // Rebuild at most once per 30s: the panel re-reads this on every focus/action,
        // and each rebuild would otherwise spawn another tail session when the watcher
        // keeps rejecting (no aiti-cmd installed).
        if (!lastLaunch?.cmdSessionId && Date.now() - lastLaunchRebuildAt > 30_000) {
          lastLaunchRebuildAt = Date.now();
          if (liveLock) {
            const watch = await openLogWatcher(serverCtx ?? ctx, liveLock.runDir ?? null);
            if (watch && "sessionId" in watch) lastLaunch = { cmdSessionId: watch.sessionId, port: liveLock.port, at: new Date().toISOString() };
          }
        }
        return jsonResponse({
          ...(lastLaunch ?? {}),
          port: liveLock?.port ?? null,
          plan: readLockPlan(liveLock),
          available: !!(lastLaunch && lastLaunch.cmdSessionId),
        });
      }

      // ---------------------------------------------------------------------
      // Preflight console (ui-takeover M2): the surface the browser shows BEFORE
      // running anything that affects the service. Four endpoints, each one a thin
      // projection of an existing capability (no second implementation):
      //   /plan        → the exact argv + precondition checklist, nothing executed
      //   /bootlog     → tail of the current run's boot.log
      //   /expose-plan → provider schema + which params are still missing
      //   /tunnel-save → persist params through `st tunnel add` (same st config)
      // ---------------------------------------------------------------------
      if (seg === "bootlog" && method === "GET") {
        const lock = readLock();
        const dir = lock?.runDir ?? null;
        const file = dir ? join(dir, "boot.log") : null;
        const tail = Number((ctx.query as Record<string, string> | undefined)?.tail ?? 200) || 200;
        const lines = file && existsSync(file)
          ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0).slice(-Math.min(2000, Math.max(10, tail)))
          : [];
        return jsonResponse({
          runDir: dir,
          path: file,
          exists: !!(file && existsSync(file)),
          lines,
          ...(lock?.port ? { port: lock.port } : {}),
        });
      }

      if (seg === "plan" && method === "POST") {
        const body = ((await readJson(req).catch(() => ({}))) ?? {}) as Record<string, unknown>;
        const action = String(body.action ?? "").trim();
        const settings = resolveSettings(ctx);
        const run = resolveSelfRun();
        // Checks carry DATA, never prose: the panel renders them through its own i18n
        // table, so a zh UI shows zh (the first cut shipped English hint strings that
        // came through verbatim in the middle of a Chinese card).
        type PlanCheck = { id: string; ok: boolean; data?: Record<string, unknown>; raw?: string };
        const checks: PlanCheck[] = [];
        const isSelfUpgrade = action === "update";                  // st drives the package upgrade
        const isServiceOp = ["register", "restart", "stop", "unregister"].includes(action);
        if (isSelfUpgrade) {
          const installMode = await readInstallMode(settings);
          checks.push({
            id: "install",
            ok: installMode?.supported !== false,
            data: { mode: installMode?.mode ?? "unknown", supported: installMode?.supported ?? null },
          });
        }
        if (isServiceOp) {
          checks.push({ id: "unit", ok: true, data: { unit: process.env.PI_WEB_UNIT ?? null } });
          const isRoot = !(process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0);
          checks.push({ id: "root", ok: isRoot, data: { platform: process.platform } });
        }
        let argv: string[] = [];
        let display = "";
        let note: string | undefined;
        const assistPlanName: Record<string, string> = {
          register: "register-service", restart: "restart-service", stop: "stop-service", unregister: "unregister-service",
        };
        if (isSelfUpgrade) {
          const config = (body.config as string | undefined) || settings.upgradeConfig || generatedUpgradeConfigPath(ctx);
          try {
            argv = buildRunArgv(settings, { config, expose: !!body.exposeMode, exposeMode: body.exposeMode as string | undefined });
            display = `${settings.stCli} ${argv.join(" ")}`;
          } catch (e) {
            // raw: technical error text, deliberately untranslated
            checks.push({ id: "config", ok: false, raw: String((e as Error)?.message ?? e) });
          }
        } else if (assistPlanName[action]) {
          argv = ["upgrade", "run", "--config", `<generated:${assistPlanName[action]}>`, "--yes"];
          display = `${settings.stCli} ${argv.join(" ")}`;
          note = "generated-config";
        } else if (action === "expose") {
          const mode = (body.exposeMode as string | undefined) || settings.exposeMode;
          argv = ["expose"];
          if (mode) argv.push("--mode", mode);
          display = `${settings.stCli} ${argv.join(" ")}`;
        } else {
          return jsonResponse({ error: "unknown action", action }, 400);
        }
        return jsonResponse({ action, argv, display, checks, ...(note ? { note } : {}), port: run?.port ?? null, runform: run?.form ?? null });
      }

      if (seg === "runform" && method === "GET") {
        const settings = resolveSettings(ctx);
        const displayPort = resolveOwnPort(settings)?.port ?? null;
        let form: "service" | "manual" | "unknown" = "unknown";
        let unit: string | null = null;
        let serviceName: string | null = null;
        let configForm: string | null = null;
        let plan: string | null = null;
        if (settings.upgradeConfig) {
          try {
            const c = JSON.parse(readFileSync(settings.upgradeConfig, "utf8")) as Record<string, any>;
            plan = c?.plan ?? null;
            if (c?.service && !c?.parent?.start) configForm = "service";
            else if (c?.parent?.start && !c?.service) configForm = "manual";
          } catch { /* unreadable config */ }
        }
        // win32: SCM ownership decides managed hosting; `unit` stays null (a
        // systemd concept) and the SCM name rides the new `serviceName` field.
        const probeForm = await detectSelfRunForm();
        if (probeForm?.kind === "windows-service" && probeForm.serviceName) {
          form = "service";
          serviceName = probeForm.serviceName;
        }
        if (process.platform === "linux") {
          try { unit = systemdUnitFromCgroup(readFileSync("/proc/self/cgroup", "utf8")); }
          catch { /* not linux or no cgroup */ }
        }
        if (unit) {
          // transient units have NO unit file: UnitFileState comes back empty.
          // Only persistent units (enabled/disabled/static) really host us.
          try {
            const r = await spawnRunner("systemctl", ["show", unit, "--property=UnitFileState", "--no-pager"]);
            const m = String(r.stdout || "").match(/UnitFileState=(\S+)/);
            form = m ? "service" : "manual";
            if (!m) unit = null; // transient unit: not a hosting unit, don't show it
          } catch { form = "manual"; unit = null; }
        } else if (form !== "service") {
          form = "manual";
        }
        return jsonResponse({
          form, unit, serviceName, configForm, plan, port: displayPort,
          // diagnostic: is the aiti-cmd PTY channel reachable from here? ("view details"
          // needs it; false means the terminal button will fall back to a log hint)
          cmdRunner: Boolean((serverCtx as any)?.services?.get?.("aiti-cmd.runner")),
        });
      }

      // POST /register: generate a register-service config from THIS running
      // process (rollback capital = how to bring the bare process back) + body
      // overrides, then let the caller launch it via POST /launch {config}.
      if (seg === "register" && method === "POST") {
        const settings = resolveSettings(ctx);
        if (!settings.stCli) return jsonResponse({ error: "no st cli configured" }, 400);
        const body = ((await readJson(req).catch(() => ({}))) ?? {}) as Record<string, unknown>;
        const port = Number(body.port) || resolveSelfPort(settings);
        // env whitelist: the variables pi-web needs at runtime (the deployment
        // env of the hosting unit / launcher) + caller-supplied pairs
        const sampledEnv = sampledRegisterEnv();
        const bodyEnv = (body.env && typeof body.env === "object") ? body.env as Record<string, string> : {};
        const env = { ...sampledEnv, ...bodyEnv };
        // launch sampling: process.argv inside the extension server is NEXT's
        // argv (next start spawns the server) — not the host launcher. Prefer,
        // in order: explicit body.launch; the pkg-dir assembly (npm/unit
        // deployments: node <pkgDir>/bin/pi-web.js from the repo root); last
        // resort process.argv.
        let launch: { cmd: string; args: string[]; cwd: string };
        const bLaunch = (body.launch && typeof body.launch === "object") ? body.launch as any : null;
        if (bLaunch?.cmd && bLaunch.cwd) {
          launch = { cmd: String(bLaunch.cmd), args: Array.isArray(bLaunch.args) ? bLaunch.args.map(String) : [], cwd: String(bLaunch.cwd) };
        } else if (process.env.PI_WEB_PKG_DIR) {
          const pkgDir = process.env.PI_WEB_PKG_DIR;
          // walk up through @scope / node_modules segments to the install root
          // (scoped: pkg/@aiti-ai/pi-web -> repo root; plain: pkg/node_modules/pi-web -> repo root)
          let root = dirname(pkgDir);
          while (basename(root) === "node_modules" || basename(root).startsWith("@")) root = dirname(root);
          launch = serviceLaunch([join(pkgDir, "bin", "pi-web.js")], root, settings.runtime);
        } else {
          launch = serviceLaunch(process.argv.slice(1), process.cwd(), settings.runtime);
        }
        if (!existsSync(launch.cwd)) return jsonResponse({ error: `sampled cwd does not exist: ${launch.cwd}` }, 500);
        const basePath = process.env.PI_WEB_BASE_PATH || "";
        const name = String(body.name || "piweb").replace(/[^\w.-]/g, "").slice(0, 48) || "piweb";
        const cfgDir = ctx.configDir || homeDir();
        const outPath = join(cfgDir, `register-service${genFlavor()}.generated.json`);
        // manager selection: explicit id wins ("auto"/absent = runtime chain
        // resolves), with an incumbent-consistency guard — switching the
        // manager of an existing registration is a deliberate replace
        const requestedManager = String(body.manager || "").trim();
        if (requestedManager && requestedManager !== "auto" && !MANAGER_ID_ALLOWLIST.includes(requestedManager)) {
          return jsonResponse({ error: `unknown manager id: ${requestedManager}` }, 400);
        }
        const incumbentManager = process.platform === "win32"
          ? await incumbentManagerId("win32", port, spawnRunner, { targetName: name, home: homeDir() })
          : null;
        if (requestedManager && requestedManager !== "auto" && incumbentManager && incumbentManager !== requestedManager && !body.replace) {
          return jsonResponse({
            error: "manager-switch-required",
            fromManager: incumbentManager,
            toManager: requestedManager,
            hint: "an existing registration under a different manager holds this port — re-run with replace:true to switch",
          }, 409);
        }
        const logFile = process.env.PI_WEB_DATA_DIR
          ? join(dirname(process.env.PI_WEB_DATA_DIR), "logs", `${name}.log`)
          : "";
        // owner of the bare process (the user it currently runs as): st stat %U
        // resolves the username from the uid — flows into service.user so the
        // registered unit carries User= instead of defaulting to root when the
        // registering assistant itself ran privileged
        const owner = await new Promise<string>((resolve) => {
          execFile("stat", ["-c", "%U", launch.cwd], {
 windowsHide: true, timeout: 5000 }, (err, stdout) => {
            const u = String(stdout || "").trim();
            resolve(u && /^[a-z_][a-z0-9_-]{0,31}$/i.test(u) ? u : process.env.USER || process.env.LOGNAME || "");
          });
        });
        const gen = {
          plan: "register-service",
          parent: { port, start: { cmd: launch.cmd, args: launch.args, cwd: launch.cwd, env } },
          service: {
            name,
            ...(body.displayName ? { displayName: String(body.displayName) } : {}),
            ...(requestedManager && requestedManager !== "auto" ? { manager: requestedManager } : {}),
            ...(body.replace ? { replace: true } : {}),
            ...(owner ? { user: owner } : {}),
            install: { cmd: launch.cmd, args: launch.args, cwd: launch.cwd, env, description: body.displayName || `pi-web ${name}`, ...(logFile ? { logFile } : {}) },
          },
          upgrade: { verify: { url: `http://127.0.0.1:${port}${basePath}/`, type: "status", timeout: "60s", interval: "1s" } },
          assistant: { autoStart: false, maxRuntime: "15m" },
        };
        writeFileSync(outPath, JSON.stringify(gen, null, 2));
        if (requestedManager && requestedManager !== "auto") {
          // operator preference persistence: only explicit choices are stored
          // ("auto" stays "auto" — consistency comes from the incumbent
          // fingerprint, not from a remembered resolved id)
          try { mergeSettingsFields(join(cfgDir, settingsFileName()), { serviceManager: requestedManager }); } catch { /* best-effort */ }
        }
        return jsonResponse({ configPath: outPath, name, port, launch, owner, manager: requestedManager && requestedManager !== "auto" ? requestedManager : (incumbentManager || "auto"), logFile: logFile || undefined, sampledEnvKeys: Object.keys(sampledEnv), plan: "register-service" });
      }

      // GET /run-status: everything the header strip renders — form detection
      // (runform logic) + identity/params (manager, service name, launch cmd,
      // unit path, port/basePath, pid) + versions + last health. Degrades to
      // form:"unknown" on sampling failure; never throws.
      if (seg === "run-status" && method === "GET") {
        const settings = resolveSettings(ctx);
        // display port: this instance's resolved own port (a panel showing ":?"
        // for a running server reads as a bug)
        const out: Record<string, unknown> = { form: "unknown", port: resolveOwnPort(settings)?.port ?? null };
        try {
          // ---- form (same logic as /runform) ----
          let unit: string | null = null;
          let configForm: string | null = null;
          let plan: string | null = null;
          let cfgService: Record<string, any> | null = null;
          if (settings.upgradeConfig) {
            try {
              const c = JSON.parse(readFileSync(settings.upgradeConfig, "utf8")) as Record<string, any>;
              plan = c?.plan ?? null;
              cfgService = c?.service ?? null;
              if (c?.service && !c?.parent?.start) configForm = "service";
              else if (c?.parent?.start && !c?.service) configForm = "manual";
            } catch { /* unreadable config */ }
          }
          // Self run-form probe first (cached; the test hook short-circuits):
          // on win32 an SCM service owning our pid chain IS managed hosting —
          // without this a registered Windows service always reported "manual"
          // because the inline detection below only implemented Linux.
          let probeServiceName: string | null = null;
          const probeForm = await detectSelfRunForm();
          if (probeForm?.kind === "windows-service" && probeForm.serviceName) probeServiceName = probeForm.serviceName;
          if (process.platform === "linux") {
            try { unit = systemdUnitFromCgroup(readFileSync("/proc/self/cgroup", "utf8")); }
            catch { /* no cgroup */ }
          }
          let form: "service" | "manual" = probeServiceName ? "service" : "manual";
          if (unit) {
            try {
              const r = await spawnRunner("systemctl", ["show", unit, "--property=UnitFileState,FragmentPath,MainPID,ActiveState,ExecMainStartTimestamp", "--no-pager"]);
              const txt = String(r.stdout || "");
              const ufs = txt.match(/UnitFileState=(\S+)/);
              if (!ufs) { unit = null; }
              else {
                form = "service";
                out.unit = unit;
                out.unitFile = (txt.match(/FragmentPath=(\S+)/) || [])[1] || null;
                out.unitState = (txt.match(/ActiveState=(\S+)/) || [])[1] || null;
                out.unitEnabled = ufs[1];
                const mp = txt.match(/MainPID=(\d+)/);
                out.pid = mp && mp[1] !== "0" ? Number(mp[1]) : null;
                const st = txt.match(/ExecMainStartTimestamp=(.+)/);
                if (st && st[1].trim()) {
                  const t0 = Date.parse(st[1].trim());
                  if (!Number.isNaN(t0) && Date.now() - t0 > 0) out.uptimeMs = Date.now() - t0; // negative/garbage → omit
                }
              }
            } catch { unit = null; }
          }
          out.form = form;
          out.configForm = configForm;
          out.plan = plan;
          // ---- identity/params ----
          // identity: the SCM service name (probe truth) wins over the config's
          // service block; manager: win-service for SCM hosts (NSSM and native
          // both ride the st core's win-service manager)
          out.serviceName = probeServiceName ?? cfgService?.name ?? null;
          out.displayName = cfgService?.displayName ?? null;
          out.manager = form === "service"
            ? (probeServiceName ? "win-service" : (cfgService?.manager || (unit ? "systemd" : null)))
            : null;
          out.basePath = process.env.PI_WEB_BASE_PATH || "/";
          // launch sampling (same precedence as /register)
          const ENV_KEYS = ["PORT", "NODE_ENV", "PI_WEB_HOSTNAME", "PI_WEB_BASE_PATH", "PI_WEB_BUILD_BASEPATH", "PI_WEB_DEV_DIST", "PI_WEB_DIST_DIR", "PI_WEB_BUNDLED_EXTENSIONS_DIR", "PI_WEB_EXTENSIONS_DIR", "PI_WEB_DATA_DIR", "PI_WEB_PKG_DIR", "PI_WEB_DEFER_RELOAD", "AITI_DEV_PORT", "AITI_PROD_PORT"];
          const envKeys = ENV_KEYS.filter((k) => process.env[k] !== undefined);
          out.envKeys = envKeys;
          // details table shows KEY=value: the sampled set is runtime config
          // only (ports/paths/flags — no credentials), and each pair already
          // lands in generated register-service configs on disk
          out.env = Object.fromEntries(envKeys.map((k) => [k, process.env[k] as string]));
          let launch: Record<string, unknown> | null = null;
          if (process.env.PI_WEB_PKG_DIR) {
            const pkgDir = process.env.PI_WEB_PKG_DIR;
            let root = dirname(pkgDir);
            while (basename(root) === "node_modules" || basename(root).startsWith("@")) root = dirname(root);
            launch = { cmd: process.execPath, args: [join(pkgDir, "bin", "pi-web.js")], cwd: root };
          } else {
            launch = serviceLaunch(process.argv.slice(1), process.cwd(), settings.runtime);
          }
          out.launch = launch;
          if (!out.pid) out.pid = process.pid;
          // ---- versions (same data the app-update banner uses) ----
          try {
            const npm = settings.npmCheck ? await npmVersionCheck(settings) : null;
            if (npm) out.versions = { current: (npm as any).current ?? null, latest: (npm as any).latest ?? null, upToDate: (npm as any).upToDate ?? null };
          } catch { /* version check optional */ }
        } catch (e) {
          out.sampleError = String((e as Error).message || e).slice(0, 160);
        }
        return jsonResponse(out);
      }

      // GET /register-preflight: three-state conflict detection before the
      // register flow, from the port occupier's supervisor:
      //   free        — nobody listens on the port
      //   self-managed — the occupier runs under a supervisor matching the
      //                  target service (linux: persistent unit + ExecStart/cwd
      //                  match; win32: SCM service with the target name — SCM
      //                  names are unique system-wide; darwin: same program,
      //                  where nothing will restart it behind our back)
      //   conflict    — a persistent supervisor with a DIFFERENT name
      //   bare        — transient unit / no supervisor (a plain bare process;
      //                  safe to stop-and-take-over)
      if (seg === "register-preflight" && method === "GET") {
        const settings = resolveSettings(ctx);
        const port = resolveSelfPort(settings);
        const out: Record<string, unknown> = { port, state: "free", occupier: null };
        try {
          // sample the current launch (same precedence as /register)
          let launch: { cmd: string; args: string[]; cwd: string };
          if (process.env.PI_WEB_PKG_DIR) {
            const pkgDir = process.env.PI_WEB_PKG_DIR;
            let root = dirname(pkgDir);
            while (basename(root) === "node_modules" || basename(root).startsWith("@")) root = dirname(root);
            launch = { cmd: process.execPath, args: [join(pkgDir, "bin", "pi-web.js")], cwd: root };
          } else {
            launch = serviceLaunch(process.argv.slice(1), process.cwd(), settings.runtime);
          }
          out.launch = launch;

          // target identity from the upgrade config
          let targetName: string | null = null;
          try {
            const c = settings.upgradeConfig ? JSON.parse(readFileSync(settings.upgradeConfig, "utf8")) as Record<string, any> : null;
            if (c?.service?.name) targetName = c.service.name;
          } catch { /* unreadable */ }
          out.targetName = targetName;

          // occupier probing (listener pid + supervisor match), per platform
          const fields = await probeRegisterPreflight(process.platform, port, launch, targetName, {
            run: (cmd, args) => spawnRunner(cmd, args),
            serviceOwner: (pid) => winServiceOwnerOf(spawnRunner, pid),
            cgroupOf: (pid) => {
              try { return readFileSync(`/proc/${pid}/cgroup`, "utf8"); } catch { return null; }
            },
            cmdlineOf: (pid) => processCmdlineOf(process.platform, spawnRunner, pid),
          });
          Object.assign(out, fields);
          // manager dimension (win32): incumbent fingerprint + availability
          // matrix + persisted operator preference (advisory — the runtime's
          // resolveManager stays the execution-time authority)
          if (process.platform === "win32") {
            const state = String(fields.state || "");
            if (state === "self-managed" || state === "conflict") {
              out.occupierManager = managerFromPathName(String(fields.occupierExecStart || "")) || "foreign";
            } else if (state === "bare") {
              out.occupierManager = await incumbentManagerId("win32", port, spawnRunner, { targetName: (out.targetName as string) || null, home: homeDir() });
            }
            out.managerMatrix = buildManagerMatrix({
              platform: "win32",
              admin: await isAdminToken(spawnRunner),
              winSvchostProvided: winSvchostProvidedAt(settings.stCli),
              nssmResolvable: await nssmLocallyResolvable(spawnRunner, homeDir()),
            });
            out.preference = settings.serviceManager || "auto";
          }
          return jsonResponse(out);
        } catch (e) {
          out.preflightError = String((e as Error).message || e).slice(0, 160);
          return jsonResponse(out);
        }
      }

      // POST /persist-env: write env pairs into the hosting service WITHOUT
      // stopping it (the panel lives in that service — a stop-mid-apply that
      // fails to come back locks the operator out). Page params take effect in
      // real time already; this only guarantees the next restart carries them.
      // NSSM: read-modify-write AppEnvironmentExtra; systemd: drop-in override
      // + daemon-reload; native SCM / darwin / bare: honest 400 with hint.
      if (seg === "persist-env" && method === "POST") {
        const body = ((await readJson(req).catch(() => ({}))) ?? {}) as Record<string, unknown>;
        const env = (body.env && typeof body.env === "object") ? body.env as Record<string, string> : null;
        if (!env || !Object.keys(env).length) return jsonResponse({ error: "body.env (object) required" }, 400);
        const settings = resolveSettings(ctx);
        const result = await persistServiceEnv(process.platform, await detectSelfRunForm(), process.pid, env, {
          run: (cmd, args) => spawnRunner(cmd, args),
          serviceOwner: (pid) => winServiceOwnerOf(spawnRunner, pid),
        });
        if (result.ok === false) {
          return jsonResponse({ error: result.error, ...(result.hint ? { hint: result.hint } : {}), port: resolveSelfPort(settings) }, 400);
        }
        return jsonResponse(result);
      }

      // POST /settings: minimal whitelisted writer for operator preferences.
      // The full updater-settings.json stays hand-edited; this only owns
      // serviceManager (the register flow also writes it on explicit choice).
      if (seg === "settings" && method === "POST") {
        const body = ((await readJson(req).catch(() => ({}))) ?? {}) as Record<string, unknown>;
        const serviceManager = String(body.serviceManager || "").trim();
        if (serviceManager && !MANAGER_ID_ALLOWLIST.includes(serviceManager)) {
          return jsonResponse({ error: `unknown manager id: ${serviceManager}` }, 400);
        }
        const cfgDir = ctx.configDir || homeDir();
        if (!cfgDir) return jsonResponse({ error: "no config dir available" }, 500);
        try {
          mergeSettingsFields(join(cfgDir, settingsFileName()), { serviceManager: serviceManager || "auto" });
        } catch (e) {
          console.error("[aiti-updater] failed to write updater settings:", e);
          return jsonResponse({ error: "failed to write updater settings" }, 500);
        }
        return jsonResponse({ ok: true, serviceManager: serviceManager || "auto" });
      }

      if (seg === "assist-plan" && method === "POST") {
        const settings = resolveSettings(ctx);
        const body = ((await readJson(req).catch(() => ({}))) ?? {}) as Record<string, unknown>;
        const plan = String(body.plan || "");
        if (!"stop-service,unregister-service,restart-service".split(",").includes(plan)) return jsonResponse({ error: `plan must be stop-service | unregister-service | restart-service` }, 400);
        const port = resolveSelfPort(settings);
        // reuse the /register sampling (launch + env)
        const sampledEnv = sampledRegisterEnv();
        let launch: { cmd: string; args: string[]; cwd: string };
        if (process.env.PI_WEB_PKG_DIR) {
          const pkgDir = process.env.PI_WEB_PKG_DIR;
          let root = dirname(pkgDir);
          while (basename(root) === "node_modules" || basename(root).startsWith("@")) root = dirname(root);
          launch = { cmd: process.execPath, args: [join(pkgDir, "bin", "pi-web.js")], cwd: root };
        } else {
          launch = serviceLaunch(process.argv.slice(1), process.cwd(), settings.runtime);
        }
        // service identity: from the upgrade config's service block (managed form)
        let svcName = String(body.name || "piweb").replace(/[^\w.-]/g, "").slice(0, 48) || "piweb";
        let svcManager: string | undefined;
        const cfgCandidates = [
          settings.upgradeConfig,
          // the launcher's own generated config carries the manager too; without this
          // fallback an unregister built from the panel pinned no manager and the flow
          // fell back to the MANUAL plugin, leaving the unit file in place.
          settings.upgradeConfig ? null : join(ctx.configDir || homeDir(), `assist-upgrade${genFlavor()}.generated.json`),
        ].filter((x): x is string => !!x);
        for (const cand of cfgCandidates) {
          try {
            const c = JSON.parse(readFileSync(cand, "utf8")) as Record<string, any>;
            if (c?.service?.name) svcName = c.service.name;
            if (c?.service?.manager) { svcManager = c.service.manager; break; }
          } catch { /* try the next candidate */ }
        }
        const cfgDir = ctx.configDir || homeDir();
        const outPath = join(cfgDir, `assist-${plan}${genFlavor()}.generated.json`);
        if (!svcManager && process.platform === "win32") {
          // consistency: operate an existing registration through its own
          // manager even when the upgrade config predates manager pinning —
          // fall back to the incumbent fingerprint (SCM PathName / schtasks).
          // Runs BEFORE gen.service is built so the resolved manager lands in
          // the config (a missing manager would let the runtime chain drift).
          try {
            const inc = await incumbentManagerId("win32", port, spawnRunner, { targetName: svcName, home: homeDir() });
            if (inc) svcManager = inc;
          } catch { /* advisory only — chain/byPort semantics unchanged */ }
        }
        const gen: Record<string, unknown> = {
          plan,
          parent: { port, start: { cmd: launch.cmd, args: launch.args, cwd: launch.cwd, env: sampledEnv } },
          assistant: { autoStart: false, maxRuntime: "15m" },
        };
        if (plan === "unregister-service") {
          gen.service = { name: svcName, ...(svcManager ? { manager: svcManager } : {}), install: { cmd: launch.cmd, args: launch.args, cwd: launch.cwd, env: sampledEnv } };
        } else if (svcManager) {
          gen.service = { name: svcName, manager: svcManager };
        }
        writeFileSync(outPath, JSON.stringify(gen, null, 2));
        return jsonResponse({ configPath: outPath, plan, port, serviceName: svcName });
      }

      // ---- two-phase upgrade: phase A (prefetch) without the assistant window ----
      // POST /prefetch: build the upgrade config (prefetch/commit/rollback command
      // blocks) and start `st upgrade prefetch --detach`. No assistant, no port, no
      // parent interaction: the server keeps serving while the payload downloads.
      if (seg === "prefetch" && method === "POST" && !ctx.path[1]) {
        const settings = resolveSettings(ctx);
        const body = ((await readJson(req).catch(() => ({}))) ?? {}) as Record<string, unknown>;
        const status = await readUpdateStatus(settings);
        const blocks = upgradeCommandBlocks(settings, status);
        if (!blocks) return jsonResponse({ error: "no pi-web launcher found (PI_WEB_PKG_DIR)" }, 400);
        if (body.to && typeof body.to === "string") {
          blocks.prefetch.args = [...blocks.prefetch.args.slice(0, 3), "--to", String(body.to), ...blocks.prefetch.args.slice(3)];
        }
        if (body.ref && typeof body.ref === "string") {
          blocks.prefetch.args.push("--ref", String(body.ref));
        }
        const configPath = await generateUpgradeConfig(settings, ctx, blocks, resolveSelfRun()?.pid);
        if (!configPath) {
          return jsonResponse({
            error: "cannot resolve this server's port (no run record and no launch -p/--port) — set piWebPort in updater-settings.json",
            code: "port-unresolved",
          }, 400);
        }
        const r = await spawnRunner(settings.stCli, ["upgrade", "prefetch", "--config", configPath, "--detach"]);
        const started = r.code === 0 && /started|running/i.test(r.stdout || "");
        return jsonResponse({
          started,
          configPath,
          channel: status?.channel ?? null,
          stagedReady: status?.stagedReady === true,
          target: status?.state?.version ?? null,
          output: (r.stdout || r.stderr || "").trim().slice(0, 400),
        }, started ? 200 : 502);
      }

      // GET /prefetch: phase-A state (pi-web's own prefetch state + st's progress).
      if (seg === "prefetch" && method === "GET" && !ctx.path[1]) {
        const settings = resolveSettings(ctx);
        const [status, st] = await Promise.all([readUpdateStatus(settings), readPrefetchStatus(settings)]);
        return jsonResponse({
          channel: status?.channel ?? null,
          stagedReady: status?.stagedReady === true,
          state: status?.state ?? null,
          prefetch: st ?? null,
        });
      }

      // GET /prefetch/events: SSE tail of the prefetch state file. One snapshot on
      // connect, then fs.watch events (never a poll loop); the stream closes when
      // the prefetch reaches done/failed.
      if (seg === "prefetch" && method === "GET" && ctx.path[1] === "events") {
        const file = prefetchStateFile();
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            let watcher: ReturnType<typeof watch> | null = null;
            let timer: ReturnType<typeof setInterval> | null = null;
            const send = (payload: unknown) => {
              if (closed) return;
              try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)); } catch { closed = true; }
            };
            const close = () => {
              if (closed) { if (timer) clearInterval(timer); return; }
              closed = true;
              if (timer) clearInterval(timer);
              try { watcher?.close(); } catch { /* already closed */ }
              try { controller.close(); } catch { /* already closed */ }
            };
            const read = () => {
              try {
                const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
                send(state);
                if (state?.status === "done" || state?.status === "failed") close();
                return state;
              } catch {
                send({ status: "idle" });
                return null;
              }
            };
            const state = read();
            if (state?.status === "done" || state?.status === "failed") { close(); return; }
            try {
              watcher = watch(dirname(file), (_event, name) => {
                if (!name || String(name) === "prefetch.json") read();
              });
              watcher.on("error", close);
            } catch {
              close();
              return;
            }
            // Keepalive comment so a proxy does not drop an idle stream.
            timer = setInterval(() => {
              if (closed) return;
              try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { close(); }
            }, 15_000);
            timer.unref?.();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" },
        });
      }

      // POST /prefetch/cancel: stop the detached prefetch (exact pid from the lock).
      if (seg === "prefetch" && method === "POST" && ctx.path[1] === "cancel") {
        const settings = resolveSettings(ctx);
        const st = await readPrefetchStatus(settings);
        const pid = Number((st?.lock as Record<string, unknown> | undefined)?.pid);
        if (!Number.isInteger(pid) || pid <= 0) return jsonResponse({ cancelled: false, reason: "no running prefetch" }, 409);
        try {
          process.kill(pid, "SIGTERM");
          return jsonResponse({ cancelled: true, pid });
        } catch (e) {
          console.error("[aiti-updater] prefetch cancel failed:", e);
          return jsonResponse({ cancelled: false, reason: "prefetch cancel failed" }, 500);
        }
      }

      // GET /preflight: what the panel needs to label its buttons — is a prefetch
      // possible (channel), what blocks it, and is a staged update ready?
      if (seg === "preflight" && method === "GET") {
        const settings = resolveSettings(ctx);
        const status = await readUpdateStatus(settings);
        const st = await readPrefetchStatus(settings);
        const state = status?.state ?? null;
        const capability = upgradeCapability(settings, ctx, status);
        const own = resolveOwnPort(settings);
        return jsonResponse({
          channel: status?.channel ?? null,
          // Whether the st upgrade flow can actually run on this host: the CLI
          // is discoverable (auto-install locations included) AND upgrade
          // semantics exist (hand settings or the generated assist config).
          // The client arms the Update-button takeover / enables the panel's
          // phase buttons only when this is true — see upgradeCapable().
          configured: capability.ok,
          // Why it is not configured (null when it is): the panel renders a
          // reason-specific hint instead of blaming a missing CLI for every case.
          configuredReason: capability.ok === true ? "ok" : capability.reason,
          ownPort: own?.port ?? null,
          ownPortSource: own?.source ?? null,
          // Shown in the panel's "@ AI" report — the reader needs to know which install failed.
          installDir: settings.pkgDir ?? null,
          // The exact git-channel build spec the prefetch would run, so the panel can
          // show it before anyone clicks (a wrong distDir or build engine otherwise
          // only shows up ten minutes into a staged build).
          buildSpec: {
            installCmd: settings.installCmd ?? null,
            buildCmd: settings.buildCmd ?? null,
            distDir: settings.distDir ?? null,
            buildEnv: settings.buildEnv ?? null,
            mode: settings.updateMode ?? null,
            ref: settings.updateRef ?? null,
          },
          stagedReady: status?.stagedReady === true,
          target: state?.version ?? null,
          fromVersion: state?.fromVersion ?? null,
          cliPath: state?.cliPath ?? null,
          prefetchRunning: Boolean((st as Record<string, unknown> | null)?.running),
          prefetch: (st as Record<string, unknown> | null)?.state ?? null,
          canPrefetch: status !== null,
        });
      }

      if (seg === "version" && method === "GET") {
        const settings = resolveSettings(ctx);
        const r = await spawnRunner(settings.stCli, ["upgrade", "version"]);
        const live = await liveRequest("GET", "/status");
        const compare = settings.upgradeGitDir ? await gitCompare(settings.upgradeGitDir) : null;
        const npm = settings.npmCheck ? await npmVersionCheck(settings) : null;
        return jsonResponse({
          st: stResponse(r, true).ok ? JSON.parse((r.stdout || "{}").trim() || "{}") : { raw: (r.stderr || r.stdout || "").trim().slice(0, 200) },
          piWeb: { port: resolveOwnPort(settings)?.port ?? 20341 },
          live: live ? { phase: (live.json as Record<string, unknown>)?.phase ?? null } : null,
          lastReport: await readLastReportAsync(),
          compare,
          npm,
        });
      }

      if (seg === "status" && method === "GET") {
        const snap = await statusSnapshotShared(ctx);
        return jsonResponse(snap.body, snap.status);
      }

      if (seg === "events" && method === "GET") {
        const stream = await liveEventsStream();
        if (stream) return stream;
        return jsonResponse({ error: "no live assistant (check lock / run dir)" }, 503);
      }

      // Launch pipeline (ui-takeover M1): runner-based spawn → ready wait (event-driven) →
      // candidate probing → frontend window.open(recommended). autoStart=false is enforced
      // drill/orchestration-side: the assistant boots into the ARMED gate and parent stops only after the user confirms there.
      if (seg === "launch" && method === "POST") {
        const settings = resolveSettings(ctx);
        let providerConfigured: boolean | undefined = undefined;
        const launchBodyEarly = (await readJson(req).catch(() => ({}))) ?? {}; // readJson returns null for an empty body (no-body POST, e.g. the aiti-updater.launch service)
        // Two-phase launch: phase "start" spawns + answers within seconds (the client
        // shows the terminal button at once), phase "wait" runs the long ready wait.
        // No phase → the legacy single-request flow (host service, older clients).
        const launchPhase = String((launchBodyEarly as any)?.phase || "");
        const startPhase = launchPhase === "start";
        const waitPhase = launchPhase === "wait";
        // Phase "wait" resumes the session created by phase "start". Handle it FIRST,
        // before the existing-assistant preamble below: by the time this request
        // lands, the freshly spawned assistant has already written lock.json, and the
        // preamble compared the wait request's default config (no config in the body →
        // settings.upgradeConfig) against the session's config, concluded "different
        // config" and shut the new assistant down (2026-12-26 07:10 incident: assistant
        // gone → exposed URL 502). The session already carries the config/plan it
        // was started with.
        if (waitPhase) {
          const waitLaunchId = String((launchBodyEarly as any)?.launchId || "");
          const sess = waitLaunchId ? launchSessions.get(waitLaunchId) : undefined;
          if (sess) {
            launchSessions.delete(waitLaunchId);
            const sessProvider = sess.providerConfigured;
            const respond = makeRespondWithUrls({
              settings,
              activeConfig: sess.activeConfig,
              providerConfigured: () => sessProvider,
              req,
            });
            return await launchWaitAndRespond({
              ctx: serverCtx ?? ctx,
              settings,
              launched: sess.launched,
              viaCmd: sess.viaCmd,
              cmdError: sess.cmdError,
              startedAt: sess.startedAt,
              prevMtime: sess.prevMtime,
              exposeMode: sess.exposeMode ?? (String((launchBodyEarly as any)?.exposeMode || "") || undefined),
              respond,
            });
          }
          // unknown/expired session → fall through to the legacy synchronous flow below
        }
        const cfgOverride = ((launchBodyEarly as any)?.config as string | undefined) || "";
        // config override: the register flow generates a one-shot config and
        // launches with it (settings.upgradeConfig stays the upgrade default).
        // Self-managed installs (npm/archive) have no hand-written settings:
        // ALWAYS regenerate fresh — reusing a previous generation could carry
        // a stale port/target and would replay the very failure a previous
        // attempt died on. The assistant's ARMED gate still owns the
        // confirmation — nothing runs without the user pressing it there.
        const generatedCfg = generatedUpgradeConfigPath(ctx);
        let activeConfig = cfgOverride || settings.upgradeConfig || "";
        if (!activeConfig) {
          const status = await readUpdateStatus(settings);
          const blocks = upgradeCommandBlocks(settings, status);
          if (blocks) await generateUpgradeConfig(settings, ctx, blocks, resolveSelfRun()?.pid);
          if (existsSync(generatedCfg)) activeConfig = generatedCfg;
        }
        // code marker: the client's launcher rejects on it so the host's native
        // Update-button branch falls back to its own update-guide dialog.
        if (!activeConfig) return jsonResponse({ error: "no upgrade config (settings.upgradeConfig)", code: "updater-not-configured" }, 400);
        const launchBody = launchBodyEarly;
        let exposeMode = (launchBody as any)?.exposeMode as string | undefined;
        // Normalize: the chooser sends the bare provider ("bore") — the st core
        // wants "tunnel:<provider>" (it splits on ":" and passes --tunnel <p>).
        // Strict allowlist (the client's fixed buttons + settings values): unrecognized
        // values fall back to "portmap" so only fixed tokens reach the st CLI argv.
        // Keep this list identical to service-tunnels' TunnelType (natapp included:
        // 0.4.0 downloads its client from the configured authtoken).
        const EXPOSE_MODE_RE = /^(proxy|portmap|both|ipv6|tunnel:(bore|serveo|localtunnel|cloudflared|ngrok|frpc|ssh|natapp|command))$/;
        const EXPOSE_PROVIDER_RE = /^(bore|serveo|localtunnel|cloudflared|ngrok|frpc|ssh|natapp|command)$/;
        if (exposeMode && !EXPOSE_MODE_RE.test(exposeMode)) {
          exposeMode = EXPOSE_PROVIDER_RE.test(exposeMode) ? `tunnel:${exposeMode}` : "portmap";
        }
        // Idempotent re-open: when an ARMED/live assistant is already up and its
        // page answers, return its URL instead of spawning a second one (the st
        // core refuses concurrent runs — repeated Update clicks must reopen the
        // existing assistant window, not fail).
        const respondWithUrls = makeRespondWithUrls({
          settings,
          activeConfig,
          providerConfigured: () => providerConfigured,
          req,
        });
        const existing = readLock();
        if (existing && !existing.port) {
          // A lock without a port is either a booting/prefetching assistant (live
          // pid → keep it) or garbage from a crashed run. The st core refuses to
          // start while ANY lock file exists, so garbage would block launches
          // forever (the port-based cleanup below never saw it).
          const mtimeMs = (() => { try { return statSync(join(svcAssistDir(), "lock.json")).mtimeMs; } catch { return undefined; } })();
          const reason = staleLockReason(existing, { mtimeMs });
          if (reason) {
            try { unlinkSync(join(svcAssistDir(), "lock.json")); console.warn(`[aiti-updater] cleared stale lock: ${reason}`); } catch { /* best effort */ }
          }
        }
        if (existing?.port) {
          const alive = await fetch(`http://127.0.0.1:${existing.port}/`, { signal: AbortSignal.timeout(1500) })
            .then((r) => r.status < 500).catch(() => false);
          if (alive && !exposeMode) {
            // Idempotent reopen ONLY when no expose mode was requested and the
            // live assistant runs the SAME upgrade semantics — reopening an
            // assistant with different semantics would run the wrong upgrade.
            // The st CLI writes the resolved copy with _meta.resolvedFrom = the
            // source path: a copy resolved from the SAME source we are about to
            // launch is same-semantics even though loadConfig materializes
            // defaults (raw fingerprint would always differ and thrash —
            // every click would kill and reboot the assistant).
            const same = sameUpgradeSemantics(existing.configPath, activeConfig);
            if (same) return respondWithUrls("existing", existing, true);
            // Different config: gracefully stop the old assistant via its own
            // management API, then fall through and spawn a fresh one.
            const tk = assistantToken(existing);
            await fetch(`http://127.0.0.1:${existing.port}/shutdown`, {
              method: "POST",
              headers: tk ? { "X-Assistant-Token": tk } : {},
              signal: AbortSignal.timeout(3000),
            }).catch(() => { /* it may already be gone */ });
            // bounded settle: the assistant process exits and clears its lock;
            // then fall through and spawn the fresh one in the same click (the
            // placeholder window stays on "launching" until the new one is ready)
            await new Promise((r) => setTimeout(r, 1500));
            try { unlinkSync(join(svcAssistDir(), "lock.json")); } catch { /* core may have cleared it */ }
          }
          // stale lock (dead pid / unreachable page): the st core refuses to start
          // while any lock file exists — clear it so this launch can proceed.
          try { unlinkSync(join(svcAssistDir(), "lock.json")); } catch { /* best-effort */ }
        }
        const prevMtime = (() => { try { return statSync(join(svcAssistDir(), "lock.json")).mtimeMs; } catch { return 0; } })();
        // provider preset check — same config source the service-tunnels panel reads, so
        // the panel and this chooser always agree. Types that work without a preset
        // (bore/serveo/localtunnel/cloudflared with defaults) skip the check.
        const provider = exposeMode?.startsWith("tunnel:") ? exposeMode.slice("tunnel:".length) : undefined;
        if (provider && !PROVIDER_NEEDS_PRESET_EXEMPT.includes(provider)) {
          // Either a saved tunnel of that type OR parameters in settings ("tunnelParams")
          // means we can try: parameters supplied here are just as valid as a preset.
          providerConfigured = providerHasSavedTunnel(provider, ctx) || hasTunnelParams(settings, provider);
        }
        // unconfigured credential-gated provider → 422 with a setup hint (the
        // frontend opens the service-tunnels panel; no wasted spawn)
        if (provider && providerConfigured === false) {
          return jsonResponse({
            error: `tunnel:${provider} is not configured`,
            provider,
            setupHint: true,
          }, 422);
        }
        const bodyTunnelParams = (launchBody as unknown as { tunnelParams?: Record<string, string> }).tunnelParams ?? null;
        const providerForParams = exposeMode?.startsWith("tunnel:") ? exposeMode.slice("tunnel:".length) : undefined;
        const argvForRun = buildRunArgv(settings, {
          config: activeConfig,
          expose: !!exposeMode,
          exposeMode,
          ...(bodyTunnelParams ? { tunnelSets: tunnelParamSets(settings, providerForParams, bodyTunnelParams) } : {}),
        });
        // No provider env hacks here: parameters travel as --tunnel-set (see
        // buildRunArgv). SERVICE_TUNNELS_BORE_SERVER is still exported when the legacy
        // boreServer setting is present, so an older st that ignores --tunnel-set keeps
        // pointing at the right server.
        const stDirEnv = serviceTunnelsDirEnv();
        let extraEnv: Record<string, string> | undefined = {
          ...stDirEnv,
          ...(exposeMode?.startsWith("tunnel") && settings.boreServer ? { SERVICE_TUNNELS_BORE_SERVER: settings.boreServer } : {}),
        };
        if (!Object.keys(extraEnv).length) extraEnv = undefined;
        // source page (url + title of the pi-web page the user launched from):
        // shown on the assistant status page as a clickable back-link to the origin page. Sanitized
        // to sane lengths; rides systemd-run --setenv into the assistant env.
        const src = (launchBodyEarly as any)?.source as { url?: string; title?: string } | undefined;
        if (src?.url || src?.title) {
          extraEnv = { ...(extraEnv || {}), ASSISTANT_SOURCE_URL: String(src.url || "").slice(0, 500), ASSISTANT_SOURCE_TITLE: String(src.title || "").slice(0, 200) };
        }
        // Two-phase "start": spawn + open the observation terminal NOW, remember the
        // session, answer. The operator sees the "view details" button within seconds
        // instead of after the whole ready wait (field: first boots can exceed 90s in
        // the silent copy/handoff phase and the click looked dead the whole time).
        if (startPhase) {
          const spawned = await launchSpawnAssistant(serverCtx ?? ctx, settings, argvForRun, extraEnv);
          if (spawned.systemdFail) return jsonResponse({ error: "systemd-run failed", detail: spawned.systemdFail }, 502);
          if (spawned.hardFail) return jsonResponse({ error: "assistant launch failed", detail: spawned.hardFail }, 502);
          const watch = spawned.viaCmd ? null : await openLogWatcher(serverCtx ?? ctx, null);
          let viaCmd = spawned.viaCmd;
          let cmdError = spawned.cmdError;
          if (watch && "sessionId" in watch) viaCmd = { sessionId: watch.sessionId };
          else if (watch && "error" in watch) cmdError = watch.error;
          gcLaunchSessions();
          const id = `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          launchSessions.set(id, {
            startedAt: Date.now(),
            prevMtime,
            exposeMode,
            activeConfig,
            providerConfigured,
            launched: spawned.launched,
            viaCmd,
            cmdError,
            at: Date.now(),
          });
          return jsonResponse({
            started: true,
            launchId: id,
            runner: spawned.launched.runner,
            plan: readPlanFromConfigFile(activeConfig),
            ...(viaCmd ? { cmdSessionId: viaCmd.sessionId } : {}),
            ...(cmdError ? { cmdError } : {}),
            hint: viaCmd
              ? "watch the launch output with the 'view details' button (aiti-cmd terminal)"
              : "check the assistant boot log under ~/.svc-assistant/",
          });
        }
        // Legacy synchronous flow (no phase): spawn + ready wait + response in one request.
        const spawnedSync = await launchSpawnAssistant(serverCtx ?? ctx, settings, argvForRun, extraEnv);
        if (spawnedSync.systemdFail) return jsonResponse({ error: "systemd-run failed", detail: spawnedSync.systemdFail }, 502);
        if (spawnedSync.hardFail) return jsonResponse({ error: "assistant launch failed", detail: spawnedSync.hardFail }, 502);
        return await launchWaitAndRespond({
          ctx: serverCtx ?? ctx,
          settings,
          launched: spawnedSync.launched,
          viaCmd: spawnedSync.viaCmd,
          cmdError: spawnedSync.cmdError,
          startedAt: Date.now(),
          prevMtime,
          exposeMode,
          respond: respondWithUrls,
        });
      }

      if (seg === "run" && method === "POST") {
        const body = (await readJson(req)) ?? {};
        const settings = resolveSettings(ctx);
        const cfg = (body.config as string) || settings.upgradeConfig;
        if (!cfg) return jsonResponse({ error: "no upgrade config (settings/body)", code: "updater-not-configured" }, 400);
        // daemon-first: the daemon's upgrade.run derives the vendored core detached (§11.2);
        // self-host isolation semantics unchanged; the --yes gate is fixed on the daemon handler side.
        const rpc = await rpcCaller("upgrade.run", { config: cfg, noExpose: body.expose !== true }, settings);
        if (rpc?.ok) {
          return jsonResponse({ handedOff: true, source: "daemon", ...(rpc.json as Record<string, unknown>) });
        }
        let argv: string[];
        try {
          argv = buildRunArgv(settings, { config: body.config as string, expose: body.expose === true });
        } catch {
          // buildRunArgv only throws its fixed literal ("no upgrade config ...") — answer
          // with that text directly instead of forwarding caught-error details
          return jsonResponse({ error: "no upgrade config (settings.upgradeConfig empty)" }, 400);
        }
        // Production gate: --yes injected server-side (never visible to the browser); the host UI already double-confirmed.
        // argv[0] is the real "upgrade" subcommand, not a placeholder — pass the full argv
        // (slice(1) dropped it: st received an orphan "run" and printed usage, exit 2).
        const r = await spawnRunner(settings.stCli, argv);
        // Return at handoff: the isolated copy runs detached; progress flows via SSE/status.
        return jsonResponse({ handedOff: true, code: r.code, output: (r.stdout || r.stderr || "").trim().slice(0, 500) });
      }

      if (seg === "rollback" && method === "POST") {
        const live = await liveRequest("POST", "/rollback");
        if (!live) return jsonResponse({ error: "no live assistant to roll back" }, 409);
        return jsonResponse(live.json, live.status);
      }

      if (seg === "stop" && method === "POST") {
        const stopPort = lastLaunch?.port ?? readLock()?.port ?? null;
        const live = await liveRequest("POST", "/shutdown");
        // Deregister on every path (live shutdown or daemon handoff) — a stopped assistant
        // must not leave a 🔌 row in the Ports tab.
        unenrollAssistantPort(stopPort);
        // The boot-log tailer is its own aiti-cmd PTY session (a `tail -f` that never exits on
        // its own): stopping the assistant left it running forever and holding one of the
        // small cmd-pool slots. Only reap it once the assistant actually stopped — a failed
        // stop keeps the log worth watching.
        const reapTailer = async () => {
          const id = lastLaunch?.cmdSessionId;
          if (!id) return;
          const runner = (serverCtx ?? ctx)?.services?.get?.("aiti-cmd.runner") as { kill?: (id: string) => unknown } | undefined;
          try { if (runner?.kill) await runner.kill(id); } catch { /* best effort */ }
          if (lastLaunch) lastLaunch.cmdSessionId = undefined;
        };
        if (live) {
          if (live.status < 400) {
            await reapTailer();
            lastLaunch = null;
            lastAssistantUrls = [];
          }
          return jsonResponse(live.json, live.status);
        }
        // Live unreachable (downtime window/recover): the daemon holds lock port+token and forwards the shutdown
        const rpc = await rpcCaller("upgrade.stop", undefined, resolveSettings(ctx));
        if (rpc?.ok) {
          await reapTailer();
          lastLaunch = null;
          lastAssistantUrls = [];
          return jsonResponse({ source: "daemon", ...(rpc.json as Record<string, unknown>) });
        }
        return jsonResponse({ error: "no live assistant to stop" }, 409);
      }

      // async recover pipeline: detached child writes service-runs/<runId>/events.jsonl
      if (seg === "service" && method === "POST" && ctx.path[1] === "restart-pipeline") {
        const settings = resolveSettings(ctx);
        if (!settings.upgradeConfig) return jsonResponse({ error: "no upgrade config (settings.upgradeConfig)" }, 400);
        const runId = new Date().toISOString().replace(/[-:T]/g, "").replace(/\..+$/, "");
        const runDir = join(homeDir(), ".svc-assistant", "service-runs", runId);
        const child = spawn(process.execPath, [settings.stCli, "service", "__pipeline-run",
          "--config", settings.upgradeConfig, "--run-id", runId], {
 windowsHide: true, detached: true, stdio: "ignore" });
        child.unref();
        return jsonResponse({ handedOff: true, runId, runDir });
      }

      // pipeline progress poll: events + report of the latest (or given) run
      if (seg === "service" && method === "GET" && ctx.path[1] === "pipeline") {
        const runId = ctx.searchParams.get("runId");
        const runsDir = join(homeDir(), ".svc-assistant", "service-runs");
        let dir: string | null = null;
        try {
          if (runId) {
            // runId is a caller-supplied query value: keep it inside the runs root
            // (it is only a timestamp directory name in practice).
            const candidate = resolve(runsDir, runId);
            if (candidate !== runsDir && !candidate.startsWith(runsDir + sep)) {
              return jsonResponse({ error: "invalid runId" }, 400);
            }
            dir = candidate;
          } else {
            dir = readdirSync(runsDir).sort().reverse().map((n) => join(runsDir, n))[0] ?? null;
          }
        } catch {
          dir = null;
        }
        if (!dir || !existsSync(dir)) return jsonResponse({ error: "no pipeline runs" }, 404);
        let events: unknown[] = [];
        let report: unknown = null;
        try {
          events = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean)
            .map((l) => { try { return JSON.parse(l) as unknown; } catch { return null; } }).filter(Boolean);
        } catch { /* no events yet */ }
        try { report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")); } catch { /* running */ }
        return jsonResponse({ runId: basename(dir), events, report, running: !report });
      }

      if (seg === "service" && method === "GET" && ctx.path[1] === "env") {
        // S3: current managed env (from the config's service.install.env) — the edit
        // surface for the panel's key-value form; updateEnv applies + asks restart
        try {
          const cfg = JSON.parse(readFileSync(pathJoin2(resolveSettings(ctx).upgradeConfig), "utf8")) as Record<string, any>;
          const env = { ...(cfg.service?.install?.env || {}), ...(cfg.service?.env || {}) };
          return jsonResponse({ env, restartRequired: true });
        } catch (e) {
          console.error("[aiti-updater] failed to read service env:", e);
          return jsonResponse({ error: "failed to read service env" }, 500);
        }
      }

      if (seg === "service" && method === "POST" && ctx.path[1] === "updateenv") {
        const body = (await readJson(req)) ?? {};
        const env = (body.env && typeof body.env === "object") ? body.env as Record<string, string> : null;
        if (!env) return jsonResponse({ error: "env key-value object required" }, 400);
        const settings = resolveSettings(ctx);
        // daemon-first: service.action updateenv (the daemon handler passes env through)
        const rpc = await rpcCaller("service.action", { verb: "updateenv", config: settings.upgradeConfig, env }, settings);
        if (rpc?.ok) {
          // Forced restart ask after the change (§11.6) — the panel gets restartRequired and prompts; the pipeline route handles it
          return jsonResponse({ ...(rpc.json as Record<string, unknown>), restartRequired: true });
        }
        const r = await spawnRunner(settings.stCli, ["service", "updateenv", "--config", settings.upgradeConfig, "--env", JSON.stringify(env)]);
        return jsonResponse({ ...(JSON.parse((r.stdout || "{}").trim() || "{}") as Record<string, unknown>), restartRequired: true, manager: (JSON.parse((r.stdout || "{}").trim() || "{}") as any).manager }, r.code === 0 ? 200 : 500);
      }

      if (seg === "service" && (method === "GET" || method === "POST")) {
        const verb = ctx.path[1] ?? "";
        if (!SERVICE_VERBS.includes(verb)) return jsonResponse({ error: `unknown service verb: ${verb}` }, 400);
        const settings = resolveSettings(ctx);
        if (!settings.upgradeConfig) return jsonResponse({ error: "no upgrade config (settings.upgradeConfig)" }, 400);
        // restart keeps the CLI pipeline (recover semantics: stop→verify→start→verify; the daemon's
        // serviceAction has no pipeline orchestration); other verbs are daemon-first with CLI fallback.
        const tailParam = verb === "logs" ? ctx.searchParams.get("tail") : null;
        const rpc = await rpcCaller("service.action", {
          verb,
          config: settings.upgradeConfig,
          ...(tailParam ? { tail: parseInt(tailParam, 10) || undefined } : {}),
        }, settings);
        if (rpc?.ok) return jsonResponse(rpc.json);
        const argv = ["service", verb, "--config", settings.upgradeConfig];
        if (verb === "restart") {
          // Standalone service restart: the recover pipeline (stop→verify→start→verify, auto recover-restart)
          argv.push("--restart-pipeline");
        }
        if (verb === "logs" && ctx.searchParams.get("tail")) argv.push("--tail", ctx.searchParams.get("tail")!);
        return stResponse(await spawnRunner(settings.stCli, argv), true);
      }

      return null; // not our path → the host keeps dispatching
    },
  },
};

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await req.text()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export default ext;
