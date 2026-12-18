import assert from "node:assert/strict";
import test from "node:test";
import { resolveRuntime } from "../src/runtime.mjs";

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
