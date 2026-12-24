import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const mod = await jiti.import("@/lib/new-session-draft");
const draftApi = await jiti.import("@/lib/composer/draft-api");

const IMG = { data: "iVBORw0KGgo=", mimeType: "image/png" };

let slots;

function installFakeDraftApi() {
  slots = new Map();
  draftApi.registerDraftApi({
    getDraft: (key) => slots.get(key) ?? null,
    clearAllDrafts: (key) => slots.delete(key),
    flushAll: () => {},
    applyIntent: (intent) => {
      if (intent.type !== "write") return;
      if (intent.draft) slots.set(intent.key, intent.draft);
      else slots.delete(intent.key);
    },
  });
}

beforeEach(() => {
  mod.resetNewSessionDraftForTests();
  installFakeDraftApi();
});

test("mergeDraftText appends blocks, skips exact repeats, keeps the first text", () => {
  assert.equal(mod.mergeDraftText("", "  hello  "), "hello");
  assert.equal(mod.mergeDraftText("hello", ""), "hello");
  assert.equal(mod.mergeDraftText("hello", "world"), "hello\n\nworld");
  assert.equal(mod.mergeDraftText("hello world", "world"), "hello world");
});

test("resolveNewSessionDetach inherits detached hosting, keeps the preference otherwise", () => {
  assert.equal(mod.resolveNewSessionDetach(true, null), true);
  assert.equal(mod.resolveNewSessionDetach(false, null), false);
  assert.equal(mod.resolveNewSessionDetach(false, "in-process"), false);
  assert.equal(mod.resolveNewSessionDetach(false, "subprocess-detached"), true);
  assert.equal(mod.resolveNewSessionDetach(true, "in-process"), true);
});

test("mergeDraftImages dedupes by content, drops invalid and caps at 10", () => {
  const merged = mod.mergeDraftImages([], [IMG, IMG, { data: "not-base64!", mimeType: "image/png" }]);
  assert.deepEqual(merged, [IMG]);
  const many = Array.from({ length: 12 }, (_, i) => ({ data: `AAAA${i}===`.replace(/=/g, "").padEnd(12, "A"), mimeType: "image/png" }));
  assert.equal(mod.mergeDraftImages([], many).length, 10);
});

test("publishParkedNewSessionDraft reads the slot; write replaces with a fresh rev", async () => {
  slots.set("parked-new:/w", { value: "hello", images: [IMG] });
  mod.publishParkedNewSessionDraft("/w", { choices: { model: { provider: "p", modelId: "m" }, thinkingLevel: "high" } });
  const first = mod.getNewSessionDraft();
  assert.equal(first.text, "hello");
  assert.equal(first.cwd, "/w");
  assert.deepEqual(first.images, [IMG]);
  assert.equal(first.choices.thinkingLevel, "high");

  assert.equal(mod.writeNewSessionDraft({ text: "hello world", rev: first.rev }), true);
  const next = mod.getNewSessionDraft();
  assert.equal(next.text, "hello world");
  assert.ok(next.rev > first.rev);
  assert.deepEqual(slots.get("parked-new:/w"), { value: "hello world", images: [IMG] });
});

test("a stale rev is dropped (a late flush cannot resurrect a restored draft)", () => {
  slots.set("parked-new:/w", { value: "draft", images: [] });
  mod.publishParkedNewSessionDraft("/w");
  const rev = mod.getNewSessionDraft().rev;
  assert.equal(mod.writeNewSessionDraft({ text: "new", rev }), true);
  assert.equal(mod.writeNewSessionDraft({ text: "late", rev }), false);
  assert.equal(slots.get("parked-new:/w").value, "new");

  mod.publishRestoredNewSessionDraft();
  assert.equal(mod.getNewSessionDraft(), null);
  assert.equal(mod.writeNewSessionDraft({ text: "later" }), false);
});

test("addToNewSessionDraft appends text/images and can start a draft from a cwd", async () => {
  slots.set("parked-new:/w", { value: "base", images: [] });
  mod.publishParkedNewSessionDraft("/w");
  assert.equal(mod.addToNewSessionDraft({ text: "more", images: [IMG] }), true);
  assert.equal(mod.getNewSessionDraft().text, "base\n\nmore");
  assert.deepEqual(mod.getNewSessionDraft().images, [IMG]);
  assert.equal(mod.addToNewSessionDraft({ text: "more", images: [IMG] }), false); // nothing new

  mod.resetNewSessionDraftForTests();
  installFakeDraftApi();
  assert.equal(mod.addToNewSessionDraft({ text: "no target" }), false);
  assert.equal(mod.addToNewSessionDraft({ text: "fresh", cwd: "/x" }), true);
  assert.equal(mod.getNewSessionDraft().cwd, "/x");
  assert.equal(slots.get("parked-new:/x").value, "fresh");
});

test("clearNewSessionDraft removes the slot and notifies subscribers once per burst", async () => {
  slots.set("parked-new:/w", { value: "bye", images: [] });
  mod.publishParkedNewSessionDraft("/w");
  const seen = [];
  const off = mod.subscribeNewSessionDraft((snapshot) => seen.push(snapshot?.text ?? null));
  assert.deepEqual(seen, ["bye"]);
  mod.clearNewSessionDraft();
  await Promise.resolve();
  assert.deepEqual(seen, ["bye", null]);
  assert.equal(slots.has("parked-new:/w"), false);
  off();
});

test("park then restore in one tick only delivers the final state", async () => {
  slots.set("parked-new:/w", { value: "parked", images: [] });
  const seen = [];
  mod.subscribeNewSessionDraft((snapshot) => seen.push(snapshot?.text ?? null));
  mod.publishParkedNewSessionDraft("/w");
  mod.publishRestoredNewSessionDraft();
  await Promise.resolve();
  assert.deepEqual(seen, [null, null]);
});

test("openAt reattaches to a parked slot and only creates an empty draft when asked", () => {
  assert.equal(mod.openNewSessionDraftAt("/none"), false);
  assert.equal(mod.getNewSessionDraft(), null);

  slots.set("parked-new:/w", { value: "parked", images: [IMG] });
  assert.equal(mod.openNewSessionDraftAt("/w"), true);
  assert.equal(mod.getNewSessionDraft().text, "parked");

  mod.resetNewSessionDraftForTests();
  installFakeDraftApi();
  assert.equal(mod.openNewSessionDraftAt("/w", { create: true }), true);
  assert.equal(mod.getNewSessionDraft().cwd, "/w");
  assert.equal(mod.getNewSessionDraft().text, "");
  assert.equal(mod.writeNewSessionDraft({ text: "typed" }), true);
  assert.equal(slots.get("parked-new:/w").value, "typed");
});

test("writeNewSessionDraft stores draft option picks and rejects stale writes", () => {
  slots.set("parked-new:/w", { value: "draft", images: [IMG] });
  mod.publishParkedNewSessionDraft("/w");
  const snapshot = mod.getNewSessionDraft();
  assert.equal(snapshot.detach, null);
  assert.equal(snapshot.optionsExplicit, false);
  assert.equal(mod.writeNewSessionDraft({
    rev: snapshot.rev,
    optionsExplicit: true,
    choices: { model: { provider: "p", modelId: "m" }, thinkingLevel: "high" },
    backend: "b",
    toolPreset: "full",
    permissionMode: "auto",
    detach: false,
  }), true);
  const next = mod.getNewSessionDraft();
  assert.equal(next.optionsExplicit, true);
  assert.deepEqual(next.choices, { model: { provider: "p", modelId: "m" }, thinkingLevel: "high" });
  assert.equal(next.backend, "b");
  assert.equal(next.toolPreset, "full");
  assert.equal(next.permissionMode, "auto");
  assert.equal(next.detach, false);
  // A late write holding the previous rev must not move options or text.
  assert.equal(mod.writeNewSessionDraft({ rev: snapshot.rev, detach: true, text: "late" }), false);
  assert.equal(mod.getNewSessionDraft().detach, false);
  assert.equal(mod.getNewSessionDraft().text, "draft");
});

test("changing the draft workspace moves the slot and keeps the option picks", () => {
  slots.set("parked-new:/w", { value: "draft", images: [IMG] });
  mod.publishParkedNewSessionDraft("/w");
  const rev = mod.getNewSessionDraft().rev;
  assert.equal(mod.writeNewSessionDraft({
    rev,
    optionsExplicit: true,
    choices: { model: { provider: "p", modelId: "m" }, thinkingLevel: "low" },
    backend: null,
    toolPreset: "configured",
    permissionMode: null,
    detach: true,
  }), true);
  const rev2 = mod.getNewSessionDraft().rev;
  assert.equal(mod.writeNewSessionDraft({ rev: rev2, cwd: "/w2" }), true);
  const moved = mod.getNewSessionDraft();
  assert.equal(moved.cwd, "/w2");
  assert.equal(moved.key, "parked-new:/w2");
  assert.equal(moved.text, "draft");
  assert.deepEqual(moved.images, [IMG]);
  assert.equal(moved.detach, true);
  assert.equal(moved.backend, null);
  assert.equal(slots.has("parked-new:/w"), false);
  assert.equal(slots.get("parked-new:/w2").value, "draft");
  assert.deepEqual(slots.get("parked-new:/w2").images, [IMG]);
});

test("clearing text and images removes the parked slot", () => {
  slots.set("parked-new:/w", { value: "sent", images: [IMG] });
  mod.publishParkedNewSessionDraft("/w");
  const rev = mod.getNewSessionDraft().rev;
  assert.equal(mod.writeNewSessionDraft({ rev, text: "", images: [] }), true);
  assert.equal(slots.has("parked-new:/w"), false);
  assert.equal(mod.getNewSessionDraft().text, "");
});
