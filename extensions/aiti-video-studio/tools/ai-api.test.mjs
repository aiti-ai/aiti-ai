import test from "node:test";
import assert from "node:assert/strict";

const BASE = process.env.AITI_VIDEO_STUDIO_AI_API || "http://127.0.0.1:30142/dev/api/extensions/aiti-video-studio/ai/chat/completions";

async function reachable() {
  try { const r = await fetch(BASE, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) }); return r.status !== 404; } catch { return false; }
}

test("video-studio exports an OpenAI-compatible pi-web AI endpoint", { skip: !(await reachable()) ? `pi-web dev not reachable: ${BASE}` : false, timeout: 60_000 }, async (t) => {
  const r = await fetch(BASE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.AITI_VIDEO_STUDIO_AI_MODEL || "zai-coding-cn/glm-4.7", messages: [{ role: "user", content: "Reply with exactly: ok" }], max_tokens: 20 }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { t.skip(`host AI unavailable: HTTP ${r.status} ${d.error || ""}`); return; }
  assert.equal(d.object, "chat.completion");
  assert.equal(d.choices[0].message.role, "assistant");
  assert.ok(String(d.choices[0].message.content).length > 0);
});
