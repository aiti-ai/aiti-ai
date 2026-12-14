import assert from "node:assert/strict";
import test from "node:test";
import { parseSessionOpenDetail } from "./session-open-channel.ts";

test("a valid detail keeps id, entryId and blockIndex", () => {
  assert.deepEqual(parseSessionOpenDetail({ id: "abc", entryId: "e1", blockIndex: 3 }), {
    id: "abc", entryId: "e1", blockIndex: 3,
  });
});

test("the id alone is enough (older extensions)", () => {
  assert.deepEqual(parseSessionOpenDetail({ id: "abc" }), { id: "abc" });
});

test("invalid optional fields are dropped, not fatal", () => {
  assert.deepEqual(parseSessionOpenDetail({ id: "abc", entryId: 7, blockIndex: -1 }), { id: "abc" });
  assert.deepEqual(parseSessionOpenDetail({ id: "abc", entryId: "", blockIndex: 1.5 }), { id: "abc" });
  assert.deepEqual(parseSessionOpenDetail({ id: "abc", blockIndex: 0 }), { id: "abc", blockIndex: 0 });
});

test("a missing or non-string id rejects the whole detail", () => {
  for (const detail of [null, undefined, "abc", {}, { id: "" }, { id: 3 }]) {
    assert.equal(parseSessionOpenDetail(detail), null, JSON.stringify(detail));
  }
});
