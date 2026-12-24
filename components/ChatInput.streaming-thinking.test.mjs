import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const session = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
// The model/thinking state lives in useSessionModels: its pins follow it there.
const models = await readFile(new URL("../hooks/useSessionModels.ts", import.meta.url), "utf8");
const menu = await readFile(new URL("./ThinkingLevelMenu.tsx", import.meta.url), "utf8");
const thinkingControl = source.slice(source.indexOf("<ThinkingLevelMenu"));

// The SDK re-reads the thinking level before every model request of a run,
// so a change made mid-run applies from the next request (#851).
test("keeps one thinking control and lets it change the level while the session is busy", () => {
  assert.doesNotMatch(source, /isStreaming && onThinkingLevelChange/);
  assert.match(thinkingControl, /<ThinkingLevelMenu/);
  assert.match(thinkingControl, /onThinkingLevelChange=\{onThinkingLevelChange\}/);
  assert.match(menu, /const resolvedThinkingLevel = thinkingLevel && thinkingLevel !== "auto" \? thinkingLevel : null/);
  const button = menu.slice(menu.indexOf("<button"), menu.indexOf("</button>"));
  assert.doesNotMatch(button, /disabled=/);
  assert.match(button, /onClick=\{\(\) => setOpen\(\(v\) => !v\)\}/);
  assert.doesNotMatch(menu, /if \(!isStreaming\) return;\s*setOpen\(false\)/);
  assert.match(menu, /title=\{isStreaming/);
  assert.match(menu, /t\("chat\.currentReasoning", \{ level: displayLabel \}\)/);
  assert.match(menu, /t\("chat\.changeReasoning", \{ level: displayLabel \}\)/);
});

test("shows the resolved level and treats auto as an uncommitted default", () => {
  assert.match(menu, /resolvedThinkingLevel = thinkingLevel && thinkingLevel !== "auto"/);
  assert.match(menu, /isAutoSelection/);
  assert.match(menu, /lvl === "auto"\s*\n\s*\? isAutoSelection/);
  assert.match(menu, /if \(!isActive \|\| isAutoSelection\) onThinkingLevelChange\(lvl\)/);
});

test("session hook layers thinking like the model selector", () => {
  assert.match(models, /displayThinkingLevel = isNew/);
  assert.match(models, /newSessionThinkingLevel \?\? newSessionDefaultThinkingLevel/);
  assert.match(session, /isAutoThinkingSelection: isNew && newSessionThinkingLevel === null/);
  assert.match(models, /if \(state\?\.thinkingLevel !== undefined\) \{\s*setLiveThinkingLevel\(asConcreteThinkingLevel\(state\.thinkingLevel\)\);/);
  const start = session.slice(session.indexOf('case "agent_start":'), session.indexOf('case "agent_end":'));
  assert.doesNotMatch(start, /fetch\(`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}`\)/);
  assert.match(models, /if \(level === "auto"\) \{/);
});
