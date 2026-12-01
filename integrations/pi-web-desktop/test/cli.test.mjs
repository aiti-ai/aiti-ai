import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "../src/cli.mjs";

test("boolean flags need no value", () => {
  const options = parseArgs(["--verbose", "--no-icon", "--center", "--start"]);
  assert.equal(options.verbose, true);
  assert.equal(options.icon, false);
  assert.equal(options.center, true);
  assert.equal(options.start, true);
});

test("value flags camelCase themselves", () => {
  const options = parseArgs([
    "--profile", "dev",
    "--dev-url", "http://127.0.0.1:39999/dev/",
    "--persist-geometry", "false",
    "--state-file", "/tmp/geo.json",
    "--widget-bin", "/usr/bin/widget",
    "--wait", "3",
    "--width", "1024",
  ]);
  assert.equal(options.profile, "dev");
  assert.equal(options.devUrl, "http://127.0.0.1:39999/dev/");
  assert.equal(options.persistGeometry, "false");
  assert.equal(options.stateFile, "/tmp/geo.json");
  assert.equal(options.widgetBin, "/usr/bin/widget");
  assert.equal(options.wait, "3");
  assert.equal(options.width, "1024");
});

test("missing values and unknown flags fail loudly", () => {
  assert.throws(() => parseArgs(["--profile"]), /requires a value/);
  assert.throws(() => parseArgs(["--frobnicate"]), /unknown option/);
});

test("help and version are recognized flags", () => {
  assert.equal(parseArgs(["--help"]).help, true);
  assert.equal(parseArgs(["-h"]).help, true);
  assert.equal(parseArgs(["--version"]).version, true);
});
