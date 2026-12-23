import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("a branch question forks at the quoted entry and hands the prompt to the new chat", async () => {
  const chatSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

  assert.match(shellSource, /type: "fork_branch"/);
  assert.match(shellSource, /initialPrompt=\{freshSessionPrompt\?\.text \?\? \(pendingQuotePrompt\?\.sessionId === selectedSession\?\.id/);
  assert.equal((shellSource.match(/<ChatWindow\b/g) ?? []).length, 1);
  // The fork/image-only handoff passes an explicit fallback so `handleSend` receives a string.
  // The handoff also clears the composer first: the parked draft sits there as the
  // failed-send fallback, and the direct send path skips ChatInput's post-submit clear.
  assert.match(chatSource, /clearInput\?\.\(\);\s*onInitialPromptConsumed\?\.\(\);\s*void handleSend\(initialPrompt(?:\s*\?\?\s*"")?, initialPromptImages\)/);
});
