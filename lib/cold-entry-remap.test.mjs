/** E11: cold ext-N → live id remapping (plan: turn ordinal + role + content hash). */
import assert from "node:assert/strict";
import test from "node:test";
const { remapColdEntryId } = await import("./cold-entry-remap.ts");

const before = {
  entryIds: ["ext-0", "ext-1", "ext-2"],
  messages: [
    { role: "user", content: "hello" },
    { role: "assistant", content: [{ type: "text", text: "answer" }] },
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "call_1", toolName: "Bash", input: {} }] },
  ],
};

test("same slot with identical turn content maps directly", () => {
  const after = { entryIds: ["id-a", "id-b", "id-c"], messages: before.messages };
  assert.equal(remapColdEntryId("ext-1", before, after), "id-b");
});

test("extra live thinking row: toolCallID still finds the target", () => {
  const after = {
    entryIds: ["id-0", "id-1-think", "id-1", "id-2"],
    messages: [
      before.messages[0],
      { role: "assistant", content: [{ type: "thinking", thinking: "..." }] },
      before.messages[1],
      before.messages[2],
    ],
  };
  assert.equal(remapColdEntryId("ext-2", before, after), "id-2");
});

test("unique role+content match after row-count drift", () => {
  const after = {
    entryIds: ["id-0", "id-1"],
    messages: [before.messages[0], before.messages[1]],
  };
  assert.equal(remapColdEntryId("ext-1", before, after), "id-1");
});

test("unknown cold id is refused (caller asks user to reselect)", () => {
  assert.equal(remapColdEntryId("ext-99", before, before), null);
});
