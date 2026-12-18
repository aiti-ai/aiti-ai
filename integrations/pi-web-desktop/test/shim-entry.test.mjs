import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { entryBehindShim, resolvePiWebCli } from "../src/install.mjs";

const BUN_JS = join("/home/u/.bun", "install", "global", "node_modules", "@aiti-ai", "pi-web", "bin", "pi-web.js");
const NPM_WIN_JS = join("C:\\Users\\u\\AppData\\Roaming\\npm", "node_modules", "@aiti-ai", "pi-web", "bin", "pi-web.js");
const BUN_WIN_JS = join("C:\\Users\\u\\.bun", "install", "global", "node_modules", "@aiti-ai", "pi-web", "bin", "pi-web.js");

test("a shim that is not a symlink is mapped to its package root (npm prefix / bun install root)", () => {
  const posixNpm = join("/usr/local", "lib", "node_modules", "@aiti-ai", "pi-web", "bin", "pi-web.js");
  const exists = (path) => [posixNpm, NPM_WIN_JS, BUN_JS, BUN_WIN_JS].includes(path);
  const bunShim = join("/home/u/.bun/bin", "pi-web");
  // npm on POSIX: shim in <prefix>/bin, package under <prefix>/lib/node_modules.
  assert.equal(entryBehindShim("/usr/local/bin/pi-web", { exists, npmPrefix: "/usr/local", bunRoot: null }), posixNpm);
  // npm on Windows: shim at the prefix root, package under <prefix>/node_modules.
  assert.equal(entryBehindShim("C:\\Users\\u\\AppData\\Roaming\\npm\\pi-web.cmd", { exists, npmPrefix: "C:\\Users\\u\\AppData\\Roaming\\npm", bunRoot: null }), NPM_WIN_JS);
  // bun: a plain-file shim in ~/.bun/bin (POSIX) or an .exe stub (Windows), package under the install root.
  assert.equal(entryBehindShim(bunShim, { exists, npmPrefix: null, bunRoot: "/home/u/.bun" }), BUN_JS);
  assert.equal(entryBehindShim("C:\\Users\\u\\.bun\\bin\\pi-web.exe", { exists, npmPrefix: null, bunRoot: "C:\\Users\\u\\.bun" }), BUN_WIN_JS);
  // nothing known -> null (the caller keeps the shim).
  assert.equal(entryBehindShim("/opt/whatever/pi-web", { exists, npmPrefix: null, bunRoot: null }), null);
});

test("a Windows .cmd shim resolves to the package's JS entry, so the server can run under bun", () => {
  const shim = join("C:\\Users\\u\\AppData\\Roaming\\npm", "pi-web.cmd");
  const found = resolvePiWebCli({
    repoRoot: null,
    platform: "win32",
    env: {},
    exists: (path) => path === shim || path === NPM_WIN_JS,
    find: () => null,
    extraDirs: ["C:\\Users\\u\\AppData\\Roaming\\npm"],
    npmPrefix: "C:\\Users\\u\\AppData\\Roaming\\npm",
    realpath: () => {
      throw new Error("must not realpath on Windows");
    },
  });
  assert.deepEqual(found, { cli: NPM_WIN_JS, kind: "js", source: "global" });
});

test("a POSIX shim that symlinks to the JS entry is followed: the server runs under the chosen runtime", () => {
  const links = { [join("/home/u/.bun/bin", "pi-web")]: BUN_JS };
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

test("Windows .cmd shims are never followed as symlinks, but a .cmd whose package root is unknown stays a shim", () => {
  const shim = join("C:\\n", "pi-web.cmd");
  const found = resolvePiWebCli({
    repoRoot: null,
    platform: "win32",
    env: {},
    exists: (path) => path === shim,
    find: () => null,
    extraDirs: ["C:\\n"],
    npmPrefix: null,
    bunRoot: null,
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
