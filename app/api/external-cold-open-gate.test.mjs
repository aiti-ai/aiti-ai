/**
 * Cold-open route gates (plan E3/E7/E8/E18/E19).
 * Structural assertions mirror the existing lazy-open-attach-gate test style.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");
const detail = await read("./sessions/[id]/route.ts");
const context = await read("./sessions/[id]/context/route.ts");
const state = await read("./sessions/[id]/state/route.ts");
const events = await read("./agent/[id]/events/route.ts");
const agent = await read("./agent/[id]/route.ts");
const lease = await read("./agent/[id]/lease/route.ts");
const importRoute = await read("./sessions/[id]/import/route.ts");
const exportRoute = await read("./sessions/[id]/export/route.ts");
const exportJsonRoute = await read("./sessions/[id]/export-json/route.ts");
const rpc = await read("../../lib/rpc-manager.ts");
const hook = await read("../../hooks/useAgentSession.ts");

test("detail + context routes consult externalHistory before any spawn", () => {
  for (const [name, src] of [["detail", detail], ["context", context]]) {
    assert.match(src, /hasExternalHistoryService\(\)/, `${name}: service gate`);
    assert.match(src, /readExternalColdHistory\(/, `${name}: cold read`);
    assert.match(src, /historyUnavailable/, `${name}: empty cold page marker`);
  }
  // The spawn doors must sit BEHIND the cold gate in the same route.
  assert.ok(detail.indexOf("readExternalColdHistory") < detail.indexOf("openExternalSession(id"));
  assert.ok(context.indexOf("readExternalColdHistory") < context.indexOf("resolveExternalCompositeSession(id)"));
});

test("state route answers a cold composite id with authoritative idle, never a 404 or spawn", () => {
  assert.match(state, /isExternalCompositeId\(/, "composite-id gate");
  assert.match(state, /externalColdReadEnabled\(/, "per-agent kill switch");
  assert.match(state, /readExternalColdHistory\(/, "cold read");
  assert.match(state, /deferMedia: true/, "media stays deferred (state only counts messages)");
  assert.match(state, /running: false/, "authoritative idle body");
  // The cold answer must sit BEFORE the not-found return in the same route.
  assert.ok(state.lastIndexOf("readExternalColdHistory(") < state.indexOf("Session not found"));
});

test("SSE never resumes a cold placeholder / composite id", () => {
  assert.doesNotMatch(events, /resolvePlaceholderSession\(/);
  assert.doesNotMatch(events, /resolveExternalCompositeSession\(/);
  assert.match(events, /waitForLiveSessionById\(id, onReady\)/);
});

test("explicit start is the single spawn entry; lease renews handles and reports alive", () => {
  assert.match(agent, /commandType === "start"/);
  assert.match(agent, /startSession\(id\)/);
  assert.match(lease, /sessionAliases\(id\)/);
  assert.match(lease, /renewHandleIdle\(alias\)/);
  assert.match(lease, /alive,/);
});

test("E10/E20 import and portable JSON export proxy the extension service", () => {
  assert.match(importRoute, /importExternalSession\(/);
  assert.match(importRoute, /POST/);
  assert.match(exportRoute, /format.*json/);
  assert.match(exportRoute, /exportExternalSession\(/);
  assert.match(exportRoute, /contentDisposition\(/);
  assert.match(exportJsonRoute, /exportExternalSession\(/);
  assert.match(exportJsonRoute, /importToo/);
});

test("cold list_models is answered from static catalogs, no backend spawn", () => {
  assert.match(agent, /body\.type === "list_models" && !existing\?\.isAlive\(\)/);
  assert.match(agent, /provider\.listModels/);
  assert.match(hook, /\?light=1/); // E8 initial liveness (veil before the first lease tick)
});

test("E16: stale cold reads are discarded when a newer read/start has landed", () => {
  assert.match(hook, /readSeq < \(lastReadContextRef\.current\?\.seq \?\? 0\)/);
});

test("startRpcSession refuses placeholder anchors", () => {
  assert.match(rpc, /error\.code = "placeholder_session"/);
  assert.match(rpc, /header\?\.extId/);
});
