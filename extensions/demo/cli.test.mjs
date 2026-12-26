/**
 * demo CLI namespace tests: exit codes and pass-through parsing, no host needed.
 *
 * Run: node --test extensions/demo/cli.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import run from "./cli.ts";

const CTX = {
  namespace: "demo",
  argv: [],
  port: 30141,
  basePath: "",
  webRoot: "/tmp/web",
  extensionsRoot: "/tmp/web/extensions",
  dataRoot: "/tmp/web/data",
  piWebVersion: "0.0.0-test",
  extension: { id: "demo", dir: "/tmp/web/extensions/demo", version: "0.3.6" },
  running: null,
};

async function capture(argv) {
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => out.push(args.join(" "));
  console.error = (...args) => err.push(args.join(" "));
  try {
    const code = await run({ ...CTX, argv });
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("hello greets the given name (or world)", async () => {
  const named = await capture(["hello", "aiti"]);
  assert.equal(named.code, 0);
  assert.match(named.out, /hello, aiti/);
  const plain = await capture(["hello"]);
  assert.match(plain.out, /hello, world/);
});

test("echo returns the remaining args as JSON", async () => {
  const result = await capture(["echo", "a", "--flag", "b c"]);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out), ["a", "--flag", "b c"]);
});

test("info reports the target context", async () => {
  const result = await capture(["info"]);
  assert.equal(result.code, 0);
  assert.match(result.out, /port 30141/);
  assert.match(result.out, /\/tmp\/web\/extensions/);
  assert.match(result.out, /not running/);
});

test("fail returns a non-zero exit code", async () => {
  const result = await capture(["fail"]);
  assert.equal(result.code, 2);
  assert.match(result.err, /requested non-zero exit/);
});

test("unknown commands explain themselves", async () => {
  const result = await capture(["nope"]);
  assert.equal(result.code, 1);
  assert.match(result.err, /unknown command "nope"/);
  assert.match(result.out, /Usage:/);
});

test("no arguments prints the help", async () => {
  const result = await capture([]);
  assert.equal(result.code, 0);
  assert.match(result.out, /pi-web demo hello/);
});
