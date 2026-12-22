import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const readSource = async (url) => (await readFile(url, "utf8")).replace(/\r\n/g, "\n");
import test from "node:test";

const source = await readSource(new URL("./ChatWindow.tsx", import.meta.url));
const hookSource = await readSource(new URL("../hooks/useAgentSession.ts", import.meta.url));

test("marks a user message for edit-from-here without touching the session", () => {
  // Click-to-mark: purely frontend (prefill composer + highlight + button flips to cancel); no backend operation is initiated
  assert.match(source, /const handleEditFromHereMark = useCallback\(async \(entryId: string, message: UserMessage, branchPointId: string \| null\) => \{/);
  assert.match(source, /setEditFromHerePending\(\{[\s\S]*?targetId: branchPointId \?\? entryId,[\s\S]*?leafId: branchPointId,[\s\S]*?\}\)/);
  assert.match(source, /handleEditContent\(message\);/);
});

test("re-marks a different message by clearing the previous pending prefill", () => {
  // When a pending mark already exists: clear the old prefill before marking the new one (avoids leftover composer content silently breaking replaceMessage)
  assert.match(source, /const hasPending = editFromHerePendingRef\.current != null;/);
  assert.match(source, /if \(!hasPending && chatInputRef\?\.current\?\.hasInput\?\.\(\)\) return;/);
  assert.match(source, /if \(hasPending\) chatInputRef\?\.current\?\.clearInput\?\.\(\);/);
});

test("runs ai-change gates before marking; free-of-disturbance preflight comes first", () => {
  // Since 2026-09 the AI-change handling gate is attached to "edit from here"
  // (fork no longer triggers it): the hasInput preflight must run before the
  // gate — a non-empty composer aborts silently anyway, and showing the gate
  // first would make the user answer for nothing.
  const gatePos = source.indexOf("await runSessionForkGates(");
  const preflightPos = source.indexOf("if (!hasPending && chatInputRef?.current?.hasInput?.()) return;");
  assert.ok(gatePos > -1, "gate call missing");
  assert.ok(preflightPos > -1, "hasInput preflight missing");
  assert.ok(preflightPos < gatePos, "preflight must run before the gate dialog");
  assert.match(source, /const allowed = await runSessionForkGates\(\{ sessionId: sid, entryId, position: "before", cutUserEntryIds \}\);/);
  assert.match(source, /cutUserEntryIds/);
  assert.match(source, /if \(!allowed\) return;/);
});

test("re-checks composer input after the gate dialog wait", () => {
  // The rewind gate is a non-modal overlay: the user may have typed manually while it waited — re-check after the gate so the prefill does not clobber it (canRestore contract)
  assert.match(source, /if \(!editFromHerePendingRef\.current && chatInputRef\?\.current\?\.hasInput\?\.\(\)\) return;/);
});

test("cancelling the pending mark restores the composer", () => {
  assert.match(source, /const handleCancelEditFromHere = useCallback\(\(\) => \{/);
  assert.match(source, /setEditFromHerePending\(null\);\n\s+chatInputRef\?\.current\?\.clearInput\?\.\(\);/);
});

test("sending with a pending mark rewinds first; bash commands skip the rewind", () => {
  // Send is the actual effect point: with a pending mark, rewind first then send; bash commands prefixed with ! do not consume the mark
  assert.match(source, /const handleSendWrapped = useCallback\(async \(message: string, images\?: AttachedImage\[\], files\?: AttachedFile\[\]\) => \{/);
  assert.match(source, /if \(message\.trim\(\)\.startsWith\("!"\)\) \{[\s\S]*?await handleSend\(message, images[^)]*\);[\s\S]*?return;/);
  assert.match(source, /setEditFromHerePending\(null\);\n\s+await handleEditFromStartSend\(pending\.targetId, pending\.leafId, pending\.entryId, message, images\);/);
});

test("rebind-fork handoff (pi spawn): fork carries the edited message id and switches the shell over", () => {
  // pi-shaped backends fork BEFORE the edited user message — the branch-point entryId
  // (zcode-shaped contract) would be rejected by pi's fork. The edited message id rides
  // in editEntryId; when the backend reports the branched child id (forkRebindHandoff),
  // the shell switches to it and auto-sends there (in-place would read the stale
  // pre-edit file on disk — the local file shadows the live handle in the context route).
  assert.match(hookSource, /editEntryId,/);
  assert.match(hookSource, /if \(sessionCapabilities\.forkRebindHandoff && newSid && newSid !== sid && onEditFromHereHandoff\) \{[\s\S]*?onEditFromHereHandoff\(\{ sessionId: newSid, message, images \}\);/);
  // zcode-shaped backends stay on the in-place path (old key, rebuilt history).
  assert.match(hookSource, /\/\/ zcode-shaped in-place reset: same record id[\s\S]*?await loadContext\(sid, null\);/);
});

test("branch navigation cancels the pending mark automatically", () => {
  // Branch navigation (BranchNavigator/context links) changes activeLeafId →
  // the view position has moved; a pending mark is invalidated and cancelled
  // automatically (otherwise sending would force a rewind over the branch the
  // user just navigated to).
  assert.match(source, /useEffect\(\(\) => \{[\s\S]*?setEditFromHerePending\(null\);[\s\S]*?\}, \[activeLeafId\]\);/);
  // activeLeafId must come from the same useAgentSession state
  // (handleLeafChange/handleNavigate update it).
  // (After the experiment merge, the upstream scrollToMessage was appended to
  //  the destructure — used by session-search jumps, unrelated to this
  //  contract; on 2026-09-15 reloadCurrentSession was added — used by manual
  //  refresh of a stopped session, also unrelated; the regex allows any
  //  trailing destructured fields after activeLeafId so new fields don't turn
  //  the test red. The fork's argument-completion restore inserts
  //  requestArgumentCompletions before loadAllModels.)
  // Any additional destructured fields between the anchors are fine (the list
  // keeps growing); the anchors themselves must still come from useAgentSession.
  assert.match(source, /loadSlashCommands(?:, \w+)*, scrollToBottom,\n\s+loadContext, activeLeafId(?:, \w+)*,\n\s+\} = useAgentSession\(/);
});

test("suppresses composer draft writes while a pending mark is active", () => {
  assert.match(source, /suppressDraft=\{editFromHerePending != null\}/);
});

test("wires the edit-from-here mark into the MessageView render", () => {
  // While merging plan-a-upstream, the message render was once reverted to
  // the upstream onNavigate+onEditContent, dropping the three lines that wire
  // this pending-mark mechanism into MessageView — the internal machinery
  // stayed intact but became dead code. This pins the wiring: if a merge
  // drops any line, the test goes red immediately.
  // 2026-09-18: added capability gating (external backends need navigateTree
  // or fork; the zcode backend uses session/fork semantics, and other external
  // backends hide the button to signal lack of support) — local sessions have
  // no caps and remain unrestricted.
  assert.match(source, /onEditFromHere=\{sessionBusy \|\| isNew \|\| !\(sessionCap\("navigateTree"\) \|\| sessionCap\("fork"\)\) \? undefined : handleEditFromHereMark\}/);
  assert.match(source, /editingFromStart=\{editFromHerePending\?\.entryId === entryIds\[idx\]\}/);
  assert.match(source, /onCancelEditFromStart=\{handleCancelEditFromHere\}/);
});

test("new-session button is not gated by sessionBusy/first message (visible while running and on the first message)", () => {
  // Decided in a4aaff0 (08-20): forking while running is perfectly fine — the
  // backend removed its gatekeeper (snapshot copy, no conflict), and forking
  // from the first message = copying the session to start a new branch, also
  // legitimate.
  // The v0.9.0 merge (test-upstream-0831) once brought back the upstream
  // sessionBusy || isNew || idx===0 guard, which made "new session" disappear
  // on all user messages while running. Pin the expression: if a merge
  // clobbers it again, the test goes red.
  // 2026-09-18: added fork capability gating (local sessions have no caps,
  // unchanged; external backends without fork support hide the button).
  // 2026-11-16: the upstream bashRunning gate is demoted from "hide the
  // button" to "hold the click": the button stays visible while a command
  // runs (forkBashRunning → dimmed + tooltip), clicks are held until settle.
  // 2026-11-12 merge: handler is forkFromMessage (upstream #1539 composer prefill).
  assert.match(source, /onFork=\{isNew \|\| !sessionCap\("fork"\) \? undefined : forkFromMessage\}/);
  assert.match(source, /forkBashRunning=\{bashRunning\}/);
  assert.doesNotMatch(source, /onFork=\{(bashRunning|sessionBusy)/);
  assert.doesNotMatch(source, /idx === 0 && msg\.role === "user" \? undefined : handleFork/);
});

test("edit from here is gated by sessionBusy (hidden while running, decided 2026-09-08)", () => {
  // Edit-from-here rewinds the session on send — marking/rewinding while
  // running would conflict with the in-flight turn, so hide while running.
  assert.match(source, /onEditFromHere=\{sessionBusy \|\| isNew \|\| !\(sessionCap\("navigateTree"\) \|\| sessionCap\("fork"\)\) \? undefined : handleEditFromHereMark\}/);
});

test("never falls back to the superseded upstream navigate+editContent path", () => {
  // The upstream onEditContent semantics (immediate jump + prefill) differ
  // from fork's "mark as pending, rewind on send"; the two cannot coexist:
  // the former's presence means the fork mechanism was clobbered. Forbid it
  // from appearing in the message render line.
  assert.doesNotMatch(source, /onEditContent=\{handleEditContent\}/);
});

test("pending mark previews the affected tail with a purely visual veil (plan A)", () => {
  // While a mark is pending, messages after the marked one get a dimming veil
  // (opacity + overlay) and a hint bar with a cancel button. The veil must not
  // intercept pointer events (re-marking / navigation / copy keep working) and
  // is derived from editFromHerePending — no cleanup path needed.
  assert.match(source, /const editFromHereMarkIdx = editFromHerePending \? entryIds\.indexOf\(editFromHerePending\.entryId\) : -1;/);
  assert.match(source, /const veiled = editFromHereMarkIdx >= 0 && idx > editFromHereMarkIdx;/);
  assert.match(source, /pointerEvents: "none" \}\} \/>/);
  assert.match(source, /t\("chat\.editHereVeilHint"\)/);
  assert.match(source, /onClick=\{handleCancelEditFromHere\}/);
  assert.match(source, /t\("i18n\.editFromHereCancel"\)/);
});
