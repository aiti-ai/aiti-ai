import { test } from "node:test";
import assert from "node:assert/strict";
import { actionKey, keyedTitle, keyedAttrs } from "../client/src/card-keys.js";

test("a provider id keeps its action key through its namespace", () => {
  assert.equal(actionKey("aiti-msg-share-popover"), "S", "the share provider's namespaced id still gets S");
  assert.equal(actionKey("share"), "S");
  assert.equal(actionKey("open"), "O");
  assert.equal(actionKey("copy"), "C");
  assert.equal(actionKey("quote"), "Q");
  assert.equal(actionKey("fill"), "F");
  assert.equal(actionKey("new-session"), "N");
});

test("an unknown action has no key unless a fallback is given", () => {
  assert.equal(actionKey("something-else"), "");
  assert.equal(actionKey(""), "");
  assert.equal(actionKey(null), "");
  assert.equal(actionKey("something-else", "X"), "X");
});

test("the key rides in the tooltip and as a data attribute", () => {
  assert.equal(keyedTitle("Share this content", "S"), "Share this content (S)");
  assert.equal(keyedTitle("Share this content", ""), "Share this content");
  assert.deepEqual(keyedAttrs("S"), { "data-msg-smart-key": "S" });
  assert.deepEqual(keyedAttrs(""), {});
});
