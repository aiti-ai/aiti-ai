import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The host module uses TypeScript parameter properties, so it needs jiti rather than
// node's strip-only loader.
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { ExtensionUiHost } = await jiti.import("./extension-ui-host.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The host needs a session for the parts a select touches; frames, tools and the command
// scope stay untouched here.
function mount({ subscribers }) {
  const emitted = [];
  const requests = () => emitted.filter((event) => event.type === "extension_ui_request");
  const state = { subscribers };
  const host = new ExtensionUiHost({
    sessionId: () => "probe",
    cwd: () => "/",
    emit: (event) => emitted.push(event),
    isAlive: () => true,
    getAllTools: () => [],
    commandScope: () => undefined,
    rememberWebCards: false,
    subscriberCount: () => state.subscribers,
  });
  return { host, emitted, requests, state, ui: host.createExtensionUiContext() };
}

test("a timed select counts down from the moment a page receives it", async () => {
  const { requests, ui } = mount({ subscribers: 1 });
  const before = Date.now();
  const answer = await ui.select("E2E timeout", ["Wait"], { timeout: 60 });
  const elapsed = Date.now() - before;
  assert.equal(answer, undefined, "An unanswered request resolves with its default");
  assert.ok(elapsed >= 55, `The reader got the whole window (${elapsed}ms)`);
  assert.equal(requests().length, 1);
  assert.ok(requests()[0].expiresAt - before >= 55, "expiresAt counts from the delivery");
});

test("a timed select nobody receives does not spend the reader's window", async () => {
  const { host, requests } = mount({ subscribers: 0 });
  const ui = host.createExtensionUiContext();
  const pending = ui.select("E2E timeout", ["Wait"], { timeout: 120 });
  await sleep(300);
  assert.equal(requests().length, 1);
  const request = requests()[0];
  assert.equal(request.title, "E2E timeout");
  assert.equal(host.pendingUiRequests.size, 1, "The request waits for a page");
  assert.equal(request.expiresAt, undefined, "No deadline travels with a request nobody has seen");

  // A page subscribes and the request is replayed to it: the countdown starts there.
  const shownAt = Date.now();
  host.startPendingDeadline(request.id);
  const deadline = requests()[0].expiresAt;
  assert.ok(deadline - shownAt >= 100 && deadline - shownAt <= 200,
    `the replay carries a deadline counted from delivery (${deadline - shownAt}ms)`);
  const answer = await pending;
  assert.equal(answer, undefined);
  assert.ok(Date.now() - shownAt >= 115, "The reader got the whole window after the replay");
  assert.equal(host.pendingUiRequests.size, 0, "The expired request is gone");
});

test("an answered request settles without waiting for the deadline", async () => {
  const { host, requests } = mount({ subscribers: 1 });
  const ui = host.createExtensionUiContext();
  const pending = ui.select("E2E timeout", ["Wait"], { timeout: 5_000 });
  const request = requests()[0];
  host.resolveExtensionUiResponse({ id: request.id, value: "Wait", cancelled: false });
  assert.equal(await pending, "Wait");
  assert.equal(host.pendingUiRequests.size, 0);
});

function host(sessionId) {
  return new ExtensionUiHost({
    sessionId: () => sessionId,
    cwd: () => "/tmp",
    emit: () => {},
    isAlive: () => true,
    getAllTools: () => [],
    toolNameOfCall: () => undefined,
    nestedToolCall: () => undefined,
    commandScope: () => undefined,
    isCommandsOwnUi: () => false,
    rememberWebCards: false,
  });
}

test("status items survive the session runtime being re-created", () => {
  const first = host("status-recreate");
  first.createExtensionUiContext().setStatus("quota", "80% left");
  assert.deepEqual(host("status-recreate").getExtensionStatuses(), [{ key: "quota", text: "80% left" }]);
  assert.deepEqual(host("other-session").getExtensionStatuses(), []);

  const second = host("status-recreate");
  second.createExtensionUiContext().setStatus("quota", undefined);
  assert.deepEqual(host("status-recreate").getExtensionStatuses(), []);
});
