import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (rel) => (await readFile(new URL(rel, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const chatWindow = await read("./ChatWindow.tsx");
const useAgentSession = await read("../hooks/useAgentSession.ts");
const scheduleIndex = await read("../extensions/aiti-ai-schedule/index.ts");
const scheduleEngine = await read("../extensions/aiti-ai-schedule/sched/engine.ts");
const optionControls = await read("./NewSessionOptionControls.tsx");

test("new-session intent bar renders the alarm control right after survive restarts", () => {
  const controlImport = /import \{ DelayedSendControl \} from "\.\/DelayedSendControl\.tsx";/.test(chatWindow);
  assert.ok(controlImport, "DelayedSendControl import missing");
  assert.match(optionControls, /\{t\("chat\.surviveRestarts"\)\}/);
  const restore = chatWindow.indexOf("<DetachedToggle");
  const control = chatWindow.indexOf("<DelayedSendControl value={delayedSend} onChange={setDelayedSend} />");
  assert.ok(restore > -1 && control > restore, "alarm control must come after the survive restarts toggle");
  assert.match(chatWindow, /newSessionDelayedSend: delayedSend/);
  assert.match(chatWindow, /onNewSessionDelayedConsumed: \(\) => setDelayedSend\(null\)/);
});

test("delayed send intercepts a new-session send and posts a schedule plan", () => {
  const delayedAt = useAgentSession.indexOf("newSessionDelayedSendRef");
  assert.ok(delayedAt > -1, "delayed-send option is not mirrored into a ref");
  const post = useAgentSession.indexOf('apiUrl("/api/extensions/aiti-ai-schedule/plans")');
  const build = useAgentSession.indexOf("buildDelayedSendPlanPayload({");
  assert.ok(build > -1 && post > build, "delayed send must build the plan payload and POST /plans");
  assert.match(useAgentSession, /repeat: delayed\.repeat/);
  // The confirmation is a composer-level hint now, not a top-right notice: the hook reports
  // the created task and ChatWindow renders when it sends + where to manage it.
  assert.match(useAgentSession, /onNewSessionDelayedScheduledRef\.current\?\.\(\{ at: delayedAt, recurring \}\)/);
  assert.match(chatWindow, /onNewSessionDelayedScheduled: \(info\) => setDelayedSendScheduled\(info\)/);
  assert.match(chatWindow, /chat\.delayedSendViewTasks/);
  assert.match(chatWindow, /formatLocalDateTime\(delayedSendScheduled\.at\)/);
  // Composer-level, not the top-right shelf: the hint sits right above the input and only
  // on the welcome page; the Tasks button materializes the lazy schedule client first.
  assert.match(chatWindow, /\{delayedSendScheduled && isNew && \(/);
  assert.ok(chatWindow.indexOf("chat.delayedSendViewTasks") < chatWindow.search(/<ChatInput\s+ref=\{chatInputRef\}/),
    "delayed-send hint must render above the composer input");
  assert.match(chatWindow, /ensureExtMaterialized\("aiti-ai-schedule"\)/);
  assert.doesNotMatch(useAgentSession, /type: "success",\s*\n\s*message: translate\(recurring \? "chat\.delayedSendCreatedRepeat"/);
  assert.match(useAgentSession, /import \{ buildDelayedSendPlanPayload, type DelayedSendValue \} from "@\/lib\/delayed-send"/);
  assert.match(useAgentSession, /onNewSessionDelayedConsumedRef\.current\?\.\(\)/);
  assert.match(useAgentSession, /images: images\?\.map\(\(\{ data, mimeType \}\) => \(\{ data, mimeType \}\)\)/);
  assert.match(useAgentSession, /files: files\?\.map\(\(\{ data, mimeType, filename \}\) => \(\{ data, mimeType, filename \}\)\)/);
  assert.match(useAgentSession, /translate\("chat\.delayedSendExpired"\)/);
  assert.match(useAgentSession, /translate\("chat\.delayedSendFilesUnsupported"\)/);
  assert.match(useAgentSession, /restoreSubmission\(message, images, composerDraftKey\)/);
});

test("shell commands and slash commands are not delayed", () => {
  assert.match(useAgentSession, /if \(delayed && newSessionCwd && !isSlashCommandPrompt\)/);
  const delayedBlock = useAgentSession.indexOf("if (delayed && newSessionCwd && !isSlashCommandPrompt)");
  const bashBlock = useAgentSession.indexOf("if (isBashCommand) {");
  assert.ok(bashBlock > -1 && delayedBlock > bashBlock, "delayed block must come after the bash-command early return");
});

test("schedule extension accepts and runs non-local session backends", () => {
  assert.match(scheduleIndex, /backend: b\.backend \? String\(b\.backend\) : undefined/);
  assert.match(scheduleIndex, /detach: typeof b\.detach === "boolean" \? b\.detach : undefined/);
  assert.match(scheduleIndex, /backend: merged\.backend \? String\(merged\.backend\) : undefined/);
  assert.match(scheduleEngine, /type: "ensure_session", providerType: externalBackend/);
  assert.match(scheduleEngine, /apiBase \+ "\/api\/agent\/" \+ encodeURIComponent\(sessionId\)/);
  assert.match(scheduleEngine, /type: "prompt", message: prompt, \.\.\.\(images \? \{ images \} : \{\}\)/);
  assert.match(scheduleEngine, /\.\.\.\(files \? \{ files \} : \{\}\)/);
  assert.match(scheduleEngine, /p\.fireAndForget \|\| externalBackend/);
  assert.match(scheduleIndex, /sanitizePlanImages\(b\.images\)/);
  assert.match(scheduleIndex, /sanitizePlanFiles\(b\.files\)/);
});
