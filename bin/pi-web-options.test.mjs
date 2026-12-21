import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { getHelpText, parseCommandLine } = require("./pi-web-options.js");

test("`pi-web pi` hands every following argument to pi untouched", () => {
  // Flags pi owns, including its own help: ours must not swallow them.
  assert.deepEqual(parseCommandLine(["pi", "--help"]), { command: "pi", help: false, args: ["--help"] });
  assert.deepEqual(parseCommandLine(["pi", "--model", "opus", "-p", "summarize this"]), {
    command: "pi",
    help: false,
    args: ["--model", "opus", "-p", "summarize this"],
  });
  assert.deepEqual(parseCommandLine(["pi"]), { command: "pi", help: false, args: [] });
  // pi's own package subcommands and positionals pass through too.
  assert.deepEqual(parseCommandLine(["pi", "install", "npm:something"]), {
    command: "pi",
    help: false,
    args: ["install", "npm:something"],
  });
});

test("the other commands keep their parsing", () => {
  assert.deepEqual(parseCommandLine(["status"]), {
    command: "status",
    help: false,
    port: undefined,
    check: false,
    download: false,
    commit: false,
    rollback: false,
    prefetchStatus: false,
    clean: false,
    json: false,
    wait: false,
    to: undefined,
    keep: undefined,
    ref: undefined,
    build: undefined,
    installCmd: undefined,
    distDir: undefined,
    buildEnv: undefined,
    mode: undefined,
    registry: undefined,
    smoke: true,
    pkgDir: undefined,
  });
  assert.equal(parseCommandLine(["update", "--help"]).help, true);
  // A bare launch still starts the server (and rejects unknown flags as before).
  assert.equal(parseCommandLine(["start", "--port", "4000"]).port, "4000");
  assert.throws(() => parseCommandLine(["start", "--nope"]), /Use --help/);

  // --runtime (or PI_WEB_RUNTIME) chooses the server runtime; start only.
  assert.equal(parseCommandLine(["start"]).runtime, "auto");
  assert.equal(parseCommandLine(["start", "--runtime", "bun"]).runtime, "bun");
  assert.equal(parseCommandLine(["start"], { PI_WEB_RUNTIME: "node" }).runtime, "node");
  assert.equal(parseCommandLine(["start", "--runtime", "node"], { PI_WEB_RUNTIME: "bun" }).runtime, "node", "the flag wins");
  assert.throws(() => parseCommandLine(["start", "--runtime", "deno"]), /auto, bun or node/);
  assert.throws(() => parseCommandLine(["status", "--runtime", "bun"]), /Use --help/, "subcommands do not take it");

  // git-channel build spec flags reach the handler as installCmd/distDir/buildEnv
  const spec = parseCommandLine([
    "update", "--download",
    "--install-cmd", "bun install --frozen-lockfile",
    "--dist-dir", ".next-prod",
    "--build-env", "PI_WEB_BASE_PATH=/win,PI_WEB_BUILD_BASEPATH=1",
    "--build", "bun run build:turbopack",
    "--ref", "v0.22.1-aiti.1",
  ]);
  assert.equal(spec.installCmd, "bun install --frozen-lockfile");
  assert.equal(spec.distDir, ".next-prod");
  assert.equal(spec.buildEnv, "PI_WEB_BASE_PATH=/win,PI_WEB_BUILD_BASEPATH=1");
  assert.equal(spec.build, "bun run build:turbopack");
  assert.equal(spec.ref, "v0.22.1-aiti.1");

  // --mode decides how the commit moves HEAD; anything else is rejected here,
  // not in the middle of the stop window.
  assert.equal(parseCommandLine(["update", "--download", "--mode", "pin"]).mode, "pin");
  assert.throws(() => parseCommandLine(["update", "--download", "--mode", "ffo"]), /must be one of/);
});

test("the help text lists the pi command and its runtime override", () => {
  const help = getHelpText();
  assert.match(help, /^ {2}pi \[args\.\.\.\] {3,}Run the pi CLI bundled with this installation/m);
  assert.match(help, /auto-starts the pi-web bridge/);
  assert.match(help, /PI_WEB_PI_CLI/);
  assert.match(help, /--runtime <r>/);
  assert.match(help, /PI_WEB_RUNTIME/);
});
