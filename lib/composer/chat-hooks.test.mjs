import assert from "node:assert/strict";
import test from "node:test";
import { applyChatHooksToText } from "./chat-hooks.ts";

test("hooks run in order and chain their text", () => {
  const hooks = [
    { preSend: (text) => ({ text: text.replace("[a]", "A") }) },
    { preSend: (text) => ({ text: text.replace("[b]", "B") }) },
  ];
  assert.equal(applyChatHooksToText(hooks, "[a] [b]"), "A B");
});

test("a failing hook is isolated and does not block the rest", () => {
  const hooks = [
    { preSend: () => { throw new Error("boom"); } },
    { preSend: (text) => ({ text: text + "!" }) },
  ];
  assert.equal(applyChatHooksToText(hooks, "hi"), "hi!");
});

test("hooks returning nothing pass the text through; empty/missing lists are no-ops", () => {
  assert.equal(applyChatHooksToText([{ preSend: () => null }], "hi"), "hi");
  assert.equal(applyChatHooksToText([], "hi"), "hi");
  assert.equal(applyChatHooksToText(null, "hi"), "hi");
  assert.equal(applyChatHooksToText(undefined, "hi"), "hi");
});
