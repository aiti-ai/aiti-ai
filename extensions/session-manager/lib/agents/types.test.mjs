import assert from "node:assert/strict";
import test from "node:test";

const { splitExtId, extId } = await import("./types.ts");

test("splitExtId: single-colon composite ids are unchanged", () => {
  assert.deepEqual(splitExtId("claude:abc"), { agent: "claude", sid: "abc" });
  assert.deepEqual(splitExtId("qodercn:44415335-6a57-4605-9a9a-0ebb6dec25ea"), {
    agent: "qodercn",
    sid: "44415335-6a57-4605-9a9a-0ebb6dec25ea",
  });
});

test("splitExtId: a repeated agent prefix is collapsed (server round-trip of a composite id)", () => {
  assert.deepEqual(splitExtId("qodercn:qodercn:abc"), { agent: "qodercn", sid: "abc" });
});

test("splitExtId: plain ids are pi sessions", () => {
  assert.deepEqual(splitExtId("abc"), { agent: "pi", sid: "abc" });
  assert.equal(extId("qodercn", "abc"), "qodercn:abc");
});
