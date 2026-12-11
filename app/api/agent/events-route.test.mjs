import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const agentEventsSource = await readFile(new URL("./[id]/events/route.ts", import.meta.url), "utf8");
const agentEventStreamSource = await readFile(new URL("../../../lib/agent-event-stream.ts", import.meta.url), "utf8");
const agentPostSource = await readFile(new URL("./[id]/route.ts", import.meta.url), "utf8");

test("agent SSE lazily creates the runtime: opening a session does not cold-start; attaches via broadcast once the wrapper appears", () => {
  // 合并适配：fork 的桥接分支传 Promise.resolve(bridged)，上游传 sessionPromise。
  assert.match(agentEventsSource, /createAgentEventStream\(req, id, /);
  // A local session without a wrapper must not startRpcSession (opening a session is
  // view-only and must not pull up a runtime); attach a lazy handle instead — the real
  // wrapper is brought up by subsequent real interactions and attaches via the running broadcast.
  assert.doesNotMatch(agentEventsSource, /startRpcSession\(/);
  assert.match(agentEventsSource, /sessionPromise = Promise\.resolve\(createPendingAgentSessionHandle\(/);
  assert.match(agentEventsSource, /waitForLiveSessionById\(id, onReady\)/);
  // Provider-owned cold sessions wake on handle registration (putHandle), not only on
  // the local running broadcast — same lazy contract, both worlds covered.
  assert.match(agentEventsSource, /attachIfBridged\(filePath, \{ create: false \}\)/);
  assert.match(agentEventsSource, /if \(req\.signal\.aborted\) return new Response\(null, \{ status: 204 \}\)/);
  assert.match(agentEventsSource, /"Cache-Control": "no-cache, no-transform"/);
  assert.match(agentEventsSource, /"X-Accel-Buffering": "no"/);
});

test("agent SSE reuses one TextEncoder per stream", () => {
  assert.equal((agentEventStreamSource.match(/new TextEncoder\(\)/g) ?? []).length, 1);
  assert.match(agentEventStreamSource, /controller\.enqueue\(encoder\.encode\(/);
});

test("composite external ids (zcode:sess_x etc.) stay pending on open instead of spawning a backend", () => {
  // E3: SSE opens immediately and attaches when the user explicitly starts the
  // session (handle-store broadcast); opening alone never cold-recovers a process.
  assert.doesNotMatch(agentEventsSource, /resolveExternalCompositeSession/);
  assert.match(agentEventsSource, /createPendingAgentSessionHandle\(\s*\(onReady\) => waitForLiveSessionById\(id, onReady\),?\s*\)/);
  // POST: try cold recovery before the 404; only 404 with the real reason +
  // prompt_rejected semantics when that still fails
  assert.match(agentPostSource, /const ext = await resolveExternalCompositeSession\(id\)/);
  assert.match(agentPostSource, /Session backend unavailable/);
});
