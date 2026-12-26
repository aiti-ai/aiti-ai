import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cli = require("./pi-web-ext-cli.js");

function tempTree() {
  const root = mkdtempSync(join(tmpdir(), "pi-web-ext-cli-"));
  const extensions = join(root, "extensions");
  mkdirSync(extensions, { recursive: true });
  return { root, extensions, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function addExtension(extensions, dir, { id = dir, version = "1.0.0", cli: cliList = [{ name: "hello", entry: "./cli.mjs" }] } = {}) {
  const extDir = join(extensions, dir);
  mkdirSync(extDir, { recursive: true });
  writeFileSync(
    join(extDir, "package.json"),
    JSON.stringify({ name: `@test/${dir}`, version, piWeb: { extensions: [{ id, entry: "./index.ts" }], cli: cliList } }, null, 2),
  );
  for (const item of cliList) {
    if (item.create === false) continue;
    const entry = join(extDir, item.entry);
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "export default async () => 0;\n");
  }
  return extDir;
}

const noRecords = { listRunRecords: async () => [], probe: async () => null };

test("resolveTarget: port and base-path defaults and overrides", async () => {
  const base = resolve(tmpdir(), "pi-web-ext-cli-unit");
  const env = { PI_WEB_EXTENSIONS_DIR: join(base, "extensions") };
  const plain = await cli.resolveTarget([], env, noRecords);
  assert.equal(plain.port, 30141);
  assert.equal(plain.basePath, "");
  assert.equal(plain.webRoot, base);
  assert.equal(plain.extensionsRoot, join(base, "extensions"));
  assert.equal(plain.dataRoot, join(base, "data"));

  const explicit = await cli.resolveTarget(["--port", "4567", "--base-path", "/win/"], env, noRecords);
  assert.equal(explicit.port, 4567);
  assert.equal(explicit.basePath, "/win");

  const fromEnv = await cli.resolveTarget([], { ...env, PORT: "9999", PI_WEB_BASE_PATH: "/dev" }, noRecords);
  assert.equal(fromEnv.port, 9999);
  assert.equal(fromEnv.basePath, "/dev");
});

test("resolveTarget: a matching run record supplies root, data root and base path", async () => {
  const runRoot = resolve(tmpdir(), "pi-web-ext-cli-run");
  const otherRoot = resolve(tmpdir(), "pi-web-ext-cli-other");
  const record = {
    pid: 10,
    port: 30142,
    url: "http://127.0.0.1:30142",
    basePath: "/wdev",
    webRoot: runRoot,
    extensionsRoot: join(runRoot, "extensions"),
    dataRoot: join(runRoot, "data"),
  };
  const target = await cli.resolveTarget(["--port", "30142"], {}, { listRunRecords: async () => [record], probe: async () => null });
  assert.equal(target.basePath, "/wdev");
  assert.equal(target.webRoot, runRoot);
  assert.equal(target.extensionsRoot, join(runRoot, "extensions"));
  assert.equal(target.dataRoot, join(runRoot, "data"));
  assert.equal(target.reloadable, true);

  const rooted = await cli.resolveTarget(["--port", "30142", "--root", otherRoot], {}, { listRunRecords: async () => [record], probe: async () => null });
  assert.equal(rooted.webRoot, otherRoot);
  assert.equal(rooted.extensionsRoot, join(otherRoot, "extensions"));
  assert.equal(rooted.reloadable, false);
});

test("resolveTarget: probes the port when no run record exists", async () => {
  const probed = await cli.resolveTarget(["--port", "30142", "--base-path", "/wdev"], {}, { ...noRecords, probe: async (port) => `http://127.0.0.1:${port}` });
  assert.equal(probed.reloadable, true);
  assert.equal(probed.record, null);
  assert.equal(probed.probedUrl, "http://127.0.0.1:30142");

  const rooted = await cli.resolveTarget(["--port", "30142", "--root", "/tmp/somewhere"], {}, { ...noRecords, probe: async () => "http://127.0.0.1:30142" });
  assert.equal(rooted.reloadable, false);
});

test("namespace discovery: declares, sorts and resolves entry files", () => {
  const tree = tempTree();
  try {
    addExtension(tree.extensions, "alpha-ext", { cli: [{ name: "alpha", entry: "./cli.mjs" }, { name: "Bad Name", entry: "./cli.mjs" }, { name: "ghost", entry: "./missing.mjs", create: false }, { name: "escape", entry: "../outside.mjs", create: false }] });
    addExtension(tree.extensions, "beta-ext", { cli: [{ name: "beta", entry: "./cli.mjs" }] });
    const names = cli.listNamespaces([tree.extensions]).map((entry) => entry.name);
    assert.deepEqual(names, ["alpha", "beta"]);
    const hit = cli.findNamespace("beta", [tree.extensions]);
    assert.equal(hit.id, "beta-ext");
    assert.equal(hit.version, "1.0.0");
    assert.equal(cli.findNamespace("nope", [tree.extensions]), null);
  } finally {
    tree.cleanup();
  }
});

test("namespace discovery: first root wins, later duplicates are reported", () => {
  const first = tempTree();
  const second = tempTree();
  try {
    addExtension(first.extensions, "one-ext", { version: "1.0.0" });
    addExtension(second.extensions, "two-ext", { version: "2.0.0" });
    const hit = cli.findNamespace("hello", [first.extensions, second.extensions]);
    assert.equal(hit.id, "one-ext");
    assert.equal(hit.others.length, 1);
    assert.equal(hit.others[0].id, "two-ext");
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test("runNamespace: built-ins and unknown namespaces fall through", async () => {
  assert.equal(await cli.runNamespace("status", [], { env: {}, ...noRecords }), false);
  assert.equal(await cli.runNamespace("-h", [], { env: {}, ...noRecords }), false);
  const tree = tempTree();
  try {
    assert.equal(await cli.runNamespace("hello", [], { env: { PI_WEB_EXTENSIONS_DIR: tree.extensions }, bundledRoot: join(tree.root, "none"), ...noRecords }), false);
  } finally {
    tree.cleanup();
  }
});

test("runNamespace: loads the entry through jiti with the target context", async () => {
  const tree = tempTree();
  try {
    const extDir = addExtension(tree.extensions, "hello-ext", {
      cli: [{ name: "hello", entry: "./cli.mjs" }],
    });
    const out = join(tree.root, "out.json");
    writeFileSync(
      join(extDir, "cli.mjs"),
      `import { writeFileSync } from "node:fs";
export default async function run(ctx) {
  writeFileSync(ctx.env.CLI_TEST_OUT, JSON.stringify({
    namespace: ctx.namespace, argv: ctx.argv, id: ctx.extension.id,
    port: ctx.port, basePath: ctx.basePath, webRoot: ctx.webRoot, dataRoot: ctx.dataRoot,
  }));
  return 0;
}
`,
    );
    const env = { PI_WEB_EXTENSIONS_DIR: tree.extensions, CLI_TEST_OUT: out };
    const handled = await cli.runNamespace("hello", ["a", "--flag"], {
      env,
      bundledRoot: join(tree.root, "none"),
      ...noRecords,
      scheduleExit: false,
    });
    assert.equal(handled, true);
    const seen = JSON.parse(require("node:fs").readFileSync(out, "utf8"));
    assert.deepEqual(seen.argv, ["a", "--flag"]);
    assert.equal(seen.namespace, "hello");
    assert.equal(seen.id, "hello-ext");
    assert.equal(seen.port, 30141);
    assert.equal(seen.basePath, "");
    assert.equal(seen.webRoot, tree.root);
    assert.equal(seen.dataRoot, join(tree.root, "data"));
    assert.equal(env.PI_WEB_DATA_DIR, join(tree.root, "data"));
  } finally {
    tree.cleanup();
    process.exitCode = 0;
  }
});

test("namespacesHelp lists installed commands", async () => {
  const tree = tempTree();
  try {
    addExtension(tree.extensions, "hello-ext", { cli: [{ name: "hello", entry: "./cli.mjs", description: "Say hi" }] });
    const help = await cli.namespacesHelp({
      env: { PI_WEB_EXTENSIONS_DIR: tree.extensions },
      bundledRoot: join(tree.root, "none"),
      ...noRecords,
    });
    assert.match(help, /Extension commands/);
    assert.match(help, /hello/);
    assert.match(help, /Say hi/);
  } finally {
    tree.cleanup();
  }
});

test("optionValue: last wins, --name=value supported", () => {
  assert.equal(cli.optionValue(["--port", "1", "--port", "2"], "--port"), "2");
  assert.equal(cli.optionValue(["--base-path=/win"], "--base-path"), "/win");
  assert.equal(cli.optionValue([], "--port"), undefined);
});

test("normalizeBasePath: empty, root and slashes", () => {
  assert.equal(cli.normalizeBasePath(""), "");
  assert.equal(cli.normalizeBasePath("/"), "");
  assert.equal(cli.normalizeBasePath("win"), "/win");
  assert.equal(cli.normalizeBasePath("/win/"), "/win");
  assert.equal(cli.normalizeBasePath("//a/b//"), "/a/b");
});

test("reserved and malformed namespaces are never listed", () => {
  const tree = tempTree();
  try {
    addExtension(tree.extensions, "weird-ext", {
      cli: [
        { name: "status", entry: "./cli.mjs" },
        { name: "_private", entry: "./cli.mjs" },
        { name: "UPPER", entry: "./cli.mjs" },
        { name: "x".repeat(25), entry: "./cli.mjs" },
        { name: "good-name", entry: "./cli.mjs" },
      ],
    });
    const names = cli.listNamespaces([tree.extensions]).map((entry) => entry.name);
    assert.deepEqual(names, ["good-name"]);
  } finally {
    tree.cleanup();
  }
});

test("runNamespace: entry return value becomes the exit code", async () => {
  const tree = tempTree();
  try {
    const extDir = addExtension(tree.extensions, "code-ext");
    writeFileSync(join(extDir, "cli.mjs"), "export default async () => 7;\n");
    const handled = await cli.runNamespace("hello", [], {
      env: { PI_WEB_EXTENSIONS_DIR: tree.extensions },
      bundledRoot: join(tree.root, "none"),
      ...noRecords,
      scheduleExit: false,
    });
    assert.equal(handled, true);
    assert.equal(process.exitCode, 7);
  } finally {
    process.exitCode = 0;
    tree.cleanup();
  }
});

test("runNamespace: a thrown error reports the namespace and exits 1", async () => {
  const tree = tempTree();
  try {
    const extDir = addExtension(tree.extensions, "boom-ext");
    writeFileSync(join(extDir, "cli.mjs"), 'export default async () => { throw new Error("boom"); };\n');
    const chunks = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    try {
      await cli.runNamespace("hello", [], {
        env: { PI_WEB_EXTENSIONS_DIR: tree.extensions },
        bundledRoot: join(tree.root, "none"),
        ...noRecords,
        scheduleExit: false,
      });
    } finally {
      process.stderr.write = write;
    }
    assert.equal(process.exitCode, 1);
    assert.match(chunks.join(""), /pi-web hello: boom/);
  } finally {
    process.exitCode = 0;
    tree.cleanup();
  }
});

test("runNamespace: duplicate providers warn on stderr and the first root wins", async () => {
  const first = tempTree();
  const second = tempTree();
  try {
    const winner = addExtension(first.extensions, "winner-ext", { version: "1.0.0" });
    addExtension(second.extensions, "loser-ext", { version: "2.0.0" });
    writeFileSync(join(winner, "cli.mjs"), "export default async () => 0;\n");
    const chunks = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    try {
      await cli.runNamespace("hello", [], {
        env: { PI_WEB_EXTENSIONS_DIR: first.extensions },
        bundledRoot: second.extensions,
        ...noRecords,
        scheduleExit: false,
      });
    } finally {
      process.stderr.write = write;
    }
    assert.match(chunks.join(""), /provided by several extensions/);
    assert.match(chunks.join(""), /winner-ext/);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
