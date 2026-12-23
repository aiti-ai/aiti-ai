import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./dialog-dismiss-grace.ts");
}

test("a dismissal right after the dialog opened is too early to be meant", async () => {
  const { withinDismissGrace, DIALOG_DISMISS_GRACE_MS } = await loadSubject();
  assert.equal(withinDismissGrace(1000, 1000), true);
  // The case that started this: a cancel 257 ms after the request appeared.
  assert.equal(withinDismissGrace(1000, 1257), true);
  assert.equal(withinDismissGrace(1000, 1000 + DIALOG_DISMISS_GRACE_MS - 1), true);
});

test("once the grace is over, a dismissal counts", async () => {
  const { withinDismissGrace, DIALOG_DISMISS_GRACE_MS } = await loadSubject();
  assert.equal(withinDismissGrace(1000, 1000 + DIALOG_DISMISS_GRACE_MS), false);
  assert.equal(withinDismissGrace(1000, 60_000), false);
});
