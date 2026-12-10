/**
 * Live smoke test against a running pi-web instance.
 *
 * Skips (rather than fails) when the dev instance is down — same convention as
 * the video-studio AI endpoint test. Set AITI_GATEWAY_BASE to point at prod:
 *   AITI_GATEWAY_BASE=http://127.0.0.1:20341/api/extensions/aiti-model-gateway
 *   AITI_GATEWAY_TOKEN=<token>   (required unless the instance is open)
 */

import test from "node:test";
import assert from "node:assert/strict";

const BASE = (process.env.AITI_GATEWAY_BASE || "http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway").replace(/\/+$/, "");
const TOKEN = process.env.AITI_GATEWAY_TOKEN || "";
// Prefer a provider that is very likely credentialed on this machine; fall back to the
// first listed model (a 5xx from an uncredentialed provider is an environment issue).
const PREFERRED = process.env.AITI_GATEWAY_MODEL || "opencode-go/glm-5.3-flash";

async function pickModel() {
  const body = await (await fetch(`${BASE}/v1/models`)).json().catch(() => null);
  const chat = (body?.data ?? []).filter((entry) => !entry.kind);
  return chat.find((entry) => entry.id === PREFERRED)?.id || chat[0]?.id;
}

async function reachable() {
  try {
    const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

const skip = (await reachable())
  ? false
  : `pi-web instance not reachable: ${BASE}`;

function headers() {
  return {
    "content-type": "application/json",
    ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
  };
}

test("gateway: health reports auth mode", { skip }, async () => {
  const response = await fetch(`${BASE}/health`);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.ok(["open", "token"].includes(body.auth));
});

test("gateway: models list is OpenAI-shaped", { skip }, async () => {
  const response = await fetch(`${BASE}/v1/models`);
  if (response.status === 401) return; // token required and none supplied
  const body = await response.json();
  assert.equal(body.object, "list");
  assert.ok(Array.isArray(body.data));
  if (body.data.length) {
    const model = body.data.find((entry) => !entry.kind);
    assert.ok(model);
    assert.equal(model.object, "model");
    assert.ok(model.id.includes("/"));
  }
});

test("gateway: chat completion (non-streaming)", { skip }, async () => {
  const model = await pickModel();
  if (!model) return;
  const response = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with exactly: ok" }], max_tokens: 120 }),
  });
  if (response.status === 401) return;
  const body = await response.json();
  if (response.status >= 500) return; // uncredentialed provider = environment issue
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.object, "chat.completion");
  assert.equal(body.choices[0].message.role, "assistant");
  assert.ok(String(body.choices[0].message.content).length > 0);
});

test("gateway: streaming emits data frames and [DONE]", { skip }, async () => {
  const model = await pickModel();
  if (!model) return;
  const response = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "say hi" }], max_tokens: 120 }),
  });
  if (response.status === 401) return;
  if (response.status >= 500) return; // uncredentialed provider = environment issue
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /^data: /);
  assert.match(text, /data: \[DONE\]/);
  const frames = text.split("\n\n").filter((chunk) => chunk.startsWith("data: ") && !chunk.includes("[DONE]"));
  const parsed = frames.map((frame) => JSON.parse(frame.replace(/^data: /, "")));
  assert.equal(parsed[0].object, "chat.completion.chunk");
  assert.ok(parsed.some((chunk) => chunk.choices?.[0]?.delta?.content));
});

test("gateway: unimplemented protocol endpoints return a 501 envelope", { skip }, async () => {
  const response = await fetch(`${BASE}/v1/embeddings`, { method: "POST", headers: headers(), body: "{}" });
  if (response.status === 401) return;
  assert.equal(response.status, 501);
  const body = await response.json();
  assert.equal(body.error.type, "not_implemented");
});
