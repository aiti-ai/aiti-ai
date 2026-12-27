import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";

const require = createRequire(import.meta.url);
const { chooseServerRuntime, findBun, normalizeRuntimeChoice, reExecPlan, runtimeArgv } = require("./runtime-preference.js");

const deps = (found) => ({
  find: ({ env, platform }) => found,
  usable: () => "1.4.4",
  execPath: "/n/node",
  versions: { node: "22.19.0" },
});

test("the choice is auto, bun or node; anything else is an error", () => {
  assert.equal(normalizeRuntimeChoice(undefined), "auto");
  assert.equal(normalizeRuntimeChoice(" BUN "), "bun");
  assert.throws(() => normalizeRuntimeChoice("deno"), /auto, bun or node/);
});

test("bun is found on PATH or in its install dir; Windows only trusts an .exe", () => {
  const bun = join("/home/u/.bun/bin", "bun");
  assert.equal(findBun({ env: { PATH: "/usr/bin" }, platform: "linux", home: "/home/u", exists: (p) => p === bun }), bun, "~/.bun/bin without PATH");
  assert.equal(findBun({ env: { PATH: "/usr/bin", BUN_INSTALL: "/opt/bun" }, platform: "linux", exists: (p) => p === join("/opt/bun/bin", "bun") }), join("/opt/bun/bin", "bun"));
  // The host splits PATH with its own delimiter, so keep the dir POSIX-shaped here.
  const dir = join("/npm", "bin");
  assert.equal(findBun({ env: { Path: dir }, platform: "win32", exists: (p) => p === join(dir, "bun.cmd") }), null, "a .cmd is not a runtime");
  assert.equal(findBun({ env: { Path: dir }, platform: "win32", exists: (p) => p === join(dir, "bun.cmd") || p === join(dir, "node_modules", "bun", "bin", "bun.exe") }), join(dir, "node_modules", "bun", "bin", "bun.exe"));
  assert.equal(findBun({ env: { PATH: "" }, platform: "linux", exists: () => false }), null);
});

test("auto picks bun when it can run, node otherwise; a refusal is explained", () => {
  assert.equal(chooseServerRuntime({ choice: "auto", ...deps("/b/bun") }).kind, "bun");
  assert.equal(chooseServerRuntime({ choice: "node", ...deps("/b/bun") }).kind, "node", "node never looks for bun");
  const broken = chooseServerRuntime({ choice: "auto", find: () => "/b/bun", usable: () => null });
  assert.equal(broken.kind, "node", "a bun that cannot run falls back silently in auto");
  const refused = chooseServerRuntime({ choice: "bun", find: () => "/b/bun", usable: () => null });
  assert.equal(refused.kind, "node");
  assert.match(refused.reason, /cannot run/);
  assert.match(chooseServerRuntime({ choice: "bun", find: () => null }).reason, /not installed/);
});

test("the re-exec plan only exists for bun, from node, with the launcher itself as argv[0]", () => {
  const bun = { kind: "bun", bin: "/b/bun", version: "1.4.4" };
  assert.deepEqual(reExecPlan(bun, { scriptPath: "/x/bin/pi-web.js", argv: ["start", "-p", "1"] }), {
    cmd: "/b/bun",
    args: ["--bun", "/x/bin/pi-web.js", "start", "-p", "1"],
    version: "1.4.4",
  });
  assert.equal(reExecPlan(bun, { scriptPath: "/x", argv: [], versions: { node: "22.19.0", bun: "1.4.4" } }), null, "already on bun");
  assert.equal(reExecPlan({ kind: "node", bin: "/n/node" }, { scriptPath: "/x", argv: [] }), null);
});

test("runtime argv names the script for node and adds --bun for bun", () => {
  assert.deepEqual(runtimeArgv({ kind: "bun", bin: "/b/bun" }, ["/x/pi-web.js", "stop"]), { cmd: "/b/bun", args: ["--bun", "/x/pi-web.js", "stop"] });
  assert.deepEqual(runtimeArgv({ kind: "node", bin: "/n/node" }, ["/x/pi-web.js"]), { cmd: "/n/node", args: ["/x/pi-web.js"] });
});
