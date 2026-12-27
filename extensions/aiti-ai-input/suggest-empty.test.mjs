/**
 * suggest-empty unit tests: pure logic of the empty-input prompt favorites
 * (visibility / limits / candidate assembly).
 *
 * Run: node --experimental-strip-types --test extensions/aiti-ai-input/suggest-empty.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptySuggestLimit,
  emptySuggestVisible,
  emptyPromptCandidates,
  promptAppCandidate,
} from "./client/src/suggest-empty.ts";

test("emptySuggestLimit: desktop 8, phone 5", () => {
  assert.equal(emptySuggestLimit(false), 8);
  assert.equal(emptySuggestLimit(true), 5);
});

test("emptySuggestVisible: only an empty composer without an open menu", () => {
  assert.equal(emptySuggestVisible("", false, true), true);
  assert.equal(emptySuggestVisible("   \n", false, true), true);
  assert.equal(emptySuggestVisible("hi", false, true), false);
  assert.equal(emptySuggestVisible("", true, true), false); // slash/@/AI menu owns the composer
  assert.equal(emptySuggestVisible("", false, false), false); // feature off
  assert.equal(emptySuggestVisible(undefined, undefined, undefined), true);
});

test("emptyPromptCandidates: welcome page (no session) lists no prompt rows", () => {
  const rows = [{ id: "p1", name: "Plan first", text: "write a plan" }];
  assert.deepEqual(emptyPromptCandidates(rows, { hasSession: false, limit: 8 }), []);
});

test("emptyPromptCandidates: maps rows, falls back to the first line, caps at the limit", () => {
  const rows = [
    { id: "p1", name: "Plan first", text: "write a plan first", providerLabel: "Prompt" },
    { id: "p4", name: "Quiet one", text: "hidden from the empty hint", quiet: true },
    { id: "p2", name: "", text: "second line\nmore", providerLabel: "Prompt" },
    { id: "p3", name: "Third", text: "three", providerLabel: "Prompt" },
    null,
    "junk",
  ];
  const out = emptyPromptCandidates(rows, { hasSession: true, limit: 2 });
  assert.equal(out.length, 2);
  assert.equal(out[0].kind, "prompt");
  assert.equal(out[0].name, "Plan first");
  assert.equal(out[0].display, "Prompt");
  assert.equal(out[1].name, "second line");
  // the original provider fields survive
  assert.equal(out[0].id, "p1");
});

test("promptAppCandidate: app row carries the hint and the open callback", () => {
  let opened = 0;
  const it = promptAppCandidate({ label: "Prompts · quick fill", hint: "Manage saved prompts", title: "Open favorites", open: () => { opened++; } });
  assert.equal(it.kind, "app");
  assert.equal(it.name, "Prompts · quick fill");
  const item = it.item;
  assert.equal(item.extId, "aiti-prompts");
  assert.equal(item.extName, "Manage saved prompts");
  assert.equal(typeof item.run, "function");
  item.run();
  assert.equal(opened, 1);
});
