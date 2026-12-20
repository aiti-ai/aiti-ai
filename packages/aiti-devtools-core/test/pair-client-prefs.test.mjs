/**
 * pair-client notification preferences: the pure helpers only (the widget UI
 * itself is a manual browser check, like the rest of pair-client). The browser
 * library is an IIFE over `window`, so evaluate it in a vm with a minimal fake
 * window and read the exported __test helpers.
 *
 * Run: node --test test/pair-client-prefs.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "pair-client.js"), "utf8");

function load() {
  const store = new Map();
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    navigator: { language: "en" },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox, { filename: "pair-client.js" });
  return { api: sandbox.AitiPair, store };
}

/** Cross-realm objects have another prototype: compare plain data. */
const plain = (value) => JSON.parse(JSON.stringify(value));

test("prefs: defaults, JSON roundtrip, defensive normalization", () => {
  const { api } = load();
  const { __test } = api;
  assert.deepEqual(plain(__test.defaultPairPrefs()), { sound: true, notify: true, tone: "chime", volume: 0.6 });
  assert.deepEqual(plain(__test.normalizePairPrefs(null)), plain(__test.defaultPairPrefs()));
  assert.deepEqual(
    plain(__test.normalizePairPrefs({ sound: false, notify: false, tone: "knock", volume: 2 })),
    { sound: false, notify: false, tone: "knock", volume: 1 },
  );
  assert.equal(__test.normalizePairPrefs({ tone: "nope" }).tone, "chime", "unknown tone falls back");
  assert.equal(__test.normalizePairPrefs({ volume: "loud" }).volume, 0.6, "non-number volume falls back");
  assert.equal(__test.normalizePairPrefs({ volume: -1 }).volume, 0, "volume is clamped");
});

test("only somebody else's message deserves attention", () => {
  const { api } = load();
  const { __test } = api;
  assert.equal(__test.shouldAlertFor({ mine: true, text: "x" }), false, "own echo");
  assert.equal(__test.shouldAlertFor({ text: "x" }), true);
  assert.equal(__test.shouldAlertFor({ file: { name: "a.bin" } }), true);
  assert.equal(__test.shouldAlertFor({}), false, "no content");
  assert.equal(__test.shouldAlertFor(null), false);
});

test("alert center: one instance per base, prefs and unread persisted", () => {
  const { api, store } = load();
  const a = api.getAlertCenter("http://127.0.0.1:20341/api/extensions/aiti-devtools/mcp");
  const b = api.getAlertCenter("http://127.0.0.1:20341/api/extensions/aiti-devtools/mcp");
  assert.equal(a, b, "one instance per base");
  a.setPrefs({ sound: false, tone: "knock" });
  assert.equal(a.getPrefs().sound, false);
  assert.match(store.get("__aiti_pair_prefs:http://127.0.0.1:20341/api/extensions/aiti-devtools/mcp"), /"tone":"knock"/);
  const events = [];
  a.subscribe((ev, data) => events.push([ev, data]));
  a.setUnread(2);
  assert.equal(a.getUnread(), 2);
  assert.equal(store.get("__aiti_pair_unread:http://127.0.0.1:20341/api/extensions/aiti-devtools/mcp"), "2");
  a.clearUnread();
  assert.equal(store.has("__aiti_pair_unread:http://127.0.0.1:20341/api/extensions/aiti-devtools/mcp"), false);
  assert.deepEqual(events.map((x) => x[0]), ["unread", "unread"]);
});

test("duplicate pair messages alert once (cross-frame marker)", () => {
  const { api } = load();
  assert.equal(api.__test.seenRecently("base", "m1"), false, "first sighting");
  assert.equal(api.__test.seenRecently("base", "m1"), true, "same message in another frame");
  assert.equal(api.__test.seenRecently("base", "m2"), false, "a new message still alerts");
  assert.equal(api.__test.seenRecently("other-base", "m1"), false, "markers are per base");
});
