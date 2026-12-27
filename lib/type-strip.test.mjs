/**
 * Tests for lib/type-strip.ts: the card module's type stripping must work on both runtimes
 * pi-web supports. The Bun branch is checked by handing the helper a fake transpiler, so
 * the same cases run under `node --test`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { stripTypeScript } from "./type-strip.ts";

const SOURCE = "const picked: string[] = [];\nexport default function card() { return picked; }\n";

test("Node's stripTypeScriptTypes wins when the runtime has it", () => {
  const calls = [];
  const code = stripTypeScript(SOURCE, {
    nodeStrip: (source, options) => {
      calls.push(options);
      return "node-stripped";
    },
    bunTranspiler: class {
      transformSync() {
        throw new Error("the Bun path must not run when Node has the export");
      }
    },
  });
  assert.equal(code, "node-stripped");
  assert.deepEqual(calls, [{ mode: "strip" }], "strip mode, not transform");
});

test("Bun's transpiler takes over where Node's export is missing", () => {
  const transpiled = [];
  class FakeTranspiler {
    constructor(options) {
      transpiled.push(options);
    }
    transformSync(source) {
      return source.replace(/: string\[\]/, "");
    }
  }
  const code = stripTypeScript(SOURCE, { bunTranspiler: FakeTranspiler });
  assert.equal(code, "const picked = [];\nexport default function card() { return picked; }\n");
  assert.deepEqual(transpiled, [{ loader: "ts" }]);
});

test("a runtime with neither strips nothing and fails loud", () => {
  assert.throws(() => stripTypeScript(SOURCE, {}), /cannot strip TypeScript types/);
});