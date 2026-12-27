import test from "node:test";
import assert from "node:assert/strict";
import { extractUnifiedPatch, applyScriptPatch } from "../server/script-patch.ts";

const OLD = "export const x = 1;\n";

test("extract and apply a fenced unified diff", () => {
  const raw = "Here is the patch:\n```diff\n--- a/scripts/x.mjs\n+++ b/scripts/x.mjs\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;\n```\n";
  const patch = extractUnifiedPatch(raw);
  assert.match(patch, /^--- /);
  assert.equal(applyScriptPatch(OLD, patch), "export const x = 2;\n");
  assert.equal(applyScriptPatch(OLD, "--- a\n+++ b\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 3;\n"), "export const x = 3;\n");
});

test("invalid diffs are rejected without writing", () => {
  assert.throws(() => extractUnifiedPatch("no patch here"), /unified diff/);
  assert.throws(() => extractUnifiedPatch("--- a\n+++ b\nnot a hunk"), /hunk/);
  assert.throws(() => applyScriptPatch(OLD, "--- a\n+++ b\n@@ -1 +1 @@\n-other\n+x\n"), /apply/);
});
