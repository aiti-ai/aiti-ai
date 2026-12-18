// pi-web-desktop CLI main flow: parse -> resolve target -> ensure the local
// server (attach, or start it in the background) -> compose widget argv ->
// spawn the shell and bridge stdio.
//
// Lifecycle: the wrapper stays alive while the window is open, forwarding the
// parent's stdin (shell JSONL control) and the child's stdout (JSONL events) so
// scripts can drive both sides exactly as with the bare shell binary. The
// server is deliberately independent: closing the window leaves it running
// (--stop-on-exit opts out), and the next launch attaches to it.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTarget, waitUntilReachable, probePort, DEFAULT_DEV_URL, DEFAULT_PROD_URL } from "./profiles.mjs";
import { buildWidgetArgs, defaultIconPath } from "./args.mjs";
import { resolveWidgetBinary } from "./widget-bin.mjs";
import { resolveRuntime, effectiveRuntime } from "./runtime.mjs";
import {
  resolvePiWebCli,
  installManager,
  installPiWeb,
  installPlan,
  parseRetries,
  openExternal,
  bunGlobalBin,
  npmGlobalBin,
} from "./install.mjs";
import { desktopStateDir, stateFileIn, logFileIn, ensureServer, stopServer, serverStatus, formatStatus } from "./server.mjs";
import { autostartPath, autostartContent, installAutostart, uninstallAutostart, autostartStatus } from "./autostart.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const LAUNCHER_PATH = join(HERE, "..", "bin", "pi-web-desktop.mjs");
const DEFAULT_SERVE_PORT = 30141;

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
  --title <t>              window title (default pi-web; also the geometry state key)
  --icon <path>            window/taskbar icon (default the bundled pi-web icon)
  --no-icon                keep the shell's embedded default icon
  --display <i|name|primary> [--x X --y Y] [--center]   explicit placement
                           (explicit placement disables geometry restore for this run)
  --zoom <f>               page zoom 0.1..5.0

Tray & state:
  --tray <mode>            auto (default: loopback -> pi-web page tray, remote ->
                           shell tray) | true | false
  --close-to-tray          hide on close instead of exiting (forces the shell tray)
  --persist-geometry <bool>  remember/restore window size & position (default true)
  --state-file <path>      geometry state file (default the shell's app config dir)

Service (local pi-web):
  --serve <mode>           auto (default: attach dev/prod, else start) | attach |
                           start | stop | restart | status | off
  --serve-port <p>         port for a desktop-started server (default ${DEFAULT_SERVE_PORT})
  --runtime <r>            auto (default: bun, else node) | bun | node
  --pi-web-cli <path>      pi-web JS entry (default: env PI_WEB_CLI > repo >
                           PATH > global install)
  --install <mode>         auto (default) | never | force   install pi-web when missing
  --install-registry <u>   registry for that install (default: npm/bun config)
  --install-retry <n|forever>  retry a failed install (default forever; cancellable)
  --log <path>             server log (default <state dir>/logs/pi-web-<port>.log)
  --stop-on-exit           stop the server this run started when the window exits
  --no-window              service action only, do not open the window
  --wait <sec>             readiness wait (default 10 attach / 60 start; 0 = once)
  --start                  legacy: systemd start the matching dev/prod service

Desktop integration:
  --install-autostart      start the server at login (user-level, no admin)
  --uninstall-autostart    remove that entry
  --autostart-status       print whether it is installed

Shell:
  --widget-bin <path>      aiti-desktop-widget binary (default: env > repo build > npm launcher)
  --verbose                print the composed command line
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

/** Resolve the pi-web entry plus the runtime used for a JS entry. */
async function resolveCliAndRuntime(options) {
  const extraDirs = [bunGlobalBin()];
  const npmBin = await npmGlobalBin().catch(() => null);
  if (npmBin) extraDirs.push(npmBin);
  const cli = resolvePiWebCli({ explicit: options.piWebCli, repoRoot: REPO_ROOT, extraDirs });
  const runtime = resolveRuntime({ explicit: options.runtime ?? "auto" });
  return { cli, runtime: cli ? effectiveRuntime(runtime, cli) : runtime };
}

/** Start (or attach to) the local server, installing pi-web first if needed. */
async function startLocalServer(options, { port, stateFile, log = console.log }) {
  let { cli } = await resolveCliAndRuntime(options);
  const installMode = String(options.install ?? "auto").toLowerCase();
  if (!["auto", "never", "force"].includes(installMode)) throw new Error(`--install expects auto, never or force (got ${options.install})`);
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
    await installPiWeb({
      manager: plan.manager,
      registry: options.installRegistry,
      retries: parseRetries(options.installRetry),
      log,
    });
    ({ cli } = await resolveCliAndRuntime(options));
    if (!cli) throw new Error("installation finished but pi-web is still not resolvable (check the install log and PATH)");
  }
  const runtime = resolveRuntime({ explicit: options.runtime ?? "auto" });
  const effective = effectiveRuntime(runtime, cli);
  const logFile = options.log ?? logFileIn(dirname(stateFile), port);
  const waitMs = (needNumber(options, "wait") ?? 60) * 1000;
  return ensureServer({
    port,
    runtime: effective,
    cli: cli.cli,
    cliKind: cli.kind,
    stateFile,
    logFile,
    waitMs,
    log,
  });
}

async function stopLocalServer(options, { port, stateFile, log = console.log }) {
  let cli = null;
  let runtime = null;
  try {
    ({ cli, runtime } = await resolveCliAndRuntime(options));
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
  });
  if (!result.stopped && result.reason) log(`[serve] ${result.reason}`);
  return result;
}

async function firstReachable(candidates) {
  for (const candidate of candidates) {
    if (await probePort(candidate.url)) return candidate;
  }
  return null;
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
    const runtime = resolveRuntime({ explicit: options.runtime ?? "auto" });
    const content = autostartContent({
      runtimeBin: runtime.bin,
      launcherPath: LAUNCHER_PATH,
      logPath: logFileIn(stateDir, port),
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
    await stopLocalServer(options, { port, stateFile });
    return 0;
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

  const reached = target.profile === "auto" ? await firstReachable(candidates) : (await probePort(target.url) ? target : null);
  const canStart = serveMode === "start" || serveMode === "restart" || (serveMode === "auto" && target.profile === "auto");
  let finalTarget = reached;
  let started = null;
  if (!finalTarget && canStart) {
    started = await startLocalServer(options, { port, stateFile });
    finalTarget = { profile: "desktop", url: started.url, allowRemote: false };
  } else if (!finalTarget) {
    finalTarget = target.profile === "auto"
      ? await waitUntilReachable(candidates, { waitMs: waitSeconds * 1000 })
      : await waitUntilReachable([target], { waitMs: waitSeconds * 1000 });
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

  const args = buildWidgetArgs({
    target: finalTarget,
    options: {
      width: needNumber(options, "width"),
      height: needNumber(options, "height"),
      title: options.title,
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
  // Bridge the parent's stdin into the shell's JSONL control channel.
  if (process.stdin.isTTY || !process.stdin.readable) {
    child.stdin.end();
  } else {
    const stdin = createInterface({ input: process.stdin, terminal: false });
    stdin.on("line", (line) => child.stdin.write(`${line}\n`));
    stdin.on("close", () => child.stdin.end());
  }
  // Graceful teardown: ask the shell to close (fires CloseRequested so the final
  // geometry lands on disk), then force-kill if it stalls.
  const shutdown = () => {
    try {
      child.stdin.write('{"cmd":"close"}\n');
    } catch {
      // stdin already ended; fall through to the hard kill below.
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    timer.unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  const code = await new Promise((resolve) => {
    child.on("error", (error) => {
      console.error(`pi-web-desktop: cannot spawn ${binary}: ${error.message}`);
      resolve(2);
    });
    child.on("exit", (exitCode) => resolve(exitCode ?? 1));
  });
  if (options.stopOnExit && started && !started.attached) {
    await stopLocalServer(options, { port, stateFile });
  }
  return code ?? 0;
}
