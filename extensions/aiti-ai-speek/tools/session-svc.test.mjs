/**
 * aiti-ai-speek · session-svc (pi-web.session bridge) unit tests.
 *
 * Regression: the bridge used to prefer `requestedId` (the initial ?session= URL value).
 * AppShell keeps publishing that initial id for the whole page lifetime, so after an in-SPA
 * session switch it points at the previous session — follow-read then fetched the wrong
 * transcript and could not locate the entry the user was looking at. The session-state plan
 * §4.4 names `sessionId` (canonical, verified) as the only valid request key.
 */
import assert from "node:assert/strict";
import test from "node:test";

let publish = null;
const ctx = {
  getExtService(key) {
    if (key !== "pi-web.session") return null;
    return { subscribe(fn) { publish = fn; } };
  },
};

const { installSessionService, getRootSessionId } = await import("../client/src/session-svc.ts");
installSessionService(ctx);

test("snapshot before the service publishes: null", () => {
  assert.equal(getRootSessionId(), null);
});

test("active snapshot: canonical sessionId wins over the stale requestedId", () => {
  publish({
    phase: "active",
    requestedId: "old-session-from-initial-url",
    sessionId: "current-canonical-session",
  });
  assert.equal(getRootSessionId(), "current-canonical-session");
});

test("active snapshot without requestedId: canonical id", () => {
  publish({ phase: "active", requestedId: null, sessionId: "created-session" });
  assert.equal(getRootSessionId(), "created-session");
});

test("resolving / none snapshots yield null (no phantom reads)", () => {
  publish({ phase: "resolving", requestedId: "whatever", sessionId: null });
  assert.equal(getRootSessionId(), null);
  publish({ phase: "none", requestedId: null, sessionId: null });
  assert.equal(getRootSessionId(), null);
});
