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
  return sandbox.AitiPair;
}

/** Cross-realm objects have another prototype: compare plain data. */
const plain = (value) => JSON.parse(JSON.stringify(value));

test("prefs: defaults, JSON roundtrip, defensive normalization", () => {
  const { __test } = load();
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
  const { __test } = load();
  assert.equal(__test.shouldAlertFor({ mine: true, text: "x" }), false, "own echo");
  assert.equal(__test.shouldAlertFor({ text: "x" }), true);
  assert.equal(__test.shouldAlertFor({ file: { name: "a.bin" } }), true);
  assert.equal(__test.shouldAlertFor({}), false, "no content");
  assert.equal(__test.shouldAlertFor(null), false);
});
