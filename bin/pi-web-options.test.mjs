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
    registry: undefined,
    smoke: true,
    pkgDir: undefined,
  });
  assert.equal(parseCommandLine(["update", "--help"]).help, true);
  // A bare launch still starts the server (and rejects unknown flags as before).
  assert.equal(parseCommandLine(["start", "--port", "4000"]).port, "4000");
  assert.throws(() => parseCommandLine(["start", "--nope"]), /Use --help/);
});

test("the help text lists the pi command and its runtime override", () => {
  const help = getHelpText();
  assert.match(help, /^ {2}pi \[args\.\.\.\] {3,}Run the pi CLI bundled with this installation/m);
  assert.match(help, /auto-starts the pi-web bridge/);
  assert.match(help, /PI_WEB_PI_CLI/);
});
