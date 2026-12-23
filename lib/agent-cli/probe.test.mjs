import assert from "node:assert/strict";
import test from "node:test";
import { probeArgv, probeEnv, runVersionProbe, windowsCommand } from "./probe.ts";

test("probe argv is program + programArgs + versionArgs", () => {
  assert.deepEqual(probeArgv({ program: "bun", programArgs: ["/x/omp"], versionArgs: ["--version"] }), ["bun", "/x/omp", "--version"]);
  assert.deepEqual(probeArgv({ program: "/x/cli" }), ["/x/cli", "--version"]);
  assert.deepEqual(probeArgv({ program: "/x/cli", versionArgs: [] }), ["/x/cli"]);
});

test("probe env drops pi-web injections and disables colour/interactivity", () => {
  const env = probeEnv({ PATH: "/bin", HOME: "/home/u", PI_WEB_BASE_PATH: "/dev", AITI_BRIDGE_URL: "x", TERM: "xterm" });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.HOME, "/home/u");
  assert.equal(env.TERM, "xterm");
  assert.equal(env.PI_WEB_BASE_PATH, undefined);
  assert.equal(env.AITI_BRIDGE_URL, undefined);
  assert.equal(env.NO_COLOR, "1");
  assert.equal(env.CI, "1");
});

test("Windows .cmd shims go through cmd.exe with quoted args", () => {
  assert.deepEqual(windowsCommand("/x/cli", ["a"], "linux"), { file: "/x/cli", args: ["a"] });
  assert.deepEqual(windowsCommand("C:\\x\\cli.exe", ["a"], "win32"), { file: "C:\\x\\cli.exe", args: ["a"] });
  const shim = windowsCommand("C:\\x\\cli.cmd", ["two words", "plain"], "win32");
  assert.match(shim.file, /cmd\.exe$/i);
  assert.deepEqual(shim.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(shim.args[3], /"two words"/);
  assert.match(shim.args[3], /plain/);
});

test("a real probe reads the version from output", async () => {
  const result = await runVersionProbe({
    program: process.execPath,
    programArgs: ["-e", "console.log('9.9.9')"],
    versionArgs: [],
  });
  assert.equal(result.version, "9.9.9");
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 0);
});

test("a custom parser sees the raw output", async () => {
  const result = await runVersionProbe({
    program: process.execPath,
    programArgs: ["-e", "console.log('cli v7.8.9 build 1')"],
    versionArgs: [],
    parseVersion: (out) => out.trim().split(" ")[1],
  });
  assert.equal(result.version, "7.8.9");
});

test("a hanging CLI is stopped at the timeout", async () => {
  const started = Date.now();
  const result = await runVersionProbe({
    program: process.execPath,
    programArgs: ["-e", "setTimeout(() => {}, 5000)"],
    versionArgs: [],
    timeoutMs: 300,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.version, null);
  assert.ok(Date.now() - started < 4000);
});

test("output is capped at the byte budget", async () => {
  const result = await runVersionProbe({
    program: process.execPath,
    programArgs: ["-e", "console.log('x'.repeat(10000))"],
    versionArgs: [],
    maxOutputBytes: 100,
  });
  assert.ok(result.output.length <= 100);
});

test("a missing program reports an error instead of throwing", async () => {
  const result = await runVersionProbe({ program: "/definitely/not/a/cli", versionArgs: [] });
  assert.equal(result.version, null);
  assert.ok(result.error);
});
