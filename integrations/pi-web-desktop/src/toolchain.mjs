// pi-web discovery, runtime choice and local server start, shared by the CLI
// (`--serve …`) and the launcher's home UI (`--home`).
//
// Both entry points must make the same decisions on the same machine: where the
// pi-web entry lives, which runtime runs it, what environment the server gets,
// and how a missing pi-web is installed. Keeping one implementation means the
// home UI can never drift from `pi-web-desktop --serve start`.

import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { findOnPath, resolveRuntime, effectiveRuntime, withPathDirs } from "./runtime.mjs";
import {
  bunGlobalBin,
  bunInstallRoot,
  installManager,
  installPiWeb,
  installPlan,
  npmGlobalPrefix,
  parseRetries,
  resolvePiWebCli,
  userLocalBin,
} from "./install.mjs";
import { ensureServer } from "./server.mjs";
import { serverEnvironment } from "./server-env.mjs";
import { waitUntilReachable } from "./profiles.mjs";

/** This package's checkout root (…/aiti-ai): one level above integrations/. */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Beyond PATH and the repo checkout, where a pi-web entry or a runtime may
 * live: the launcher's own user prefix (`npm install -g --prefix ~/.local`),
 * npm's and Bun's global bin dirs. Desktop and login sessions often have none
 * of them on PATH, so every lookup (entry, bun, node) searches them first. */
export async function globalDirs() {
  const npmPrefix = await npmGlobalPrefix().catch(() => null);
  const dirs = [userLocalBin()];
  if (npmPrefix) dirs.push(process.platform === "win32" ? npmPrefix : join(npmPrefix, "bin"));
  dirs.push(bunGlobalBin());
  return { dirs: dirs.filter(Boolean), npmPrefix };
}

/** Resolve the pi-web entry (no runtime yet: a missing one may still be installed). */
export async function resolveCli({ piWebCli } = {}) {
  const { dirs, npmPrefix } = await globalDirs();
  const cli = resolvePiWebCli({
    explicit: piWebCli,
    repoRoot: REPO_ROOT,
    extraDirs: dirs,
    npmPrefix,
    bunRoot: bunInstallRoot(),
  });
  return { cli, pathDirs: dirs };
}

export function resolveRuntimeFor(cli, { runtime } = {}, pathDirs = []) {
  const chosen = resolveRuntime({ explicit: runtime ?? "auto", pathDirs });
  return cli ? effectiveRuntime(chosen, cli) : chosen;
}

export function writable(dir) {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** npm's global prefix is not writable by a plain user on Debian/nodesource
 * Node (/usr/lib/node_modules); `npm install -g` would then fail forever.
 * Redirect such installs to ~/.local, whose bin dir the launcher searches. */
export async function installPrefix(manager) {
  if (manager !== "npm" || process.platform === "win32") return null;
  const prefix = await npmGlobalPrefix().catch(() => null);
  if (!prefix || writable(prefix)) return null;
  return join(homedir(), ".local");
}

/** A readiness wait whose sleeps are cancelled by SIGINT/SIGTERM and whose
 * probes are identity-aware (used when waiting for someone else's instance). */
export function abortableWait(signal, { probe } = {}) {
  return (candidates, { waitMs, log }) =>
    waitUntilReachable(candidates, {
      waitMs,
      log,
      ...(probe ? { probe } : {}),
      sleep: (ms) => (signal ? sleep(ms, undefined, { signal }) : sleep(ms)),
    });
}

/**
 * Make a local pi-web instance answer on `port`, installing pi-web first when
 * it is missing.
 *
 * `installHooks` lets each caller show the install its own way without
 * duplicating the flow:
 *   begin({ abort, log }) → { update(patch), close(), fail(error) } | null
 */
export async function ensureLocalServer({
  port,
  /** URL path of the instance (a dev instance serves under /dev). */
  basePath = "",
  stateFile,
  logFile,
  piWebCli,
  runtime: runtimeChoice,
  install,
  installRegistry,
  installRetry,
  waitMs = 60_000,
  signal,
  abort = () => {},
  openGuide = () => false,
  log = console.log,
  identity = null,
  installHooks = null,
  ensure = ensureServer,
  resolve = resolveCli,
  chooseRuntime = resolveRuntimeFor,
}) {
  const installMode = String(install ?? "auto").toLowerCase();
  if (!["auto", "never", "force"].includes(installMode)) throw new Error(`--install expects auto, never or force (got ${install})`);
  let { cli, pathDirs } = await resolve({ piWebCli });
  const plan = installPlan({ hasPiWeb: !!cli, installMode, manager: installManager() });
  if (plan.action === "error") throw new Error(plan.error);
  if (plan.action === "guide") {
    const opened = openGuide(plan.url);
    throw new Error(
      `pi-web is not installed and neither bun nor npm was found.${opened ? ` Opened ${plan.url}.` : ""}\n${plan.hints.join("\n")}`,
    );
  }
  if (plan.action === "install") {
    log(`[install] pi-web not found; installing with ${plan.manager}`);
    const hooks = await (installHooks?.begin?.({ abort, log }) ?? null);
    try {
      await installPiWeb({
        manager: plan.manager,
        registry: installRegistry,
        prefix: await installPrefix(plan.manager),
        retries: parseRetries(installRetry),
        log,
        signal,
        onProgress: hooks ? (patch) => hooks.update(patch) : undefined,
      });
      await hooks?.close?.();
    } catch (error) {
      await hooks?.fail?.(error);
      throw error;
    }
    ({ cli, pathDirs } = await resolve({ piWebCli }));
    if (!cli) throw new Error("installation finished but pi-web is still not resolvable (check the install log and PATH)");
  }
  const base = resolveRuntime({ explicit: runtimeChoice ?? "auto", pathDirs });
  const runtime = cli ? effectiveRuntime(base, cli) : base;
  const dirs = [
    dirname(base.bin),
    ...(runtime !== base ? [dirname(runtime.bin)] : []),
    ...(cli.kind === "shim" ? [dirname(cli.cli)] : []),
    ...pathDirs,
  ];
  // Under Bun, pi-web still needs a real Node for its npm/npx lookups; look for
  // it where the runtime was found, not only on the session's PATH.
  const nodeBin = findOnPath("node", { env: withPathDirs(process.env, dirs) });
  const env = serverEnvironment(process.env, { runtime, nodeBin, pathDirs: dirs, desktop: identity });
  return ensure({
    port,
    basePath,
    runtime,
    cli: cli.cli,
    cliKind: cli.kind,
    stateFile,
    logFile,
    env,
    waitMs,
    log,
    wait: abortableWait(signal),
  });
}

/** The install guide URL used when no package manager exists (the CLI opens it
 * through openExternal; the pure plan stays side-effect free). */
export const INSTALL_GUIDE = "https://aiti.pw/guide/install.html";

export { delimiter };
