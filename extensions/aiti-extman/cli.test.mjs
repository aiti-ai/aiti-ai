/**
 * aiti-extman CLI (pi-web ext ...) offline tests.
 *
 * Every case runs against a throwaway HOME + web root: the CLI edits real
 * deployed-state files (extensions dir, disabled-extensions.json, install meta),
 * so the ambient ~/.pi must never be touched. HOME and USERPROFILE are both set
 * for the same reason the host sandbox rule requires it.
 *
 * Run: node --test extensions/aiti-extman/cli.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const run = (await jiti.import("./cli.ts")).default;

const saved = {};
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_WEB_EXTENSIONS_DIR", "PI_WEB_DATA_DIR", "PI_WEB_DEV_DIST", "PI_WEB_DEV_DIR"];
for (const key of ENV_KEYS) saved[key] = process.env[key];

const sandbox = mkdtempSync(join(tmpdir(), "extman-cli-"));
const home = join(sandbox, "home");
const webRoot = join(sandbox, "web");
const extensionsRoot = join(webRoot, "extensions");
const dataRoot = join(webRoot, "data");
const agentDir = join(home, ".pi", "agent");
const sourceDir = join(sandbox, "hello-src");
mkdirSync(extensionsRoot, { recursive: true });
mkdirSync(agentDir, { recursive: true });
mkdirSync(sourceDir, { recursive: true });

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_WEB_EXTENSIONS_DIR = extensionsRoot;
process.env.PI_WEB_DATA_DIR = dataRoot;
delete process.env.PI_WEB_DEV_DIST;
delete process.env.PI_WEB_DEV_DIR;

writeFileSync(
  join(sourceDir, "package.json"),
  JSON.stringify({ name: "@test/hello-ext", version: "1.0.0", aitiExtProtocol: "1.0", piWeb: { protocol: "1.0", extensions: [{ id: "hello-ext", entry: "./index.ts" }] } }, null, 2),
);
writeFileSync(join(sourceDir, "index.ts"), 'export default {\n  id: "hello-ext",\n};\n');

function context(argv) {
  return {
    namespace: "ext",
    argv,
    cwd: sandbox,
    env: process.env,
    port: 30141,
    basePath: "",
    webRoot,
    extensionsRoot,
    dataRoot,
    agentDir,
    piWebVersion: "0.23.0-aiti.2",
    extension: { id: "aiti-extman", dir: sandbox, version: "0.1.33" },
    running: null,
  };
}

test.after(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(sandbox, { recursive: true, force: true });
});

test("install → list → disable → enable → remove, fully offline", async () => {
  assert.equal(await run(context(["install", sourceDir, "--trust", "--no-reconcile", "--no-reload"])), 0);
  const installedDir = join(extensionsRoot, "hello-ext");
  assert.equal(existsSync(join(installedDir, "package.json")), true);
  const meta = JSON.parse(readFileSync(join(installedDir, ".aiti-extman.json"), "utf8"));
  assert.equal(meta.id, "hello-ext");
  assert.equal(meta.kind, "path");

  assert.equal(await run(context(["list"])), 0);

  assert.equal(await run(context(["disable", "hello-ext", "--no-reload"])), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, "disabled-extensions.json"), "utf8")), ["hello-ext"]);

  assert.equal(await run(context(["enable", "hello-ext", "--no-reload"])), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dataRoot, "disabled-extensions.json"), "utf8")), []);

  assert.equal(await run(context(["remove", "hello-ext", "--no-reconcile", "--no-reload"])), 0);
  assert.equal(existsSync(installedDir), false);
});

test("install refuses an untrusted publisher without --trust", async () => {
  // Fresh data root: the previous case already trusted this publisher.
  const previous = process.env.PI_WEB_DATA_DIR;
  process.env.PI_WEB_DATA_DIR = join(sandbox, "data-untrusted");
  try {
    assert.equal(await run(context(["install", sourceDir, "--no-reconcile", "--no-reload"])), 1);
    assert.equal(existsSync(join(extensionsRoot, "hello-ext")), false);
  } finally {
    process.env.PI_WEB_DATA_DIR = previous;
  }
});

test("unknown commands and missing ids fail with exit code 1", async () => {
  assert.equal(await run(context(["nope"])), 1);
  assert.equal(await run(context(["remove"])), 1);
  assert.equal(await run(context(["disable", "aiti-extman", "--no-reload"])), 1);
});

test("status and plugins print without a running instance", async () => {
  assert.equal(await run(context(["status"])), 0);
  assert.equal(await run(context(["plugins", "--json"])), 0);
});

test("reload reports the missing instance instead of pretending", async () => {
  assert.equal(await run(context(["reload"])), 1);
});

test("reload posts to the running instance's base path", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  try {
    const ctx = { ...context(["reload"]), basePath: "/wdev", running: { pid: 1, port: 30142, basePath: "/wdev", url: "http://127.0.0.1:30142", alive: true } };
    assert.equal(await run(ctx), 0);
    assert.deepEqual(calls, [{ url: "http://127.0.0.1:30142/wdev/api/extensions/reload", method: "POST" }]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

async function captureOutput(fn) {
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => out.push(args.join(" "));
  console.error = (...args) => err.push(args.join(" "));
  try {
    const code = await fn();
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("list --json reports the installed row", async () => {
  await run(context(["install", sourceDir, "--trust", "--no-reconcile", "--no-reload"]));
  try {
    const { code, out } = await captureOutput(() => run(context(["list", "--json"])));
    assert.equal(code, 0);
    const rows = JSON.parse(out);
    const row = rows.find((item) => item.id === "hello-ext");
    assert.equal(row.version, "1.0.0");
    assert.equal(row.enabled, true);
    assert.equal(row.source, sourceDir);
  } finally {
    await run(context(["remove", "hello-ext", "--no-reconcile", "--no-reload"]));
  }
});

test("install --id puts the extension under the explicit id", async () => {
  assert.equal(await run(context(["install", sourceDir, "--trust", "--id", "custom-id", "--no-reconcile", "--no-reload"])), 0);
  assert.equal(existsSync(join(extensionsRoot, "custom-id", "package.json")), true);
  await run(context(["remove", "custom-id", "--no-reconcile", "--no-reload"]));
});

test("host-incompatible installs are refused unless overridden", async () => {
  const strict = join(sandbox, "strict-src");
  mkdirSync(strict, { recursive: true });
  writeFileSync(
    join(strict, "package.json"),
    JSON.stringify({ name: "@test/strict-ext", version: "1.0.0", aitiExtProtocol: "1.0", piWeb: { protocol: "1.0", host: ">=99.0.0", extensions: [{ id: "strict-ext", entry: "./index.ts" }] } }, null, 2),
  );
  writeFileSync(join(strict, "index.ts"), 'export default {\n  id: "strict-ext",\n};\n');
  assert.equal(await run(context(["install", strict, "--trust", "--no-reconcile", "--no-reload"])), 1);
  assert.equal(existsSync(join(extensionsRoot, "strict-ext")), false);
  assert.equal(await run(context(["install", strict, "--trust", "--allow-incompatible-host", "--no-reconcile", "--no-reload"])), 0);
  assert.equal(existsSync(join(extensionsRoot, "strict-ext")), true);
  await run(context(["remove", "strict-ext", "--no-reconcile", "--no-reload"]));
});

test("update --check on a path install reports and changes nothing", async () => {
  await run(context(["install", sourceDir, "--trust", "--no-reconcile", "--no-reload"]));
  try {
    const { code, out } = await captureOutput(() => run(context(["update", "--check"])));
    assert.equal(code, 0);
    assert.match(out, /hello-ext/);
    assert.equal(existsSync(join(extensionsRoot, "hello-ext", "package.json")), true);
  } finally {
    await run(context(["remove", "hello-ext", "--no-reconcile", "--no-reload"]));
  }
});

test("registry --json filters the online catalog", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      extensions: [
        { id: "alpha", name: "Alpha", description: "first" },
        { id: "beta", name: "Beta", description: "second" },
      ],
    }),
  });
  try {
    const { code, out } = await captureOutput(() => run(context(["registry", "bet", "--json"])));
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out).map((item) => item.id), ["beta"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("plugins --json compares declarations with settings.json", async () => {
  const pluginSource = join(sandbox, "plugin-src");
  mkdirSync(pluginSource, { recursive: true });
  writeFileSync(
    join(pluginSource, "package.json"),
    JSON.stringify({ name: "@test/plugin-ext", version: "1.0.0", aitiExtProtocol: "1.0", piWeb: { protocol: "1.0", extensions: [{ id: "plugin-ext", entry: "./index.ts" }], piPlugins: ["@test/pi-sample@^1.0.0"] } }, null, 2),
  );
  writeFileSync(join(pluginSource, "index.ts"), 'export default {\n  id: "plugin-ext",\n};\n');
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@test/pi-sample@^1.0.0"] }, null, 2));
  await run(context(["install", pluginSource, "--trust", "--no-reconcile", "--no-reload"]));
  try {
    const { code, out } = await captureOutput(() => run(context(["plugins", "--json"])));
    assert.equal(code, 0);
    const row = JSON.parse(out).find((item) => item.pkg === "@test/pi-sample");
    assert.equal(row.spec, "^1.0.0");
    assert.equal(row.inSync, true);
  } finally {
    await run(context(["remove", "plugin-ext", "--no-reconcile", "--no-reload"]));
  }
});
