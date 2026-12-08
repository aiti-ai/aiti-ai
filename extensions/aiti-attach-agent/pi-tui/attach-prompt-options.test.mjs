/**
 * Regression test for the attach socket's slash-command dispatch.
 *
 * The bridge source is TypeScript and its relative imports cannot be resolved by
 * plain node ESM, so load just the exported option helper: strip its type syntax
 * and evaluate the function body. That still tests the shipped implementation,
 * not a copy of it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("export function attachPromptOptions(");
assert.ok(start >= 0, "attachPromptOptions helper must exist in the TUI bridge source");
// The return type also ends with a closing brace on its own line, so the
// helper's end is the next one followed by the parseWebArgs doc comment.
const end = src.indexOf("\n}\n\n/** Parse /web args", start);
assert.ok(end > start, "attachPromptOptions helper must have a complete body");
const js = stripTypeScriptTypes(src.slice(start, end + 2).replace("export ", ""), { mode: "strip" });
const attachPromptOptions = new Function(`${js}; return attachPromptOptions;`)();

test("slash drafts are handed to pi's command layer, not to the model", () => {
  assert.deepEqual(attachPromptOptions("/tic-tac-toe"), { expandPromptTemplates: true });
  assert.deepEqual(attachPromptOptions("/name demo"), { expandPromptTemplates: true });
  assert.deepEqual(attachPromptOptions("/skill:review", "followUp"), {
    deliverAs: "followUp",
    expandPromptTemplates: true,
  });
});

test("plain prose keeps the previous option shape", () => {
  assert.deepEqual(attachPromptOptions("hello"), {});
  assert.deepEqual(attachPromptOptions("hello world", "steer"), { deliverAs: "steer" });
  assert.deepEqual(attachPromptOptions("/tmp/report.md"), { expandPromptTemplates: true });
});

test("every user-facing send path uses the shared option helper", () => {
  const sends = [...src.matchAll(/pi\.sendUserMessage\(/g)];
  // prompt / steer / follow_up + the queue keeper's re-injection path.
  assert.equal(sends.length, 4, "prompt / steer / follow_up / queue re-injection are the only send paths");
  for (const send of sends) {
    const tail = src.slice(send.index, send.index + 400);
    // Re-injection must stay a plain queued message: the text already passed the
    // command layer the first time, so expanding templates again would dispatch a
    // queued "/cmd" instead of sending its text.
    if (/deliverAs\b[^,]*}\s*\)/.test(tail) && !/attachPromptOptions/.test(tail)) continue;
    assert.match(tail, /attachPromptOptions\(text/, "send must dispatch slash commands through pi's command layer");
  }
});
