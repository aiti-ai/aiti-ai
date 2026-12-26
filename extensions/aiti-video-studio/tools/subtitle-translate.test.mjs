import test from "node:test";
import assert from "node:assert/strict";
import { translateSegmentsWithAi } from "../server/subtitle-align.ts";

const BASE = process.env.AITI_VIDEO_STUDIO_API || "http://127.0.0.1:30142/dev/api/extensions/aiti-video-studio";

test("translateSegmentsWithAi keeps cue order and count", async () => {
  const seen = [];
  const r = await translateSegmentsWithAi([{ text: "你好" }, { text: "再见" }], "en-US", async (req) => {
    seen.push(req);
    return { text: JSON.stringify({ texts: ["Hello", "Goodbye"] }) };
  });
  assert.equal(r.translated, true);
  assert.deepEqual(r.texts, ["Hello", "Goodbye"]);
  assert.match(seen[0].system, /STRICT JSON/);
  assert.match(seen[0].messages[0].content, /en-US/);
});

test("translateSegmentsWithAi fails closed on a count mismatch", async () => {
  const r = await translateSegmentsWithAi([{ text: "a" }, { text: "b" }], "en-US", async () => ({ text: JSON.stringify({ texts: ["only-one"] }) }));
  assert.equal(r.translated, false);
  assert.deepEqual(r.texts, ["a", "b"]);
  assert.match(r.warnings.join("\n"), /expected 2 translations, got 1/);
});

test("translateSegmentsWithAi fails closed on prose instead of JSON", async () => {
  const r = await translateSegmentsWithAi([{ text: "a" }], "en-US", async () => ({ text: "I cannot translate that." }));
  assert.equal(r.translated, false);
  assert.deepEqual(r.texts, ["a"]);
  assert.match(r.warnings.join("\n"), /translation failed/);
});

test("translateSegmentsWithAi handles an empty list", async () => {
  const r = await translateSegmentsWithAi([], "en-US", async () => ({ text: "{}" }));
  assert.equal(r.translated, false);
  assert.deepEqual(r.texts, []);
});

test("subtitle/translate route rejects missing input and reports an unavailable AI", { timeout: 30_000 }, async (t) => {
  let ok = false;
  try { ok = (await fetch(`${BASE}/projects`, { signal: AbortSignal.timeout(3000) })).ok; } catch { ok = false; }
  if (!ok) return t.skip(`pi-web API not reachable: ${BASE}`);
  const missing = await fetch(`${BASE}/subtitle/translate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ segments: [{ text: "a" }] }) });
  assert.equal(missing.status, 400);
  const noSegs = await fetch(`${BASE}/subtitle/translate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ language: "en-US" }) });
  assert.equal(noSegs.status, 400);
  const oks = await fetch(`${BASE}/subtitle/translate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ language: "en-US", segments: [{ text: "你好" }] }) });
  // 200 when the host AI channel is configured, 503 with a clear error when it is not.
  assert.ok([200, 503].includes(oks.status), `unexpected status ${oks.status}`);
  const body = await oks.json();
  if (oks.status === 200) assert.ok(body.ok === true && Array.isArray(body.texts));
  else assert.match(String(body.error || ""), /AI channel unavailable/);
});
