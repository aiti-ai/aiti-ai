import assert from "node:assert/strict";
import test from "node:test";
import { isSmallScreen, shouldAutoShowPad, shouldOpenPadOnNew, SMALL_SCREEN_QUERY } from "./pad-follow.ts";

const base = { hasDraft: true, hadDraft: false, minimized: false, present: "closed", smallScreen: false };

test("shouldAutoShowPad: only a new draft on a closed pad auto-opens", () => {
  assert.equal(shouldAutoShowPad(base), true);
  assert.equal(shouldAutoShowPad({ ...base, hasDraft: false }), false);
  assert.equal(shouldAutoShowPad({ ...base, hadDraft: true }), false);
  assert.equal(shouldAutoShowPad({ ...base, minimized: true }), false);
  assert.equal(shouldAutoShowPad({ ...base, present: "floating" }), false);
});

test("shouldAutoShowPad: small screens never auto-open (the pad would cover the session)", () => {
  assert.equal(shouldAutoShowPad({ ...base, smallScreen: true }), false);
});

test("shouldOpenPadOnNew: only large screens with draft mode on", () => {
  assert.equal(shouldOpenPadOnNew({ draftMode: true, smallScreen: false }), true);
  assert.equal(shouldOpenPadOnNew({ draftMode: true, smallScreen: true }), false);
  assert.equal(shouldOpenPadOnNew({ draftMode: false, smallScreen: false }), false);
  assert.equal(shouldOpenPadOnNew({ draftMode: false, smallScreen: true }), false);
});

test("isSmallScreen: injectable breakpoint read; desktop when matchMedia is absent", () => {
  assert.equal(isSmallScreen((q) => q === SMALL_SCREEN_QUERY), true);
  assert.equal(isSmallScreen(() => false), false);
  assert.equal(isSmallScreen(), false); // node: no window
});
