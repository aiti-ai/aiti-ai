/**
 * ext-boot-signal idle settle hub: one-shot notification, idempotent notify,
 * immediate callback for late subscribers, unsubscribe.
 * Run: node --experimental-strip-types --test lib/ext-boot-signal.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { isExtIdleSettled, notifyExtIdleSettled, onExtIdleSettled } from "./ext-boot-signal.ts";

test("idle settle: subscribers fire once, late subscribers fire immediately", () => {
  assert.equal(isExtIdleSettled(), false, "starts unsettled");
  let calls = 0;
  const off = onExtIdleSettled(() => { calls++; });
  notifyExtIdleSettled();
  notifyExtIdleSettled(); // idempotent: no second notification
  assert.equal(calls, 1);
  assert.equal(isExtIdleSettled(), true);
  off();
  let late = 0;
  onExtIdleSettled(() => { late++; });
  assert.equal(late, 1, "a subscriber after the fact runs synchronously");
});
