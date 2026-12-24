import assert from "node:assert/strict";
import test from "node:test";
import { isValidEditorSessionId } from "./editor-session-id.ts";

test("accepts real session ids and rejects traversal-shaped values", () => {
  for (const ok of [
    "00893afe-5e49-42d9-a73f-ee5f36cc5d02",
    "anon-0d14a250-0a9b-4f6c-957f-c3a8a38d9b2e",
    "zcode:sess_7f9dbc3a-82f0-412a-b4b0-fbe9041188cf",
    "e2e-archived-test",
  ]) assert.equal(isValidEditorSessionId(ok), true, ok);

  for (const bad of [
    "",
    "../outside",
    "..",
    "a/b",
    "a\\b",
    "..\\x",
    "x\0y",
    " " + "x",
    "x".repeat(161),
    null,
    undefined,
    42,
  ]) assert.equal(isValidEditorSessionId(bad), false, String(bad));
});
