// pi-web-desktop CLI main flow: parse -> resolve target -> wait for the service
// -> compose widget argv -> spawn the shell and bridge stdio.
//
// Lifecycle: the wrapper stays alive while the window is open, forwarding the
// parent's stdin (shell JSONL control) and the child's stdout (JSONL events) so
// scripts can drive both sides exactly as with the bare shell binary.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolveTarget, waitUntilReachable, DEFAULT_DEV_URL, DEFAULT_PROD_URL } from "./profiles.mjs";
import { buildWidgetArgs, defaultIconPath } from "./args.mjs";
import { resolveWidgetBinary } from "./widget-bin.mjs";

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
  --persist-geometry <bool>  remember/restore window size & position (default true)
  --state-file <path>      geometry state file (default the shell's app config dir)

Service:
  --wait <sec>             seconds to wait for the instance (default 10; 0 = probe once)
  --start                  start the systemd service when unreachable (Linux; dev ->
                           pi-web-dev.service, prod -> pi-web.service)

Shell:
  --widget-bin <path>      aiti-desktop-widget binary (default: env > repo build > npm launcher)
  --verbose                print the composed command line
  -h, --help               this help
  --version                print the wrapper version
`;

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("-")) throw new Error(`unexpected argument ${arg} (try --help)`);
    const key = arg.replace(/^-+/, "");
    const needsValue = !["no-icon", "center", "help", "h", "verbose", "version"].includes(key);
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
      case "tray":
      case "profile":
      case "url":
      case "dev-url":
      case "prod-url":
      case "width":
      case "height":
      case "title":
      case "icon":
      case "display":
      case "x":
      case "y":
      case "zoom":
      case "persist-geometry":
      case "state-file":
      case "wait":
      case "start":
      case "widget-bin": {
        const value = argv[i + 1];
        if (value === undefined) throw new Error(`--${key} requires a value`);
        i += 1;
        options[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
        break;
      }
      default:
        throw new Error(`unknown option ${arg} (try --help)`);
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

  const target = resolveTarget({
    profile: options.profile,
    url: options.url,
    devUrl: options.devUrl,
    prodUrl: options.prodUrl,
  });

  // Resolve the concrete instance for auto (probe dev then prod). With --start the
  // auto profile does not know which service to start, so it requires a real profile.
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
  const reached = await waitUntilReachable(candidates, {
    waitMs: waitSeconds * 1000,
    log: options.verbose ? (line) => console.error(`pi-web-desktop: ${line}`) : undefined,
  });
  const finalTarget = target.profile === "auto" ? reached : target;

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
      persistGeometry: bool(options, "persist-geometry", true),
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
  return code ?? 0;
}
