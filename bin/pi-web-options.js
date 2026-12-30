"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isIPv6 } = require("node:net");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseArgs } = require("util");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { normalizeRuntimeChoice } = require("./runtime-preference");

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

const CLI_OPTIONS = {
  port: { type: "string", short: "p" },
  hostname: { type: "string", short: "H" },
  runtime: { type: "string" },
  "no-open": { type: "boolean" },
  help: { type: "boolean", short: "h" },
};

function isEnabled(value) {
  return typeof value === "string" && TRUE_VALUES.has(value.trim().toLowerCase());
}

// URL brackets aren't part of the address passed to server.listen().
function normalizeHostname(hostname) {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return hostname;
  const address = hostname.slice(1, -1);
  return isIPv6(address) ? address : hostname;
}

function normalizePort(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error("Port must be a non-negative integer.");
  }

  const port = Number(value);
  if (!Number.isSafeInteger(port) || port > 65535) {
    throw new Error("Port must be between 0 and 65535.");
  }

  return String(port);
}

// Subcommands and their own options. Matched only as the first argument, so a
// bare `pi-web [options]` still starts the server. `start` is not listed here:
// it takes the full launch options and is handled before this table. `pi` is not
// listed either: everything after it belongs to pi itself (see parseCommandLine).
const COMMAND_OPTIONS = {
  version: {},
  status: {},
  stop: { port: { type: "string", short: "p" } },
  open: { port: { type: "string", short: "p" } },
  update: {
    check: { type: "boolean" },
    download: { type: "boolean" },
    commit: { type: "boolean" },
    rollback: { type: "boolean" },
    "prefetch-status": { type: "boolean" },
    clean: { type: "boolean" },
    json: { type: "boolean" },
    wait: { type: "boolean" },
    to: { type: "string" },
    keep: { type: "string" },
    ref: { type: "string" },
    build: { type: "string" },
    "install-cmd": { type: "string" },
    "dist-dir": { type: "string" },
    "build-env": { type: "string" },
    mode: { type: "string" },
    registry: { type: "string" },
    "no-smoke": { type: "boolean" },
    "pkg-dir": { type: "string" },
  },
};

/** --mode: how the git commit step moves HEAD (auto/ff/pin). */
const UPDATE_MODES = new Set(["auto", "ff", "pin"]);
function normalizeUpdateMode(value) {
  const mode = String(value).trim().toLowerCase();
  if (!UPDATE_MODES.has(mode)) throw new Error(`--mode must be one of: ${[...UPDATE_MODES].join(", ")}`);
  return mode;
}

// --keep <n>: how many previous installs --clean keeps (0 = none).
function normalizeKeep(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error("--keep must be a non-negative integer.");
  }
  const keep = Number(value);
  if (!Number.isSafeInteger(keep)) throw new Error("--keep must be a non-negative integer.");
  return keep;
}

function getHelpText() {
  return `Usage: pi-web [command] [options]

Start the Pi Web UI server, or run one of the commands below.

Commands:
  start [options]            Start the server (same as running pi-web with no command)
  version                    Print the installed Pi Web version (also -v, --version)
  status                     List running Pi Web servers
  stop [--port <port>]       Stop a running server
  open [--port <port>]       Open a running server in the browser
  update [--check]           Self-update via the install channel (npm global / release archive / git)
  update --download          Prefetch an update while the server keeps serving
         [--to <version>]      Prefetch this exact release instead of the current channel
         [--registry <url>]    npm/bun installs: registry override (default: npm config get registry)
         [--ref <git-ref>]     Git checkouts: target ref (default: origin/main)
         [--build <command>]   Git checkouts: build command (default: npm run build, bun run build without npm)
         [--install-cmd <cmd>] Git checkouts: dependency install (default: npm ci, bun install without npm)
         [--dist-dir <name>]   Git checkouts: build output dir (default: .next)
         [--build-env <K=V,..>] Git checkouts: extra build env (PI_WEB_*/NEXT_*/TURBOPACK*/BUN_*)
         [--mode auto|ff|pin]  Git checkouts: how the commit moves HEAD
                               (ff = merge --ff-only, pin = checkout --detach, default auto)
         [--no-smoke]          Git checkouts: skip the throwaway boot of the staged build
         [--wait]              Wait for a prefetch that is already running
  update --commit            Apply the prefetched update (the server must be stopped)
  update --rollback          Point the launcher back at the previous install
  update --prefetch-status   Show the prefetched update state
  update --clean [--keep N]  Remove staged downloads and old installs (default: keep 1)
  update --json              Print one machine-readable result line on stdout
  pi [args...]               Run the pi CLI bundled with this installation (TUI, same version as the
                             web app; auto-starts the pi-web bridge, /web attach)
  <extension> [args...]      Run a command declared by an installed extension (see
                             "Extension commands" below; e.g. pi-web ext --help)
  wrapper --config <file>    (internal) Host a detachable agent process for this installation

Options:
  -p, --port <port>          Server port (default: 30141, or PORT)
  -H, --hostname <host>      Bind hostname (default: 127.0.0.1, or PI_WEB_HOSTNAME)
      --runtime <r>          JavaScript runtime for the server: auto (default: Bun when
                             installed, else Node), bun or node (or PI_WEB_RUNTIME)
      --no-open              Do not open a browser automatically
  -h, --help                 Show this help message and exit

Environment:
  PI_WEB_PI_CLI              pi CLI to run for "pi-web pi" (default: the one bundled with this installation)
  PORT                       Default port when --port is omitted
  PI_WEB_HOSTNAME            Default hostname when --hostname is omitted
  PI_WEB_RUNTIME             Default runtime: auto/bun/node (same as --runtime)
  PI_WEB_NO_OPEN             Set to 1/true/yes/on to disable browser open
  PI_WEB_APP_NAME            PWA manifest name (trimmed; default Pi Web)
  PI_WEB_PASSWORD            Enable browser password login and API Basic Auth
  PI_WEB_ALLOWED_HOSTS       Extra exact proxy/custom hostnames, comma-separated
  PI_WEB_FRAME_ANCESTORS     Other origins allowed to embed Pi Web in an iframe, comma-separated
  PI_WEB_SKIP_VERSION_CHECK  Set to 1 to disable Pi Web update checks
  PI_WEB_IDLE_TIMEOUT_MS     Session idle timeout in ms (0 disables; default 600000)
  PI_WEB_SHUTDOWN_DEADLINE_MS  Shutdown wait for extensions in ms (default 5000)
`;
}

function toParseError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const err = new Error(`${message}\nUse --help to see available options.`);
  err.code = "ERR_PARSE_ARGS_UNKNOWN_OPTION";
  return err;
}

// Returns { command: "start", ...launch options } for a bare launch, or
// { command, help, port?, check? } for a subcommand.
function parseCommandLine(args = process.argv.slice(2), env = process.env) {
  const first = args[0];
  const command = first === "-v" || first === "--version" ? "version" : first;
  // Explicit `pi-web start` is the same launch as a bare `pi-web`, and accepts
  // the same options — documentation and update guides spell it out this way.
  if (command === "start") {
    return { command, ...parseLaunchOptions(args.slice(1), env) };
  }
  if (command === "pi") {
    // Everything after `pi` goes to pi untouched: flags (`--help`, `--model`),
    // `pi install …` style subcommands and a positional prompt all mean what pi
    // says they mean. Parsing here would answer `pi-web pi --help` with our help.
    return { command, help: false, args: args.slice(1) };
  }
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) {
    return { command: "start", ...parseLaunchOptions(args, env) };
  }

  let values;
  try {
    ({ values } = parseArgs({
      args: args.slice(1),
      options: { ...COMMAND_OPTIONS[command], help: { type: "boolean", short: "h" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw toParseError(error);
  }
  if (values.help) return { command, help: true };
  return {
    command,
    help: false,
    port: values.port === undefined ? undefined : normalizePort(values.port),
    check: values.check === true,
    download: values.download === true,
    commit: values.commit === true,
    rollback: values.rollback === true,
    prefetchStatus: values["prefetch-status"] === true,
    clean: values.clean === true,
    json: values.json === true,
    wait: values.wait === true,
    to: values.to,
    keep: values.keep === undefined ? undefined : normalizeKeep(values.keep),
    ref: values.ref,
    build: values.build,
    installCmd: values["install-cmd"],
    distDir: values["dist-dir"],
    buildEnv: values["build-env"],
    mode: values.mode === undefined ? undefined : normalizeUpdateMode(values.mode),
    registry: values.registry,
    smoke: values["no-smoke"] !== true,
    pkgDir: values["pkg-dir"],
  };
}

function parseLaunchOptions(args = process.argv.slice(2), env = process.env) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: CLI_OPTIONS,
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    throw toParseError(error);
  }

  if (values.help) {
    return { help: true };
  }

  if (positionals.length > 0) {
    throw new Error(
      `Unexpected argument(s): ${positionals.join(" ")}\nUse --help to see available options.`,
    );
  }

  return {
    help: false,
    port: normalizePort(values.port ?? env.PORT ?? "30141"),
    hostname: normalizeHostname(values.hostname ?? env.PI_WEB_HOSTNAME ?? "127.0.0.1"),
    runtime: normalizeRuntimeChoice(values.runtime ?? env.PI_WEB_RUNTIME ?? "auto"),
    openBrowser: !values["no-open"] && !isEnabled(env.PI_WEB_NO_OPEN),
  };
}

module.exports = { parseCommandLine, parseLaunchOptions, getHelpText };
