// pi-web discovery and, when it is missing, background installation.
//
// The desktop launcher is only a window + a local server supervisor: it does
// not ship the server. On a fresh machine it installs @aiti-ai/pi-web with the
// tooling that exists, preferring Bun over npm, and only sends the user to the
// install page when neither is available.
//
// Retry policy: the user explicitly asked for a background self-check "until
// it succeeds". This is the documented exception to the no-polling rule: the
// loop is driven by installer child-process exits (not a state poll), backs off
// exponentially, and is cancelled when the launcher goes away.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { findOnPath } from "./runtime.mjs";
import { runCommand } from "./exec.mjs";

export const PI_WEB_PACKAGE_NAME = "@aiti-ai/pi-web";
export const PI_WEB_PACKAGE = `${PI_WEB_PACKAGE_NAME}@latest`;
export const INSTALL_PAGE = "https://aiti.pw/guide/install.html";
/** What to tell the user when neither bun nor npm exists. Package-manager
 * commands per platform; no curl one-liners. */
export function installHints(platform = process.platform) {
  if (platform === "win32") {
    return [
      "Install bun:  winget install Oven-sh.Bun        (https://bun.sh)",
      "Install Node: winget install OpenJS.NodeJS.LTS  (https://nodejs.org)",
    ];
  }
  if (platform === "darwin") {
    return [
      "Install bun:  brew install bun    (https://bun.sh)",
      "Install Node: brew install node   (https://nodejs.org)",
    ];
  }
  return [
    "Install bun:  https://bun.sh  (or your distro package / brew)",
    "Install Node: sudo apt install nodejs npm  (https://nodejs.org)",
  ];
}

/** The pi-web entry point, if any: explicit flag > env > repo checkout >
 * PATH > global install prefixes. The goal is always the package's JS entry:
 * a POSIX package-manager shim is a symlink and gets followed; a shim that is
 * not a symlink (a plain file, a Windows .cmd/.exe stub) is mapped to the
 * package root it was generated from. Running the entry — not the shim — is
 * what lets the chosen runtime (`bun --bun` / node) be used instead of the
 * shim's `#!/usr/bin/env node`, which may resolve to a Node too old for pi-web
 * or simply to the slower runtime. */
export function resolvePiWebCli({
  explicit,
  env = process.env,
  repoRoot,
  platform = process.platform,
  exists = existsSync,
  find = findOnPath,
  realpath = realpathSync,
  npmPrefix = null,
  bunRoot = null,
  extraDirs = [],
} = {}) {
  const shimNames = platform === "win32" ? ["pi-web.cmd", "pi-web.exe", "pi-web"] : ["pi-web"];
  const isJsEntry = (path) => /\.(?:mjs|cjs|js)$/i.test(String(path));
  const jsEntry = (path, source) => ({ cli: path, kind: isJsEntry(path) ? "js" : "shim", source });
  const discovered = (path, source) => {
    let entry = null;
    if (platform !== "win32") {
      try {
        entry = realpath(path);
      } catch {
        entry = null;
      }
    }
    if (!isJsEntry(entry)) entry = entryBehindShim(path, { exists, npmPrefix, bunRoot }) || entry || path;
    return jsEntry(entry, source);
  };
  if (explicit) {
    if (!exists(explicit)) throw new Error(`--pi-web-cli not found: ${explicit}`);
    return jsEntry(explicit, "explicit");
  }
  if (env.PI_WEB_CLI) {
    if (!exists(env.PI_WEB_CLI)) throw new Error(`PI_WEB_CLI not found: ${env.PI_WEB_CLI}`);
    return jsEntry(env.PI_WEB_CLI, "env");
  }
  if (repoRoot) {
    const local = join(repoRoot, "bin", "pi-web.js");
    if (exists(local)) return jsEntry(local, "repo");
  }
  const onPath = find("pi-web", { env, platform });
  if (onPath) return discovered(onPath, "path");
  for (const dir of extraDirs) {
    if (!dir) continue;
    for (const name of shimNames) {
      const candidate = join(dir, name);
      if (exists(candidate)) return discovered(candidate, "global");
    }
  }
  return null;
}

/** Bun's install root: $BUN_INSTALL, else ~/.bun. */
export function bunInstallRoot({ env = process.env, home = homedir() } = {}) {
  return env.BUN_INSTALL || join(home, ".bun");
}

/** Where `bun install -g` writes shims. */
export function bunGlobalBin({ env = process.env, home = homedir() } = {}) {
  return join(bunInstallRoot({ env, home }), "bin");
}

/** The package's JS entry behind a shim that is not a symlink. npm keeps the
 * package under `<prefix>/lib/node_modules` on Unix (shims in `<prefix>/bin`)
 * and `<prefix>/node_modules` on Windows (shims at the prefix root); bun keeps
 * it under `<BUN_INSTALL>/install/global/node_modules`. Returns null when no
 * known layout holds. */
export function entryBehindShim(shim, { exists = existsSync, npmPrefix = null, bunRoot = null } = {}) {
  const binDir = dirname(shim);
  const tail = [PI_WEB_PACKAGE_NAME, "bin", "pi-web.js"];
  const candidates = [
    join(binDir, "node_modules", ...tail),
    join(binDir, "..", "lib", "node_modules", ...tail),
    join(binDir, "..", "node_modules", ...tail),
    npmPrefix ? join(npmPrefix, "lib", "node_modules", ...tail) : null,
    npmPrefix ? join(npmPrefix, "node_modules", ...tail) : null,
    bunRoot ? join(bunRoot, "install", "global", "node_modules", ...tail) : null,
  ].filter(Boolean);
  return candidates.find((candidate) => exists(candidate)) || null;
}

/** Where `npm install -g` writes shims (Windows keeps them at the prefix root). */
export async function npmGlobalBin({ platform = process.platform, run = runCommand } = {}) {
  const prefix = await npmGlobalPrefix({ run });
  if (!prefix) return null;
  return platform === "win32" ? prefix : join(prefix, "bin");
}

/** npm's global prefix (`npm prefix -g`), or null when npm cannot answer. */
export async function npmGlobalPrefix({ run = runCommand } = {}) {
  const result = await run("npm", ["prefix", "-g"]);
  if (result.code !== 0) return null;
  const prefix = String(result.stdout || "").trim().split("\n").pop() || "";
  return prefix || null;
}

/** The launcher's own user prefix (`npm install -g --prefix ~/.local`): its bin
 * dir is searched alongside PATH and the tool's global dirs. */
export function userLocalBin({ env = process.env, home = homedir() } = {}) {
  return join(env.XDG_DATA_HOME || join(home, ".local"), "bin");
}

/** Install tool to use: Bun first, then npm, else null (open the install page). */
export function installManager({ env = process.env, platform = process.platform, find = findOnPath } = {}) {
  if (find("bun", { env, platform })) return "bun";
  if (find("npm", { env, platform })) return "npm";
  return null;
}

/** Decide what to do when the launcher needs pi-web. Pure so every branch is
 * testable without touching the machine's package managers. */
export function installPlan({ hasPiWeb, installMode = "auto", manager, platform = process.platform } = {}) {
  if (hasPiWeb && installMode !== "force") return { action: "use" };
  if (installMode === "never") {
    return { action: "error", error: "pi-web is not installed and --install never was given" };
  }
  if (!manager) return { action: "guide", url: INSTALL_PAGE, hints: installHints(platform) };
  return { action: "install", manager };
}

/** The exact install invocation. Bun blocks dependency lifecycle scripts by
 * default, so the install is trusted explicitly (node-pty's native build).
 * `prefix` redirects the install when npm's global prefix is not writable. */
export function installCommand(manager, { registry, prefix = null } = {}) {
  if (manager === "bun") {
    const args = ["install", "-g", "--trust", PI_WEB_PACKAGE];
    if (registry) args.push("--registry", registry);
    return { cmd: "bun", args };
  }
  if (manager === "npm") {
    const args = ["install", "-g"];
    if (prefix) args.push("--prefix", prefix);
    args.push(PI_WEB_PACKAGE);
    if (registry) args.push("--registry", registry);
    return { cmd: "npm", args };
  }
  throw new Error(`unknown install manager ${manager}`);
}

/** Parse --install-retry: a positive integer, or "forever". */
export function parseRetries(value, fallback = Infinity) {
  if (value === undefined || value === "") return fallback;
  const text = String(value).trim().toLowerCase();
  if (text === "forever" || text === "0") return Infinity;
  const count = Number(text);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`--install-retry expects a positive integer or forever, got ${value}`);
  return count;
}

/** Open a URL in the user's browser (no shell interpolation). */
export function openExternal(url, { platform = process.platform, spawnFn = spawn } = {}) {
  const cmd = platform === "win32" ? "cmd" : platform === "darwin" ? "open" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawnFn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    // A missing opener is emitted asynchronously; without a listener it would
    // crash the launcher instead of just failing to open a page.
    child.once?.("error", () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

/** Run the installer until it succeeds, the retry budget is spent, or the
 * caller cancels (the backoff sleeps reject on `signal`). `run` defaults to a
 * real child process; tests inject it. */
export async function installPiWeb({
  manager,
  registry,
  prefix = null,
  retries = Infinity,
  run = (cmd, args) => runCommand(cmd, args),
  sleepFn = sleep,
  log = console.log,
  signal,
  onProgress = () => {},
  backoffMs = (attempt) => Math.min(60_000, 1_000 * 2 ** Math.min(attempt - 1, 6)),
} = {}) {
  const { cmd, args } = installCommand(manager, { registry, prefix });
  for (let attempt = 1; ; attempt += 1) {
    if (signal?.aborted) {
      onProgress({ phase: "cancelled", attempt: attempt - 1 });
      throw new Error("pi-web install cancelled");
    }
    // The status window mirrors each attempt: installing → retrying (with the
    // next delay) → done | failed | cancelled.
    onProgress({ phase: "installing", attempt, delayMs: 0, tail: "", message: `${cmd} ${args.join(" ")}` });

    log(`[install] attempt ${attempt}: ${cmd} ${args.join(" ")}`);
    const result = await run(cmd, args);
    if (result.code === 0) {
      log("[install] pi-web installed");
      onProgress({ phase: "done", attempt, delayMs: 0, tail: "" });
      return { attempts: attempt };
    }
    const tail = String(result.stderr || result.stdout || "").trim().split("\n").slice(-3).join("\n");
    if (tail) log(`[install] output: ${tail}`);
    if (attempt >= retries) {
      onProgress({ phase: "failed", attempt, delayMs: 0, tail });
      throw new Error(`pi-web install failed after ${attempt} attempt(s) (exit ${result.code})`);
    }
    const delay = backoffMs(attempt);
    log(`[install] failed (exit ${result.code}); retrying in ${Math.round(delay / 1000)}s`);
    onProgress({ phase: "retrying", attempt, delayMs: delay, tail });
    try {
      await sleepFn(delay, undefined, { signal });
    } catch (error) {
      if (signal?.aborted) {
        onProgress({ phase: "cancelled", attempt });
        throw new Error("pi-web install cancelled");
      }
      throw error;
    }
  }
}
