import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { findOnPath, resolveRuntime, serverStartArgv, serverStopArgv, effectiveRuntime } from "../src/runtime.mjs";

const env = { PATH: ["/usr/local/bin", "/usr/bin"].join(process.platform === "win32" ? ";" : ":") };

function finder(found) {
  return (name) => found[name] || null;
}

test("findOnPath tries PATH entries in order", () => {
  const hit = findOnPath("bun", { env, platform: "linux", exists: (p) => p === join("/usr/bin", "bun") });
  assert.equal(hit, join("/usr/bin", "bun"));
});

test("auto prefers bun and falls back to node", () => {
  assert.deepEqual(resolveRuntime({ explicit: "auto", env, find: finder({ bun: "/b/bun", node: "/n/node" }), usable: () => "1.4.4" }), { kind: "bun", bin: "/b/bun", version: "1.4.4" });
  assert.deepEqual(resolveRuntime({ explicit: "auto", env, find: finder({ node: "/n/node" }) }), { kind: "node", bin: "/n/node" });
});

test("an explicit runtime never silently falls back", () => {
  assert.throws(() => resolveRuntime({ explicit: "bun", env, find: finder({ node: "/n/node" }) }), /bun is not on PATH/);
  assert.throws(() => resolveRuntime({ explicit: "node", env, find: finder({}) }), /no JavaScript runtime/);
  assert.throws(() => resolveRuntime({ explicit: "deno", env, find: finder({}) }), /unknown runtime/);
});

test("JS entries run under the selected runtime; shims run directly", () => {
  const bun = { kind: "bun", bin: "/b/bun" };
  const node = { kind: "node", bin: "/n/node" };
  assert.deepEqual(serverStartArgv(bun, { cli: "/x/bin/pi-web.js", kind: "js" }, { port: 30141 }), {
    cmd: "/b/bun",
    args: ["--bun", "/x/bin/pi-web.js", "start", "-p", "30141", "-H", "127.0.0.1", "--no-open"],
  });
  assert.deepEqual(serverStartArgv(node, { cli: "/x/bin/pi-web.js", kind: "js" }, { port: 20341 }), {
    cmd: "/n/node",
    args: ["/x/bin/pi-web.js", "start", "-p", "20341", "-H", "127.0.0.1", "--no-open"],
  });
  const shim = effectiveRuntime(bun, { cli: "/usr/bin/pi-web", kind: "shim" });
  assert.deepEqual(serverStartArgv(shim, { cli: "/usr/bin/pi-web", kind: "shim" }, { port: 30141 }), {
    cmd: "/usr/bin/pi-web",
    args: ["start", "-p", "30141", "-H", "127.0.0.1", "--no-open"],
  });
});

test("stop argv goes through the same launcher", () => {
  assert.deepEqual(serverStopArgv({ kind: "bun", bin: "/b/bun" }, { cli: "/x/pi-web.js", kind: "js" }, { port: 30141 }), {
    cmd: "/b/bun",
    args: ["--bun", "/x/pi-web.js", "stop", "--port", "30141"],
  });
  assert.deepEqual(serverStopArgv({ kind: "shim", bin: "/usr/bin/pi-web" }, { cli: "/usr/bin/pi-web", kind: "shim" }, { port: 30141 }), {
    cmd: "/usr/bin/pi-web",
    args: ["stop", "--port", "30141"],
  });
});
