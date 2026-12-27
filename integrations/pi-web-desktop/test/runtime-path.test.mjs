import assert from "node:assert/strict";
import test from "node:test";
import { delimiter, join } from "node:path";
import { findOnPath, probeBun, realBinaryBehindShim, resolveRuntime, runtimeCommand, serverStartArgv, serverStopArgv, spawnableCommand, withPathDirs } from "../src/runtime.mjs";

const files = new Set(["/home/u/.bun/bin/bun", "/usr/local/bin/node", "C:\\Users\\u\\bun.exe"]);

function pinned(path) {
  return resolveRuntime({
    explicit: path,
    find: () => null,
    exists: (candidate) => files.has(candidate),
    stat: (candidate) => ({ isFile: () => files.has(candidate) }),
  });
}

test("--runtime accepts a pinned binary path; the kind comes from the file name", () => {
  assert.deepEqual(pinned("/home/u/.bun/bin/bun"), { kind: "bun", bin: "/home/u/.bun/bin/bun" });
  assert.deepEqual(pinned("/usr/local/bin/node"), { kind: "node", bin: "/usr/local/bin/node" });
  assert.deepEqual(pinned("C:\\Users\\u\\bun.exe"), { kind: "bun", bin: "C:\\Users\\u\\bun.exe" });
});

test("a pinned path that is missing or a directory is an error, never a fallback", () => {
  assert.throws(() => pinned("/opt/missing/bun"), /not found or not executable/);
  assert.throws(() => pinned("/home/u"), /not found or not executable/);
  assert.deepEqual(pinned("/home/u/.bun/bin/bun/"), { kind: "bun", bin: "/home/u/.bun/bin/bun" }, "a trailing separator is tolerated");
});

test("a bare word that is not a kind stays an error", () => {
  assert.throws(() => resolveRuntime({ explicit: "deno", find: () => null }), /unknown runtime/);
});

test("a bun that cannot run is never chosen: auto falls back to node, an explicit bun is an error", () => {
  const env = { PATH: "/usr/bin" };
  const find = (name) => (name === "bun" ? "/b/bun" : "/n/node");
  assert.deepEqual(resolveRuntime({ explicit: "auto", env, find, usable: () => null }), { kind: "node", bin: "/n/node" });
  assert.throws(() => resolveRuntime({ explicit: "bun", env, find, usable: () => null }), /cannot run/);
  assert.equal(resolveRuntime({ explicit: "auto", env, find, usable: () => "1.4.4" }).kind, "bun");
});

test("a bun whose Node compatibility is too old for Next.js falls back to node", () => {
  const env = { PATH: "/usr/bin" };
  const find = (name) => (name === "bun" ? "/b/bun" : "/n/node");
  const probe = (version, node) => (_bin, args) => ({ status: 0, stdout: `${args[0] === "--version" ? version : node}\n` });
  const calls = [];
  const counted = (version, node) => (_bin, args) => {
    calls.push(args[0]);
    return { status: 0, stdout: `${args[0] === "--version" ? version : node}\n` };
  };
  assert.equal(probeBun("/x/bun-ok", { run: counted("1.4.4", "26.3.0") }), "1.4.4");
  probeBun("/x/bun-ok", { run: () => { calls.push("cached"); return { status: 0, stdout: "9.9.9\n" }; } });
  assert.deepEqual(calls, ["--version", "-e"], "version and compatibility are probed once per binary");
  assert.equal(probeBun("/x/bun-old", { run: probe("1.0.20", "20.8.0") }), null, "macOS 11's Bun 1.0.20 reports Node 20.8.0: too old for Next.js 16");
  assert.equal(probeBun("/x/bun-broken-compat", { run: (_bin, args) => ({ status: args[0] === "--version" ? 0 : 1, stdout: "1.4.4\n" }) }), null);
  const usable = (bin) => probeBun(bin, { run: probe("1.0.20", "20.8.0") });
  assert.deepEqual(resolveRuntime({ explicit: "auto", env, find, usable }), { kind: "node", bin: "/n/node" });
  assert.throws(() => resolveRuntime({ explicit: "bun", env, find, usable }), /cannot run/);
});

test("bun installed in ~/.bun/bin but not on PATH is still found through pathDirs (desktop sessions)", () => {
  const bunBin = join("/home/u/.bun/bin", "bun");
  const nodeBin = join("/usr/bin", "node");
  // Windows candidates carry .exe.
  const exe = (path) => (process.platform === "win32" ? `${path}.exe` : path);
  const env = { PATH: ["/usr/bin", "/bin"].join(delimiter) };
  const exists = (path) => [exe(bunBin), exe(nodeBin)].includes(path);
  // PATH alone: node wins because bun is invisible.
  assert.deepEqual(resolveRuntime({ explicit: "auto", env, exists, find: (name, { env: e }) => findOnPath(name, { env: e, exists }) }), { kind: "node", bin: exe(nodeBin) });
  // with the dir on the search path: bun is preferred, as on a machine that has it.
  assert.deepEqual(resolveRuntime({ explicit: "auto", env, exists, usable: () => "1.4.4", pathDirs: ["/home/u/.bun/bin"], find: (name, { env: e }) => findOnPath(name, { env: e, exists }) }), { kind: "bun", bin: exe(bunBin), version: "1.4.4" });
  // an explicit --runtime bun also looks there.
  assert.deepEqual(resolveRuntime({ explicit: "bun", env, exists, usable: () => "1.4.4", pathDirs: ["/home/u/.bun/bin"], find: (name, { env: e }) => findOnPath(name, { env: e, exists }) }), { kind: "bun", bin: exe(bunBin), version: "1.4.4" });
  assert.deepEqual(withPathDirs({ PATH: "/b" }, ["/a", "/b"]), { PATH: ["/a", "/b"].join(delimiter) });
});

test("Windows: the extensionless npm script is never a candidate, .exe wins over .cmd", () => {
  // A POSIX-shaped dir keeps the PATH split host-neutral; only `platform` is forced.
  const dir = join("/npm", "bin");
  const env = { Path: dir };
  const exists = (path) => [join(dir, "bun"), join(dir, "bun.cmd"), join(dir, "bun.exe")].includes(path);
  assert.equal(findOnPath("bun", { env, platform: "win32", exists }), join(dir, "bun.exe"));
  const onlyCmd = (path) => path === join(dir, "bun") || path === join(dir, "bun.cmd");
  assert.equal(findOnPath("bun", { env, platform: "win32", exists: onlyCmd }), join(dir, "bun.cmd"));
  // on POSIX the plain name is the candidate and the .cmd files are invisible
  assert.equal(findOnPath("bun", { env, platform: "linux", exists: onlyCmd }), join(dir, "bun"));
  assert.equal(findOnPath("bun", { env, platform: "linux", exists: (path) => path === join(dir, "bun.cmd") }), null);
});

test("Windows: a bun.cmd shim resolves to the bun.exe the npm package ships behind it", () => {
  const prefix = join("C:", "Users", "u", "AppData", "Roaming", "npm");
  const realExe = join(prefix, "node_modules", "bun", "bin", "bun.exe");
  assert.equal(realBinaryBehindShim(join(prefix, "bun.cmd"), { exists: (path) => path === realExe }), realExe);
  assert.equal(realBinaryBehindShim(join(prefix, "bun.cmd"), { exists: () => false }), join(prefix, "bun.cmd"), "nothing behind: the shim stays");
  assert.equal(realBinaryBehindShim(join(prefix, "bun.exe"), { exists: () => false }), join(prefix, "bun.exe"), "a plain binary is untouched");
});

test("Windows: a leftover .cmd shim is spawned through cmd.exe with cmd quoting", () => {
  assert.deepEqual(runtimeCommand("C:\\r\\bun.exe", ["--bun", "x.js"]), { cmd: "C:\\r\\bun.exe", args: ["--bun", "x.js"] });
  const wrapped = runtimeCommand("C:\\Program Files\\npm\\pi-web.cmd", ["stop", "--port", "30141"]);
  assert.equal(wrapped.cmd.toLowerCase(), (process.env.ComSpec || "cmd.exe").toLowerCase());
  assert.deepEqual(wrapped.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(wrapped.args[3], '""C:\\Program Files\\npm\\pi-web.cmd" stop --port 30141"');
  const shim = { kind: "shim", bin: "C:\\n\\pi-web.cmd" };
  assert.equal(serverStartArgv(shim, { cli: shim.bin, kind: "shim" }, { port: 1 }).cmd.toLowerCase(), (process.env.ComSpec || "cmd.exe").toLowerCase());
  assert.equal(serverStopArgv(shim, { cli: shim.bin, kind: "shim" }, { port: 1 }).args[3], '"C:\\n\\pi-web.cmd stop --port 1"');
  // the wrapper only works with a verbatim command line (Node would escape the quotes)
  assert.equal(serverStartArgv(shim, { cli: shim.bin, kind: "shim" }, { port: 1 }).windowsVerbatimArguments, true);
  assert.equal(serverStartArgv({ kind: "node", bin: "/n/node" }, { cli: "/x/pi-web.js", kind: "js" }, { port: 1 }).windowsVerbatimArguments, undefined);
});

test("Windows: a bare command name resolves to the .exe behind a .cmd shim; paths pass through", () => {
  const dir = join("/npm", "bin");
  const exe = join(dir, "node_modules", "bun", "bin", "bun.exe");
  const exists = (path) => [join(dir, "bun.cmd"), exe].includes(path);
  assert.equal(spawnableCommand("bun", { platform: "win32", env: { Path: dir }, exists }), exe);
  assert.equal(spawnableCommand("bun", { platform: "linux", env: {}, exists }), "bun");
  assert.equal(spawnableCommand("C:\\x\\bun.exe", { platform: "win32", env: {}, exists }), "C:\\x\\bun.exe");
  assert.equal(spawnableCommand("missing", { platform: "win32", env: { Path: dir }, exists: () => false }), "missing", "unresolved names are left for spawn to report");
});
