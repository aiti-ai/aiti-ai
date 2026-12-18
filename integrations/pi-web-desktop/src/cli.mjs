// pi-web-desktop CLI main flow: parse -> resolve target -> ensure the local
// server (attach, or start it in the background) -> compose widget argv ->
// spawn the shell and bridge stdio.
//
// Lifecycle: the wrapper stays alive while the window is open, forwarding the
// parent's stdin (shell JSONL control) and the child's stdout (JSONL events) so
// scripts can drive both sides exactly as with the bare shell binary. The
// server is deliberately independent: closing the window leaves it running
// (--stop-on-exit opts out), and the next launch attaches to it. One window per
// --title (default): a second launch hands its control message to the window
// that is already open instead of stacking hidden windows and tray icons.
//
// Interrupts: SIGINT/SIGTERM abort the install loop and the readiness wait, and
// ask the shell to close once it is up. Nothing here polls after readiness.

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  probePiWeb,
  resolveTarget,
  waitUntilReachable,
  DEFAULT_DEV_URL,
  DEFAULT_PROD_URL,
} from "./profiles.mjs";import { buildWidgetArgs, defaultIconPath } from "./args.mjs";
import { resolveWidgetBinary } from "./widget-bin.mjs";
import { findOnPath, resolveRuntime, effectiveRuntime, withPathDirs } from "./runtime.mjs";
import {
  resolvePiWebCli,
  installManager,
  installPiWeb,
  installPlan,
  npmGlobalPrefix,
  openExternal,
  parseRetries,
  userLocalBin,
  bunGlobalBin,
  bunInstallRoot,
} from "./install.mjs";
import { desktopStateDir, stateFileIn, logFileIn, ensureServer, stopServer, serverStatus, formatStatus } from "./server.mjs";
import { serverEnvironment } from "./server-env.mjs";
import { desktopIdentity } from "./desktop-identity.mjs";
import { openStatusWindow } from "./status-window.mjs";
import { acquireInstance } from "./single-instance.mjs";
import { autostartPath, autostartContent, installAutostart, uninstallAutostart, autostartStatus } from "./autostart.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const LAUNCHER_PATH = join(HERE, "..", "bin", "pi-web-desktop.mjs");
const DEFAULT_SERVE_PORT = 30141;
const DEFAULT_TITLE = "pi-web";

export const HELP = `pi-web-desktop — pi-web as a desktop app (aiti-desktop-widget shell)

Usage: pi-web-desktop [--profile dev|prod|auto] [options]

Target:
  --url <u>                load any http(s) URL instead of a profile (remote URLs
                           automatically get --allow-remote)
  --profile <p>            dev | prod | auto (default auto; auto probes dev then prod)
  --dev-url <u>            override the dev instance URL (default ${DEFAULT_DEV_URL})
  --prod-url <u>           override the prod instance URL (default ${DEFAULT_PROD_URL})

Window:
  --width <px> --height <px>   initial size (default 1280x800; later restores win)
  --title <t>              window title (default pi-web; also the geometry and
                           single-instance key)
  --icon <path>            window/taskbar icon (default the bundled pi-web icon)
  --no-icon                keep the shell's embedded default icon
  --display <i|name|primary> [--x X --y Y] [--center]   explicit placement
                           (explicit placement disables geometry restore for this run)
  --zoom <f>               page zoom 0.1..5.0

Tray & state:
  --tray <mode>            auto (default: loopback -> pi-web page tray, remote ->
                           shell tray) | true | false
  --close-to-tray          hide on close instead of exiting (forces the shell tray)
  --single-instance <bool> one window per --title (default true): a second launch
                           shows (or navigates) the open window instead of opening
                           another; false allows several windows
  --persist-geometry <bool>  remember/restore window size & position (default true)
  --state-file <path>      geometry state file (default the shell's app config dir)

Service (local pi-web):
  --serve <mode>           auto (default: attach dev/prod, else start) | attach |
                           start | stop | restart | status | off
                           (stop exits 1 when there was nothing to stop)
  --serve-port <p>         port for a desktop-started server (default ${DEFAULT_SERVE_PORT})
  --runtime <r>            auto (default: bun, else node) | bun | node | <binary path>
  --pi-web-cli <path>      pi-web JS entry (default: env PI_WEB_CLI > repo >
                           PATH > global install)
  --install <mode>         auto (default) | never | force   install pi-web when missing
  --install-registry <u>   registry for that install (default: npm/bun config)
  --install-retry <n|forever>  retry a failed install (default forever; cancel from the
                           status window or with Ctrl-C)
  --log <path>             server log (default <state dir>/logs/pi-web-<port>.log)
  --stop-on-exit           stop the server this run started when the window exits
  --no-window              service action only, do not open the window
  --wait <sec>             readiness wait (default 10 attach / 60 start; 0 = once)
  --start                  legacy: systemd start the matching dev/prod service
  A desktop-started server serves the bare root of a production build: the dev
  shape variables of the launching shell (PI_WEB_BASE_PATH, PI_WEB_DEV_DIST,
  PI_WEB_DIST_DIR, TURBOPACK) are not passed to it.

Desktop integration:
  --install-autostart      start the server at login (user-level, no admin); pins
                           the resolved pi-web entry, runtime and port, and never
                           installs at login
  --uninstall-autostart    remove that entry
  --autostart-status       print whether it is installed

Shell:
  --widget-bin <path>      aiti-desktop-widget binary (default: env > repo build > npm launcher)
  --verbose                print the composed command line and the stop/start decisions
  -h, --help               this help
  --version                print the wrapper version
`;

const BOOLEAN_KEYS = new Set([
  "no-icon",
  "center",
  "help",
  "h",
  "verbose",
  "version",
  "start",
  "no-window",
  "stop-on-exit",
  "close-to-tray",
  "install-autostart",
  "uninstall-autostart",
  "autostart-status",
]);

const VALUE_KEYS = new Set([
  "tray",
  "profile",
  "url",
  "dev-url",
  "prod-url",
  "width",
  "height",
  "title",
  "icon",
  "display",
  "x",
  "y",
  "zoom",
  "persist-geometry",
  "state-file",
  "wait",
  "widget-bin",
  "serve",
  "serve-port",
  "runtime",
  "pi-web-cli",
  "log",
  "install",
  "install-registry",
  "install-retry",
  "single-instance",
]);

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("-")) throw new Error(`unexpected argument ${arg} (try --help)`);
    const key = arg.replace(/^-+/, "");
    if (VALUE_KEYS.has(key)) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`--${key} requires a value`);
      i += 1;
      options[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
      continue;
    }
    if (!BOOLEAN_KEYS.has(key)) throw new Error(`unknown option ${arg} (try --help)`);
    switch (key) {
      case "help":
      case "h":
        options.help = true;
        break;
      case "version":
        options.version = true;
        break;
      case "verbose":
        options.verbose = true;
        break;
      case "no-icon":
        options.icon = false;
        break;
      case "center":
        options.center = true;
        break;
      case "start":
        options.start = true;
        break;
      case "no-window":
        options.noWindow = true;
        break;
      case "stop-on-exit":
        options.stopOnExit = true;
        break;
      case "close-to-tray":
        options.closeToTray = true;
        break;
      case "install-autostart":
        options.installAutostart = true;
        break;
      case "uninstall-autostart":
        options.uninstallAutostart = true;
        break;
      case "autostart-status":
        options.autostartStatus = true;
        break;
      default:
        break;
    }
  }
  return options;
}

function needNumber(options, key) {
  if (options[key] === undefined) return undefined;
  const value = Number(options[key]);
  if (!Number.isFinite(value)) throw new Error(`--${key} expects a number, got ${options[key]}`);
  return value;
}

function bool(options, key, fallback) {
  if (options[key] === undefined) return fallback;
  return !["0", "false", "no", "off"].includes(String(options[key]).toLowerCase());
}

function servePort(options) {
  const port = needNumber(options, "servePort") ?? DEFAULT_SERVE_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--serve-port must be 1..65535, got ${port}`);
  return port;
}

async function startService(profile) {
  if (process.platform !== "linux") {
    throw new Error("--start is only wired for systemd (start pi-web manually elsewhere)");
  }
  const unit = profile === "prod" ? "pi-web.service" : "pi-web-dev.service";
  console.error(`pi-web-desktop: systemctl start ${unit}`);
  const { status } = await spawnSyncAsync("systemctl", ["start", unit]);
  if (status !== 0) throw new Error(`systemctl start ${unit} failed (exit ${status})`);
}

function spawnSyncAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ status: code ?? (signal ? 1 : 0) }));
  });
}

/** Beyond PATH and the repo checkout, where a pi-web entry or a runtime may
 * live: the launcher's own user prefix (`npm install -g --prefix ~/.local`),
 * npm's and Bun's global bin dirs. Desktop and login sessions often have none
 * of them on PATH, so every lookup (entry, bun, node) searches them first. */
async function globalDirs() {
  const npmPrefix = await npmGlobalPrefix().catch(() => null);
  const dirs = [userLocalBin()];
  if (npmPrefix) dirs.push(process.platform === "win32" ? npmPrefix : join(npmPrefix, "bin"));
  dirs.push(bunGlobalBin());
  return { dirs: dirs.filter(Boolean), npmPrefix };
}

/** Resolve the pi-web entry (no runtime yet: a missing one may still be installed). */
async function resolveCli(options) {
  const { dirs, npmPrefix } = await globalDirs();
  const cli = resolvePiWebCli({
    explicit: options.piWebCli,
    repoRoot: REPO_ROOT,
    extraDirs: dirs,
    npmPrefix,
    bunRoot: bunInstallRoot(),
  });
  return { cli, pathDirs: dirs };
}

function resolveRuntimeFor(cli, options, pathDirs = []) {
  const runtime = resolveRuntime({ explicit: options.runtime ?? "auto", pathDirs });
  return cli ? effectiveRuntime(runtime, cli) : runtime;
}

function writable(dir) {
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
async function installPrefix(manager) {
  if (manager !== "npm" || process.platform === "win32") return null;
  const prefix = await npmGlobalPrefix().catch(() => null);
  if (!prefix || writable(prefix)) return null;
  return join(homedir(), ".local");
}

/** A readiness wait whose sleeps are cancelled by SIGINT/SIGTERM and whose
 * probes are identity-aware (used when waiting for someone else's instance). */
function abortableWait(signal) {
  return (candidates, { waitMs, log }) =>
    waitUntilReachable(candidates, {
      waitMs,
      log,
      probe: answersLikePiWeb,
      sleep: (ms) => (signal ? sleep(ms, undefined, { signal }) : sleep(ms)),
    });
}

/** The first-run install gets a small window with progress and a Cancel button
 * (unless --no-window or no shell binary is available). */
async function openInstallStatus(options, { abort, log }) {
  const binary = await resolveWidgetBinary({ explicit: options.widgetBin, verbose: options.verbose });
  if (!binary) return null;
  try {
    return await openStatusWindow({
      binary,
      icon: defaultIconPath(),
      title: "pi-web-desktop-setup",
      log,
      onCancel: (how) => {
        log(`[install] cancelled (${how})`);
        abort();
      },
    });
  } catch (error) {
    log(`[install] status window unavailable: ${error.message}`);
    return null;
  }
}

/** Start (or attach to) the local server, installing pi-web first if needed. */
async function startLocalServer(options, { port, stateFile, signal, abort = () => {}, log = console.log }) {
  const installMode = String(options.install ?? "auto").toLowerCase();
  if (!["auto", "never", "force"].includes(installMode)) throw new Error(`--install expects auto, never or force (got ${options.install})`);
  let { cli, pathDirs } = await resolveCli(options);
  const plan = installPlan({ hasPiWeb: !!cli, installMode, manager: installManager() });
  if (plan.action === "error") throw new Error(plan.error);
  if (plan.action === "guide") {
    const opened = openExternal(plan.url);
    throw new Error(
      `pi-web is not installed and neither bun nor npm was found.${opened ? ` Opened ${plan.url}.` : ""}\n${plan.hints.join("\n")}`,
    );
  }
  if (plan.action === "install") {
    log(`[install] pi-web not found; installing with ${plan.manager}`);
    const view = options.noWindow ? null : await openInstallStatus(options, { abort, log });
    try {
      await installPiWeb({
        manager: plan.manager,
        registry: options.installRegistry,
        prefix: await installPrefix(plan.manager),
        retries: parseRetries(options.installRetry),
        log,
        signal,
        onProgress: view ? (patch) => view.update(patch) : undefined,
      });
      if (view) await view.close();
    } catch (error) {
      if (view) {
        view.update({ phase: /cancelled/.test(error.message) ? "cancelled" : "failed", tail: String(error.message) });
        await sleep(1500);
        await view.close();
      }
      throw error;
    }
    ({ cli, pathDirs } = await resolveCli(options));
    if (!cli) throw new Error("installation finished but pi-web is still not resolvable (check the install log and PATH)");
  }
  // The real runtime's directory leads PATH even when the entry is a shim: the
  // shim's own `#!/usr/bin/env node` must find a Node pi-web can run on.
  const base = resolveRuntime({ explicit: options.runtime ?? "auto", pathDirs });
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
  const env = serverEnvironment(process.env, {
    runtime,
    nodeBin,
    pathDirs: dirs,
    desktop: desktopIdentity({ launcherPath: LAUNCHER_PATH, repoRoot: REPO_ROOT, integrationsDir: join(HERE, "..") }),
  });
  const logFile = options.log ?? logFileIn(dirname(stateFile), port);
  const waitMs = (needNumber(options, "wait") ?? 60) * 1000;
  return ensureServer({
    port,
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

async function stopLocalServer(options, { port, stateFile, log = console.log }) {
  let cli = null;
  let runtime = null;
  let pathDirs = [];
  try {
    ({ cli, pathDirs } = await resolveCli(options));
    runtime = resolveRuntimeFor(cli, options, pathDirs);
  } catch {
    /* no runtime/CLI: the pid fallback still works */
  }
  const result = await stopServer({
    port,
    stateFile,
    runtime: cli ? runtime : null,
    cli: cli ? cli.cli : null,
    cliKind: cli ? cli.kind : "js",
    log,
    debug: options.verbose ? (line) => log(`[verbose] ${line}`) : () => {},
  });
  if (!result.stopped && result.reason) log(`[serve] ${result.reason}`);
  return result;
}

/** A target is attachable when it answers like pi-web or gives no verdict
 * (cold compile, busy, auth-gated). Another service on the port is not. */
async function answersLikePiWeb(url) {
  const identity = await probePiWeb(url);
  return identity === "pi-web" || identity === "unknown";
}

async function attachable(target) {
  const identity = await probePiWeb(target.url);
  return identity === "pi-web" || identity === "unknown" ? { ...target, identity } : null;
}

async function firstAttachable(candidates) {
  for (const candidate of candidates) {
    const hit = await attachable(candidate);
    if (hit) return hit;
  }
  return null;
}

/** SIGINT/SIGTERM: abort long waits, then run the registered teardown. */
function createLifecycle() {
  const controller = new AbortController();
  const hooks = [];
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    onShutdown: (hook) => hooks.push(hook),
    shutdown: () => {
      controller.abort();
      for (const hook of hooks) hook();
    },
  };
}

/** One line to the shell's stdin control channel; a dead pipe is not an error. */
function writeControl(child, payload) {
  if (!child || !child.stdin || child.stdin.writable === false) return;
  const line = typeof payload === "string" ? payload : JSON.stringify(payload);
  try {
    child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
  } catch {
    /* shell already gone */
  }
}

export async function run(argv) {
  const options = parseArgs(argv);
  if (options.version) {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    console.log(`pi-web-desktop ${require("../package.json").version}`);
    return 0;
  }
  if (options.help) {
    console.log(HELP);
    return 0;
  }

  const lifecycle = createLifecycle();
  process.once("SIGINT", lifecycle.shutdown);
  process.once("SIGTERM", lifecycle.shutdown);

  const stateDir = desktopStateDir();
  const stateFile = stateFileIn(stateDir);
  const port = servePort(options);

  if (options.installAutostart || options.uninstallAutostart || options.autostartStatus) {
    const path = autostartPath();
    if (options.autostartStatus) {
      const status = autostartStatus({ path });
      console.log(`${status.installed ? "installed" : "not installed"}: ${status.path}`);
      return 0;
    }
    if (options.uninstallAutostart) {
      uninstallAutostart({ path });
      console.log(`removed ${path}`);
      return 0;
    }
    // Pin what login needs: the resolved pi-web entry and runtime binary and the
    // port, and "never install". A desktop session's PATH is not this shell's
    // PATH, and a login must never start a package install or open a browser tab.
    // The server runs on the resolved runtime; the launcher itself is a Node
    // script and runs on node whenever there is one, whatever the server uses.
    const { cli, pathDirs } = await resolveCli(options);
    if (!cli) throw new Error("--install-autostart needs a resolvable pi-web; install it first or pass --pi-web-cli <path>");
    const runtime = resolveRuntime({ explicit: options.runtime ?? "auto", pathDirs });
    const launcherBin = findOnPath("node", { env: withPathDirs(process.env, pathDirs) }) ?? runtime.bin;
    const content = autostartContent({
      runtimeBin: launcherBin,
      launcherPath: LAUNCHER_PATH,
      logPath: logFileIn(stateDir, port),
      extraArgs: ["--pi-web-cli", cli.cli, "--runtime", runtime.bin, "--serve-port", String(port), "--install", "never"],
    });
    installAutostart({ path, content });
    console.log(`installed ${path}`);
    return 0;
  }

  const serveMode = String(options.serve ?? "auto").toLowerCase();
  if (!["auto", "attach", "start", "stop", "restart", "status", "off"].includes(serveMode)) {
    throw new Error(`--serve expects auto, attach, start, stop, restart, status or off (got ${options.serve})`);
  }
  if (serveMode === "status") {
    console.log(formatStatus(await serverStatus({ port, stateFile })));
    return 0;
  }
  if (serveMode === "stop") {
    const result = await stopLocalServer(options, { port, stateFile });
    return result.stopped ? 0 : 1;
  }
  if (serveMode === "restart") await stopLocalServer(options, { port, stateFile });

  const target = resolveTarget({
    profile: options.profile,
    url: options.url,
    devUrl: options.devUrl,
    prodUrl: options.prodUrl,
  });

  let candidates;
  if (target.profile === "auto") {
    if (options.start) throw new Error("--start needs an explicit --profile (dev or prod)");
    candidates = [
      { profile: "dev", url: options.devUrl ?? DEFAULT_DEV_URL, allowRemote: false },
      { profile: "prod", url: options.prodUrl ?? DEFAULT_PROD_URL, allowRemote: false },
    ];
  } else {
    candidates = [target];
  }

  const waitSeconds = needNumber(options, "wait") ?? 10;
  if (options.start) await startService(candidates[0].profile);

  const reached = target.profile === "auto" ? await firstAttachable(candidates) : await attachable(target);
  const canStart = serveMode === "start" || serveMode === "restart" || (serveMode === "auto" && target.profile === "auto");
  let finalTarget = reached;
  let started = null;
  if (!finalTarget && canStart) {
    started = await startLocalServer(options, { port, stateFile, signal: lifecycle.signal, abort: lifecycle.abort });
    finalTarget = { profile: "desktop", url: started.url, allowRemote: false };
  } else if (!finalTarget) {
    // Waiting for an instance we did not start: a foreign listener must not count.
    finalTarget = target.profile === "auto"
      ? await abortableWait(lifecycle.signal)(candidates, { waitMs: waitSeconds * 1000 })
      : await abortableWait(lifecycle.signal)([target], { waitMs: waitSeconds * 1000 });
  }

  if (options.noWindow) {
    console.log(finalTarget.url);
    return 0;
  }

  const binary = await resolveWidgetBinary({ explicit: options.widgetBin, verbose: options.verbose });
  if (!binary) {
    throw new Error(
      "aiti-desktop-widget binary not found; install it with `npm i -g @aiti-ai/aiti-desktop-widget` " +
        "or point --widget-bin / AITI_DESKTOP_WIDGET_BIN at one",
    );
  }

  // One window per title: the first launch owns the slot; a later one hands its
  // action to the open window (show it, or navigate it to a server it just
  // started) and exits. The shell itself stays multi-instance for widgets.
  const title = options.title ?? DEFAULT_TITLE;
  const control = { child: null };
  let instance = null;
  if (bool(options, "singleInstance", true)) {
    instance = await acquireInstance({
      key: title,
      stateDir,
      onCommand: (message) => writeControl(control.child, message),
      log: (line) => console.error(`pi-web-desktop: ${line}`),
    });
    if (!instance.owned) {
      const action = started && !started.attached ? { cmd: "navigate", url: finalTarget.url } : { cmd: "show" };
      let reply = null;
      try {
        reply = await instance.handOff(action);
      } catch (error) {
        // The owner accepted the connection but broke off: it is alive (it owns
        // the slot), so a second window would still violate the policy. Say what
        // happened and how to get out.
        console.error(
          `pi-web-desktop: window "${title}" is already open but did not accept the hand-off (${error.message}); ` +
            "close it or pass --single-instance false for another window",
        );
        return 2;
      }
      console.error(
        `pi-web-desktop: window "${title}" is already open (pid ${reply?.pid ?? "?"}); ` +
          `${action.cmd === "navigate" ? `navigating it to ${action.url}` : "showing it"} — pass --single-instance false for another window`,
      );
      return 0;
    }
  }

  const args = buildWidgetArgs({
    target: finalTarget,
    options: {
      width: needNumber(options, "width"),
      height: needNumber(options, "height"),
      title,
      icon: options.icon,
      tray: options.tray,
      closeToTray: options.closeToTray === true,
      persistGeometry: bool(options, "persistGeometry", true),
      stateFile: options.stateFile,
      x: needNumber(options, "x"),
      y: needNumber(options, "y"),
      display: options.display,
      center: options.center,
      zoom: needNumber(options, "zoom"),
    },
    iconPath: defaultIconPath(),
  });
  if (options.verbose) {
    console.error(`pi-web-desktop: exec ${JSON.stringify([binary, ...args])}`);
  }

  const child = spawn(binary, args, {
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
  });
  control.child = child;
  // Bridge the parent's stdin into the shell's JSONL control channel. The
  // child's stdin stays open for the launcher's own control messages (show /
  // navigate from a later launch, close on shutdown) even when the parent has
  // no stdin to forward.
  if (!process.stdin.isTTY && process.stdin.readable) {
    const stdin = createInterface({ input: process.stdin, terminal: false });
    stdin.on("line", (line) => writeControl(child, line));
  }
  // Graceful teardown: ask the shell to close (fires CloseRequested so the final
  // geometry lands on disk), then force-kill if it stalls.
  lifecycle.onShutdown(() => {
    writeControl(child, { cmd: "close" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    timer.unref();
  });

  const code = await new Promise((resolve) => {
    child.on("error", (error) => {
      console.error(`pi-web-desktop: cannot spawn ${binary}: ${error.message}`);
      resolve(2);
    });
    child.on("exit", (exitCode) => resolve(exitCode ?? 1));
  });
  control.child = null;
  if (instance) await instance.release();
  if (options.stopOnExit && started && !started.attached) {
    await stopLocalServer(options, { port, stateFile });
  }
  return code ?? 0;
}
