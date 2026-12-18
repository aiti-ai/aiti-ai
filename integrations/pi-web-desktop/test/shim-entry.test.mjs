import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { resolvePiWebCli } from "../src/install.mjs";

const BUN_JS = "/home/u/.bun/install/global/node_modules/@aiti-ai/pi-web/bin/pi-web.js";

test("a POSIX shim that symlinks to the JS entry is followed: the server runs under the chosen runtime", () => {
  const links = { "/home/u/.bun/bin/pi-web": BUN_JS };
  const found = resolvePiWebCli({
    repoRoot: null,
    platform: "linux",
    env: {},
    exists: (path) => path in links,
    find: () => null,
    extraDirs: ["/home/u/.bun/bin"],
    realpath: (path) => links[path] ?? path,
  });
  assert.deepEqual(found, { cli: BUN_JS, kind: "js", source: "global" });
});

test("a shim that is a plain file (no symlink) stays a shim and runs directly", () => {
  const found = resolvePiWebCli({
    repoRoot: null,
    platform: "linux",
    env: {},
    exists: (path) => path === "/usr/local/bin/pi-web",
    find: () => "/usr/local/bin/pi-web",
    realpath: (path) => path,
  });
  assert.deepEqual(found, { cli: "/usr/local/bin/pi-web", kind: "shim", source: "path" });
});

test("Windows .cmd shims are never followed", () => {
  const shim = join("C:\\n", "pi-web.cmd");
  const found = resolvePiWebCli({
    repoRoot: null,
    platform: "win32",
    env: {},
    exists: (path) => path === shim,
    find: () => null,
    extraDirs: ["C:\\n"],
    realpath: () => {
      throw new Error("must not realpath on Windows");
    },
  });
  assert.deepEqual(found, { cli: shim, kind: "shim", source: "global" });
});

test("an explicit --pi-web-cli / PI_WEB_CLI path is taken literally", () => {
  assert.deepEqual(
    resolvePiWebCli({ explicit: "/opt/pi-web", repoRoot: null, exists: () => true, realpath: () => { throw new Error("must not"); } }),
    { cli: "/opt/pi-web", kind: "shim", source: "explicit" },
  );
  assert.deepEqual(
    resolvePiWebCli({ repoRoot: null, env: { PI_WEB_CLI: "/opt/pi-web.js" }, exists: () => true, realpath: () => { throw new Error("must not"); } }),
    { cli: "/opt/pi-web.js", kind: "js", source: "env" },
  );
});
