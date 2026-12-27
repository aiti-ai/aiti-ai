/**
 * Cold external-history conversion (plan E1/E2/E15).
 *
 * Run: node --experimental-strip-types --test \
 *   extensions/session-manager/server/external-history.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { indexedToRawMessages, createExternalHistoryService, clearExternalHistoryCacheForTest } =
  await import("./external-history.ts");

const indexed = [
  { entryId: "1", role: "user", ts: "2026-11-23T10:00:00Z", text: "hello" },
  { entryId: "2", role: "assistant", ts: "2026-11-23T10:00:01Z", text: "done", model: "bigmodel/GLM-5.3", provider: "bigmodel" },
  { entryId: "3", role: "assistant", ts: "2026-11-23T10:00:02Z", text: "🛠 Bash", tool: { callID: "call_1", name: "Bash", input: { command: "pwd" }, output: "/tmp" } },
  { entryId: "4", role: "user", ts: "2026-11-23T10:00:03Z", text: "", images: [{ mime: "image/png", dataUrl: "data:image/png;base64,AAAA" }] },
];

test("indexed messages become live-shaped entries with stable order + native ids", () => {
  const { messages, sourceEntryIds } = indexedToRawMessages(indexed, { model: "fallback" });
  assert.equal(messages.length, 5); // user + assistant + toolCall + toolResult + image-only user
  assert.deepEqual(sourceEntryIds, ["1", "2", "3", "3", "4"]);
  assert.equal(messages[0].content, "hello");
  assert.equal(messages[0].timestamp, "2026-11-23T10:00:00Z");
  assert.equal(messages[1].model, "bigmodel/GLM-5.3");
  assert.equal(messages[1].provider, "bigmodel");
  assert.deepEqual(messages[1].content, [{ type: "text", text: "done" }]);
  assert.deepEqual(messages[2].content[0], { type: "toolCall", toolCallId: "call_1", toolName: "Bash", input: { command: "pwd" } });
  assert.equal(messages[3].role, "toolResult");
  assert.equal(messages[3].toolCallId, "call_1");
  assert.deepEqual(messages[4].content[0].source, { type: "base64", media_type: "image/png", data: "AAAA" });
});

test("indexed thinking replays as its own bubble before the tool card / text row", () => {
  const { messages, sourceEntryIds } = indexedToRawMessages([
    { entryId: "1", role: "user", ts: "t0", text: "继续" },
    { entryId: "2", role: "assistant", ts: "t1", text: "🛠 Bash", thinking: "先看一眼目录", tool: { callID: "c1", name: "Bash", input: { command: "ls" }, output: "a" } },
    { entryId: "3", role: "assistant", ts: "t2", text: "好了", thinking: "收尾" },
  ], { model: "fallback" });
  const shape = messages.map((m) => {
    if (m.role === "toolResult") return "toolResult";
    return Array.isArray(m.content)
      ? m.content[0]?.type === "thinking" ? `thinking:${m.content[0].thinking}` : m.content[0]?.type
      : "user";
  });
  assert.deepEqual(shape, ["user", "thinking:先看一眼目录", "toolCall", "toolResult", "thinking:收尾", "text"]);
  assert.deepEqual(sourceEntryIds, ["1", "2", "2", "2", "3", "3"], "thinking 条目与其宿主行共用 entryId");
});

test("deferMedia never ships base64; force refetch bypasses the cache", async () => {
  clearExternalHistoryCacheForTest();
  let calls = 0;
  const svc = createExternalHistoryService(async () => {
    calls++;
    return { meta: { model: "bigmodel/GLM-5.3" }, messages: indexed };
  });
  const a = await svc.read("zcode:sess_1", { deferMedia: true });
  const b = await svc.read("zcode:sess_1", { deferMedia: true });
  assert.equal(calls, 1, "cache hit on the same ref");
  assert.equal(JSON.stringify(a).includes("AAAA"), false);
  assert.deepEqual(a, b);
  await svc.read("zcode:sess_1", { deferMedia: true, force: true });
  assert.equal(calls, 2, "force bypasses cache");
  const full = await svc.read("zcode:sess_1");
  assert.equal(JSON.stringify(full).includes("AAAA"), true);
});

test("deferMedia keeps remote image URLs (no inline payload) while omitting base64", () => {
  const url = "https://oss.example.com/shot.png?Expires=1&Signature=x";
  const { messages } = indexedToRawMessages([
    { entryId: "u1", role: "user", text: "看图", images: [{ mime: "image/png", dataUrl: url }] },
    { entryId: "u2", role: "user", text: "另一张", images: [{ mime: "image/png", dataUrl: "data:image/png;base64,AAAA" }] },
  ], {}, { deferMedia: true });
  assert.deepEqual(messages[0].content, [
    { type: "text", text: "看图" },
    { type: "image", source: { type: "url", media_type: "image/png", url } },
  ]);
  assert.equal(JSON.stringify(messages[0]).includes("omitted"), false);
  assert.deepEqual(messages[1].content, [
    { type: "text", text: "另一张" },
    { type: "text", text: "[1 image omitted]" },
  ]);
});

test("service is fail-silent on unresolvable refs", async () => {
  clearExternalHistoryCacheForTest();
  const svc = createExternalHistoryService(async () => null);
  assert.equal(await svc.read("unknown:sess"), null);
  assert.equal(await svc.read(""), null);
});
