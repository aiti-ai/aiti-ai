/**
 * scene-pins.test — persistent project → pinned session bindings (tmp configDir).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPin, setPin, markPinStale, unpin } from "../server/session-pins.ts";

function sandbox() {
  return mkdtempSync(join(tmpdir(), "video-studio-pins-"));
}

test("set/get/unpin round-trip per project key", () => {
  const cfg = sandbox();
  try {
    assert.equal(getPin(cfg, "p1"), null);
    const pin = setPin(cfg, "p1", { sessionId: "abc-123", name: "My session" });
    assert.equal(pin.sessionId, "abc-123");
    assert.equal(getPin(cfg, "p1")?.sessionId, "abc-123");
    assert.equal(getPin(cfg, "p1")?.name, "My session");
    // switching pins overwrites the same key
    setPin(cfg, "p1", { sessionId: "def-456" });
    assert.equal(getPin(cfg, "p1")?.sessionId, "def-456");
    // other keys untouched
    setPin(cfg, "p2", { sessionId: "ghi-789" });
    assert.equal(getPin(cfg, "p2")?.sessionId, "ghi-789");
    assert.ok(unpin(cfg, "p1"));
    assert.equal(getPin(cfg, "p1"), null);
    assert.ok(!unpin(cfg, "p1")); // idempotent-ish: false when absent
    assert.equal(getPin(cfg, "p2")?.sessionId, "ghi-789");
  } finally { rmSync(cfg, { recursive: true, force: true }); }
});

test("setPin validates input and caps long values", () => {
  const cfg = sandbox();
  try {
    assert.throws(() => setPin(cfg, "p", { sessionId: "" }));
    assert.throws(() => setPin(cfg, "p", { sessionId: "has space in it" }));
    assert.throws(() => setPin(cfg, "", { sessionId: "x" }));
    const longName = "n".repeat(300);
    const pin = setPin(cfg, "p", { sessionId: "s1", name: longName });
    assert.ok((pin.name || "").length <= 120);
  } finally { rmSync(cfg, { recursive: true, force: true }); }
});

test("markPinStale keeps the record but flags it", () => {
  const cfg = sandbox();
  try {
    setPin(cfg, "p", { sessionId: "s1" });
    const pin = markPinStale(cfg, "p");
    assert.equal(pin?.stale, true);
    assert.equal(pin?.sessionId, "s1"); // kept for display
    assert.equal(markPinStale(cfg, "ghost"), null);
  } finally { rmSync(cfg, { recursive: true, force: true }); }
});

test("corrupted store heals: renamed aside, fresh map returned", () => {
  const cfg = sandbox();
  try {
    writeFileSync(join(cfg, "session-pins.json"), "{ this is not json", "utf8");
    assert.equal(getPin(cfg, "p"), null);
    setPin(cfg, "p", { sessionId: "fresh" });
    assert.equal(getPin(cfg, "p")?.sessionId, "fresh");
    // the corrupt copy was kept for forensics
    const leftovers = readdirSync(cfg).filter((f) => f.includes("session-pins.json.corrupt"));
    assert.equal(leftovers.length, 1);
  } finally { rmSync(cfg, { recursive: true, force: true }); }
});

test("writes are atomic: no .tmp leftover after a set", () => {
  const cfg = sandbox();
  try {
    setPin(cfg, "p", { sessionId: "s1" });
    assert.ok(existsSync(join(cfg, "session-pins.json")));
    assert.ok(!existsSync(join(cfg, "session-pins.json.tmp")));
  } finally { rmSync(cfg, { recursive: true, force: true }); }
});
