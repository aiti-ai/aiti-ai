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
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isLoopbackUrl, probePiWeb, waitUntilReachable } from "./profiles.mjs";
import { buildWidgetArgs, defaultIconPath } from "./args.mjs";
import { resolveWidgetBinary } from "./widget-bin.mjs";
import { findOnPath, resolveRuntime, withPathDirs } from "./runtime.mjs";
import { openExternal } from "./install.mjs";
import { abortableWait, ensureLocalServer, resolveCli, resolveRuntimeFor } from "./toolchain.mjs";
import { desktopStateDir, stateFileIn, logFileIn, ensureServer, stopServer, serverStatus, formatStatus, spawnDetached, isProcessAlive } from "./server.mjs";
import { serverEnvironment } from "./server-env.mjs";
import { desktopIdentity } from "./desktop-identity.mjs";
import { openStatusWindow } from "./status-window.mjs";
import { acquireInstance } from "./single-instance.mjs";
import { autostartPath, autostartContent, installAutostart, uninstallAutostart, autostartStatus } from "./autostart.mjs";
import { runHome } from "./home.mjs";
import { runUpdateCommand } from "./update.mjs";
import { createOpenFileState, newRequestId, validateOpenFileTarget } from "./open-file.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const LAUNCHER_PATH = join(HERE, "..", "bin", "pi-web-desktop.mjs");
const DEFAULT_SERVE_PORT = 30141;
const DEFAULT_TITLE = "pi-web";

/**
 * Install or remove the per-user login entry that starts the local server
 * headless. Shared by the CLI flags and the home window's Start at login
 * toggle. Pin what login needs: the resolved pi-web entry and runtime binary
 * and the port, and "never install". A desktop session's PATH is not this
 * shell's PATH, and a login must never start a package install or open a
 * browser tab. The server runs on the resolved runtime; the launcher itself is
 * a Node script and runs on node whenever there is one, whatever the server
 * uses.
 */
async function setAutostart(enabled, { options, port, stateDir }) {
  const path = autostartPath();
  if (!enabled) {
    uninstallAutostart({ path });
    return { installed: false, path };
  }
  const { cli, pathDirs } = await resolveCli(options);
  if (!cli) throw new Error("needs a resolvable pi-web; install it first or pass --pi-web-cli <path>");
  const runtime = resolveRuntime({ explicit: options.runtime ?? "auto", pathDirs });
  const launcherBin = findOnPath("node", { env: withPathDirs(process.env, pathDirs) }) ?? runtime.bin;
  const content = autostartContent({
    runtimeBin: launcherBin,
    launcherPath: LAUNCHER_PATH,
    logPath: logFileIn(stateDir, port),
    extraArgs: ["--pi-web-cli", cli.cli, "--runtime", runtime.bin, "--serve-port", String(port), "--install", "never"],
  });
  installAutostart({ path, content });
  return { installed: true, path };
}

export const HELP = `pi-web-desktop — pi-web as a desktop app (aiti-desktop-widget shell)

Usage: pi-web-desktop [--url <u>] [options]

Target:
  --url <u>                load any http(s) URL (remote URLs automatically get
                           --allow-remote); without it the home window lists the
                           instances discovered at runtime

Window:
  --width <px> --height <px>   initial size (default 1280x800; later restores win)
  --title <t>              window title (default pi-web; also the geometry and
                           single-instance key)
  --lang <auto|zh|en>      UI language for the launcher pages (default: the
                           shell's AITI_DESKTOP_LANG, else the page locale)
  --icon <path>            window/taskbar icon (default the bundled pi-web icon)
  --no-icon                keep the shell's embedded default icon
  --display <i|name|primary> [--x X --y Y] [--center]   explicit placement
                           (explicit placement disables geometry restore for this run)
  --zoom <f>               page zoom 0.1..5.0

Home (the shell starts this and shows it):
  --home                   serve the instance list / management UI on a random
                           loopback port and print {"t":"launcher","url":…}
                           (entering an instance prints {"t":"navigate","url":…})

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
  --open-file <path>       open a local *.ppt.html / scene.json when the home
                           window is shown (right-click verb / Open With entry)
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
  --widget-bin <path>      aiti-desktop-widget binary (default: env > packaged shell > repo build > npm launcher)
  --verbose                print the composed command line and the stop/start decisions
  -h, --help               this help
  --version                print the wrapper version

Update (desktop app):
  --update-check           compare this launcher/shell with the channel manifest (JSON)
  --update-stage           download + sha256-verify the matching package
  --update-status          print the staged update
  --update-clear           remove the staged update
  --update-apply           apply it: npm/bun global installs run the package manager,
                           other install shapes print the exact command
  --update-channel <c>     manifest channel (default $PI_WEB_DESKTOP_CHANNEL or stable)
  --update-manifest <u>    manifest URL (default $AITI_DESKTOP_MANIFEST_URL or
                           https://aiti.pw/desktop.json)
`;

const BOOLEAN_KEYS = new Set([
  "no-icon",
  "center",
  "help",
  "h",
  "verbose",
  "version",
  "no-window",
  "stop-on-exit",
  "close-to-tray",
  "install-autostart",
  "uninstall-autostart",
  "autostart-status",
  "home",
  "update-check",
  "update-stage",
  "update-status",
  "update-clear",
  "update-apply",
]);

const VALUE_KEYS = new Set([
  "tray",
  "url",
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
  "lang",
  "pi-web-cli",
  "log",
  "install",
  "install-registry",
  "install-retry",
  "single-instance",
  "update-channel",
  "update-manifest",
  "open-file",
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
      case "home":
        options.home = true;
        break;
      case "update-check":
        options.updateCheck = true;
        break;
      case "update-stage":
        options.updateStage = true;
        break;
      case "update-status":
        options.updateStatus = true;
        break;
      case "update-clear":
        options.updateClear = true;
        break;
      case "update-apply":
        options.updateApply = true;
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

/** Start (or attach to) the local server, installing pi-web first if needed.
 * The install gets a small window with progress and a Cancel button (unless
 * --no-window or no shell binary is available). */
async function startLocalServer(options, { port, stateFile, signal, abort = () => {}, log = console.log }) {
  const logFile = options.log ?? logFileIn(dirname(stateFile), port);
  const waitMs = (needNumber(options, "wait") ?? 60) * 1000;
  return ensureLocalServer({
    port,
    stateFile,
    logFile,
    piWebCli: options.piWebCli,
    runtime: options.runtime,
    install: options.install,
    installRegistry: options.installRegistry,
    installRetry: options.installRetry,
    waitMs,
    signal,
    abort,
    openGuide: (url) => openExternal(url),
    log,
    identity: desktopIdentity({ launcherPath: LAUNCHER_PATH, repoRoot: REPO_ROOT, integrationsDir: join(HERE, ".."), stateDir: dirname(stateFile) }),
    installHooks: {
      begin: async ({ abort: cancel, log: say }) => {
        if (options.noWindow) return null;
        return openInstallStatus(options, { abort: cancel, log: say });
      },
    },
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

/** Claim the single-instance slot, or hand the action to the open window.
 * A slot holder whose spawning shell died (re-parented pid — the --home window
 * awaits forever, so a dead shell orphans it) acks with `orphan`: it releases
 * and exits, and this launch retries the claim instead of handing "show" to a
 * ghost. Bounded retries; no polling beyond the hand-off itself. */
async function claimSlot({ key, stateDir, action, orphaned, onCommand, log, title }) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    // On windows the named-pipe listen can fail with EADDRINUSE while the
    // holder is between connections (or just gone, pipe cleaned up by the
    // OS): retry the claim — either the holder acks the hand-off or the slot
    // frees up for this launch.
    let instance = null;
    try {
      instance = await acquireInstance({ key, stateDir, onCommand, orphaned, log });
    } catch (error) {
      if (["EADDRINUSE", "EEXIST", "EACCES", "EPERM"].includes(error.code ?? "") && attempt < 3) {
        await sleep(300);
        continue;
      }
      throw error;
    }
    if (instance.owned) return { owned: true, instance };
    let reply = null;
    try {
      reply = await instance.handOff(action);
    } catch (error) {
      // The owner accepted the connection but broke off without acking. If it
      // was a ghost mid-release the next attempt claims the slot; otherwise it
      // is a live owner that refused — a second window would still violate the
      // policy, so say what happened and how to get out.
      if (attempt < 3) {
        await sleep(200);
        continue;
      }
      return {
        owned: false,
        refused: new Error(
          `window "${title}" is already open but did not accept the hand-off (${error.message}); ` +
            "close it or pass --single-instance false for another window",
        ),
      };
    }
    if (reply?.orphan) {
      await sleep(150);
      continue;
    }
    return { owned: false, reply, action };
  }
  return { owned: false, exhausted: true };
}

export async function run(argv, { log = console.log } = {}) {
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

  const birthPpid = process.ppid;
  // A ghosted launcher writes to its dead shell's pipe; swallow the EPIPE so
  // it can still release the single-instance slot on the way out.
  process.stdout?.on?.("error", () => {});
  const lifecycle = createLifecycle();
  process.once("SIGINT", lifecycle.shutdown);
  process.once("SIGTERM", lifecycle.shutdown);

  const stateDir = desktopStateDir();
  const stateFile = stateFileIn(stateDir);
  const port = servePort(options);

  // --open-file: only valid for the home flow (--url/--html are not file-sharing).
  let openFileTarget = null;
  if (options.openFile !== undefined) {
    if (options.url || options.html) throw new Error("--open-file cannot be combined with --url/--html");
    const check = validateOpenFileTarget(options.openFile);
    if (!check.ok) throw new Error(`--open-file: ${check.error}`);
    openFileTarget = check;
  }

  if (options.updateCheck || options.updateStage || options.updateStatus || options.updateClear || options.updateApply) {
    return runUpdateCommand(options, { stateDir, launcherPath: LAUNCHER_PATH, repoRoot: REPO_ROOT, log });
  }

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
    try {
      const result = await setAutostart(true, { options, port, stateDir });
      console.log(`installed ${result.path}`);
    } catch (error) {
      throw new Error(`--install-autostart ${error.message}`);
    }
    return 0;
  }

  // The home window is the default entry: it discovers running instances at
  // runtime instead of probing fixed dev/prod ports. Explicit --home still wins.
  const defaultHome = !options.url && !options.noWindow && String(options.serve ?? "auto").toLowerCase() === "auto";
  if (options.home || defaultHome) {
    // A bare terminal run must equal the app icon: detach the shell (which
    // spawns its own launcher for the home UI, tray and back button) and end.
    // The marker tells runs spawned by a shell apart — those keep serving.
    if (process.env.PI_WEB_DESKTOP_UNDER_SHELL !== "1") {
      const binary = await resolveWidgetBinary({ explicit: options.widgetBin, verbose: options.verbose });
      if (!binary) {
        throw new Error(
          "aiti-desktop-widget binary not found; install it with `npm i -g @aiti-ai/aiti-desktop-widget` " +
            "or point --widget-bin / AITI_DESKTOP_WIDGET_BIN at one",
        );
      }
      const appJson = join(HERE, "..", "app.json");
      const shellLog = join(stateDir, "logs", "shell.log");
      const shellArgs = ["--app", appJson, "--close-to-tray"];
      if (options.title) shellArgs.push("--title", options.title);
      if (openFileTarget) shellArgs.push("--open-file", openFileTarget.path);
      log(`[home] detaching the shell (${binary})`);
      spawnDetached(binary, shellArgs, { logFile: shellLog, env: process.env });
      return 0;
    }
    log(`[home] ${process.pid}`);
    // The home window is also one window per title: a second icon click hands
    // "show" to the open one (the shell shows its window) and exits; the shell
    // that started this launcher closes itself when the launcher exits 0
    // without a URL.
    const title = options.title ?? DEFAULT_TITLE;
    const openFileState = createOpenFileState();
    if (openFileTarget) openFileState.set(openFileTarget.path);
    let instance = null;
    if (bool(options, "singleInstance", true)) {
      const claim = await claimSlot({
        key: title,
        stateDir,
        action: openFileTarget
          ? { cmd: "open-file", path: openFileTarget.path, requestId: newRequestId() }
          : { cmd: "show" },
        orphaned: () => !isProcessAlive(birthPpid),
        onCommand: (message, { orphan } = {}) => {
          // A hand-off addressed to a ghost: this shell is gone, so shut the
          // home down and release the slot for the incoming launch. No writes
          // to the dead pipe.
          if (orphan) {
            lifecycle.shutdown();
            return;
          }
          if (!message) return;
          if (message.cmd === "show") process.stdout.write(`${JSON.stringify({ t: "show" })}\n`);
          if (message.cmd === "open-file") {
            const check = validateOpenFileTarget(message.path);
            if (!check.ok) {
              console.error(`pi-web-desktop: ignoring open-file: ${check.error}`);
              return;
            }
            const entry = openFileState.set(check.path, typeof message.requestId === "string" ? message.requestId : undefined);
            // In the --app topology the launcher only talks to the shell over
            // stdout (its stdin is null): forward the pending file there.
            process.stdout.write(`${JSON.stringify({ t: "open-file", path: entry.path, requestId: entry.requestId })}\n`);
          }
        },
        log: (line) => console.error(`pi-web-desktop: ${line}`),
        title,
      });
      if (claim.owned) {
        instance = claim.instance;
      } else {
        console.error(`pi-web-desktop: launcher window "${title}" is already open; showing it`);
        // The decision is final: the entry script exits hard (bin calls
        // process.exit on the returned code) so no leftover handle — the stdin
        // bridge, the control socket — keeps the real launcher alive. run()
        // itself returns so embedders driving it in-process (the tests) keep
        // running and their cleanup hooks still fire.
        return 0;
      }
    }
    try {
      return await runHome(options, {
        stateDir,
        stateFile,
        lifecycle,
        log,
        identity: desktopIdentity({ launcherPath: LAUNCHER_PATH, repoRoot: REPO_ROOT, integrationsDir: join(HERE, ".."), stateDir }),
        openFile: openFileState,
        autostart: {
          status: () => autostartStatus({ path: autostartPath() }),
          set: (enabled) => setAutostart(enabled, { options, port, stateDir }),
        },
      });
    } finally {
      if (instance) await instance.release();
    }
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

  const waitSeconds = needNumber(options, "wait") ?? 10;
  const target = options.url
    ? { profile: "url", url: options.url, allowRemote: !isLoopbackUrl(options.url) }
    : null;

  // Without --url there is nothing to probe: the only target is a server this
  // launcher starts (the home window handles runtime discovery above).
  if (!target && (serveMode === "attach" || serveMode === "off")) {
    throw new Error(`--serve ${serveMode} needs --url (there are no fixed dev/prod ports)`);
  }

  let finalTarget = target ? await attachable(target) : null;
  let started = null;
  if (!finalTarget && (serveMode === "start" || serveMode === "restart" || (!target && serveMode === "auto"))) {
    started = await startLocalServer(options, { port, stateFile, signal: lifecycle.signal, abort: lifecycle.abort });
    finalTarget = { profile: "desktop", url: started.url, allowRemote: false };
  } else if (!finalTarget) {
    // Waiting for an instance we did not start: a foreign listener must not count.
    finalTarget = await abortableWait(lifecycle.signal, { probe: answersLikePiWeb })([target], { waitMs: waitSeconds * 1000 });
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
    const action = started && !started.attached ? { cmd: "navigate", url: finalTarget.url } : { cmd: "show" };
    const claim = await claimSlot({
      key: title,
      stateDir,
      action,
      orphaned: () => !isProcessAlive(birthPpid),
      onCommand: (message) => writeControl(control.child, message),
      log: (line) => console.error(`pi-web-desktop: ${line}`),
      title,
    });
    if (!claim.owned) {
      if (claim.refused) {
        console.error(claim.refused.message);
        return 2;
      }
      console.error(
        `pi-web-desktop: window "${title}" is already open (pid ${claim.reply?.pid ?? "?"}); ` +
          `${action.cmd === "navigate" ? `navigating it to ${action.url}` : "showing it"} — pass --single-instance false for another window`,
      );
      return 0;
    }
    instance = claim.instance;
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
