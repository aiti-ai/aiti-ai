import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Regression protection: /api/agent/new only provisions non-local (provider)
// sessions and ignores prompt fields there (prompts flow through
// /api/agent/[id]). The draft pad's background send must therefore create the
// session first and then prompt it, like the live composer and schedule runner;
// a single create-and-prompt POST silently drops the draft text.
const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

function sendInBackgroundBody(source) {
  const start = source.indexOf("newSessionDraftSvcRef.current.sendInBackground = async");
  assert.notEqual(start, -1, "sendInBackground callback not found");
  const end = source.indexOf("\n  useEffect(", start);
  assert.notEqual(end, -1, "useEffect after sendInBackground not found");
  return source.slice(start, end);
}

test("draft background send prompts non-local backends through /api/agent/[id]", () => {
  const body = sendInBackgroundBody(appShell);
  const branch = body.slice(body.indexOf("const externalBackend"));
  assert.notEqual(branch, -1, "externalBackend branch not found");
  assert.match(branch, /const externalBackend = typeof backend === "string" && backend\.trim\(\) !== "" && backend !== "local"/);

  const elseAt = branch.indexOf("} else {");
  assert.notEqual(elseAt, -1, "local branch not found");
  const external = branch.slice(0, elseAt);
  assert.match(external, /type: "ensure_session"/);
  assert.match(external, /await sendAgentCommand\(sessionId, \{/);
  assert.match(external, /type: "prompt"/);
  assert.match(external, /message: finalText/);
  assert.match(external, /images\.length \? \{ images \}/);

  const local = branch.slice(elseAt);
  assert.match(local, /type: "prompt"/);
  assert.doesNotMatch(local, /type: "ensure_session"/);
});
