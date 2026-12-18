import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import {
  PI_WEB_PACKAGE,
  bunGlobalBin,
  installCommand,
  installHints,
  installManager,
  installPiWeb,
  installPlan,
  npmGlobalBin,
  openExternal,
  parseRetries,
  resolvePiWebCli,
} from "../src/install.mjs";

test("pi-web entry priority: explicit > env > repo > PATH > global prefixes", () => {
  const exists = () => true;
  const find = (name) => (name === "pi-web" ? "/usr/bin/pi-web" : null);
  assert.equal(resolvePiWebCli({ explicit: "/e/pi-web.js", env: { PI_WEB_CLI: "/v/pi.js" }, repoRoot: "/r", find, exists }).source, "explicit");
  assert.equal(resolvePiWebCli({ explicit: "/e/fake.mjs", exists: () => true }).kind, "js");
  assert.equal(resolvePiWebCli({ explicit: "/e/pi-web", exists: () => true }).kind, "shim");
  assert.throws(() => resolvePiWebCli({ explicit: "/e/missing.js", exists: () => false }), /not found/);
  assert.equal(resolvePiWebCli({ env: { PI_WEB_CLI: "/v/pi.js" }, repoRoot: "/r", find, exists }).source, "env");
  assert.equal(resolvePiWebCli({ env: {}, repoRoot: "/r", find, exists }).source, "repo");
  assert.equal(resolvePiWebCli({ env: {}, repoRoot: "/none", find, exists: (p) => p !== join("/none", "bin", "pi-web.js") }).source, "path");
  assert.equal(resolvePiWebCli({ env: {}, find: () => null, exists, extraDirs: ["/g/bin"] }).source, "global");
  assert.equal(resolvePiWebCli({ env: {}, find: () => null, exists: () => false }), null);
});

test("global bin locations follow the package managers", async () => {
  assert.equal(bunGlobalBin({ env: { BUN_INSTALL: "/opt/bun" } }), join("/opt/bun", "bin"));
  assert.equal(await npmGlobalBin({ platform: "linux", run: async () => ({ code: 0, stdout: "/usr/local\n" }) }), join("/usr/local", "bin"));
  assert.equal(await npmGlobalBin({ platform: "win32", run: async () => ({ code: 0, stdout: "C:\\npm\n" }) }), "C:\\npm");
  assert.equal(await npmGlobalBin({ run: async () => ({ code: 1 }) }), null);
});

test("install manager prefers bun, then npm, else null", () => {
  const env = { PATH: "/bin" };
  assert.equal(installManager({ env, find: (n) => (n === "bun" ? "/b" : null) }), "bun");
  assert.equal(installManager({ env, find: (n) => (n === "npm" ? "/n" : null) }), "npm");
  assert.equal(installManager({ env, find: () => null }), null);
});

test("install plan: use, force, refuse, guide or install", () => {
  assert.deepEqual(installPlan({ hasPiWeb: true }), { action: "use" });
  assert.deepEqual(installPlan({ hasPiWeb: true, installMode: "force", manager: "bun" }), { action: "install", manager: "bun" });
  assert.equal(installPlan({ hasPiWeb: false, installMode: "never" }).action, "error");
  assert.equal(installPlan({ hasPiWeb: false, manager: null }).action, "guide");
  assert.match(installPlan({ hasPiWeb: false, manager: null }).url, /aiti\.pw/);
  const hints = (platform) => installHints(platform).join("\n");
  assert.match(hints("linux"), /apt install nodejs npm/);
  assert.match(hints("darwin"), /brew install bun/);
  assert.match(hints("win32"), /winget install Oven-sh\.Bun/);
  for (const platform of ["linux", "darwin", "win32"]) assert.doesNotMatch(hints(platform), /curl|irm /);
  assert.deepEqual(installPlan({ hasPiWeb: false, manager: "npm" }), { action: "install", manager: "npm" });
});

test("install commands pass the package spec without lifecycle-script flags", () => {
  assert.deepEqual(installCommand("bun"), { cmd: "bun", args: ["install", "-g", "--trust", PI_WEB_PACKAGE] });
  assert.deepEqual(installCommand("npm"), { cmd: "npm", args: ["install", "-g", PI_WEB_PACKAGE] });
  assert.deepEqual(installCommand("bun", { registry: "https://registry.npmjs.org" }).args.slice(-2), [
    "--registry",
    "https://registry.npmjs.org",
  ]);
  assert.throws(() => installCommand("pnpm"), /unknown install manager/);
});

test("--install-retry accepts a count or forever", () => {
  assert.equal(parseRetries(undefined), Infinity);
  assert.equal(parseRetries("forever"), Infinity);
  assert.equal(parseRetries("0"), Infinity);
  assert.equal(parseRetries("3"), 3);
  assert.throws(() => parseRetries("soon"), /positive integer or forever/);
});

test("install retries with exponential backoff until the installer succeeds", async () => {
  const attempts = [];
  const sleeps = [];
  const result = await installPiWeb({
    manager: "bun",
    retries: Infinity,
    run: async (cmd, args) => {
      attempts.push([cmd, args]);
      return { code: attempts.length < 3 ? 1 : 0, stderr: attempts.length < 3 ? "network" : "" };
    },
    sleepFn: async (ms) => sleeps.push(ms),
    log: () => {},
  });
  assert.deepEqual(result, { attempts: 3 });
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(attempts.length, 3);
});

test("install stops at the retry budget", async () => {
  let runs = 0;
  await assert.rejects(
    installPiWeb({
      manager: "npm",
      retries: 2,
      run: async () => {
        runs += 1;
        return { code: 1, stderr: "boom" };
      },
      sleepFn: async () => {},
      log: () => {},
    }),
    /failed after 2 attempt/,
  );
  assert.equal(runs, 2);
});

test("install is cancellable between attempts", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    installPiWeb({ manager: "bun", signal: controller.signal, run: async () => ({ code: 0 }), log: () => {} }),
    /cancelled/,
  );
});

test("openExternal picks the platform opener", () => {
  const calls = [];
  const spawnFn = (cmd, args) => {
    calls.push([cmd, args]);
    return { unref() {} };
  };
  openExternal("https://aiti.pw/guide/install.html", { platform: "linux", spawnFn });
  openExternal("https://aiti.pw/guide/install.html", { platform: "darwin", spawnFn });
  openExternal("https://aiti.pw/guide/install.html", { platform: "win32", spawnFn });
  assert.deepEqual(calls[0], ["xdg-open", ["https://aiti.pw/guide/install.html"]]);
  assert.deepEqual(calls[1], ["open", ["https://aiti.pw/guide/install.html"]]);
  assert.deepEqual(calls[2], ["cmd", ["/c", "start", "", "https://aiti.pw/guide/install.html"]]);
});
