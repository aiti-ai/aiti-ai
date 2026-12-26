import test from "node:test";
import assert from "node:assert/strict";

import { collectCompletion, streamToSSE } from "../server/stream.ts";

async function* eventsOf(list) {
  for (const event of list) yield event;
}

async function collectSse(stream) {
  const text = await new Response(stream).text();
  const frames = text
    .split("\n\n")
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => chunk.replace(/^data: /, ""));
  return frames;
}

const FINAL_MESSAGE = {
  role: "assistant",
  content: [{ type: "text", text: "hello world" }],
  stopReason: "stop",
  usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7 },
};

test("streamToSSE: role → text deltas → finish → [DONE]", async () => {
  const events = eventsOf([
    { type: "start", partial: FINAL_MESSAGE },
    { type: "text_delta", contentIndex: 0, delta: "hello " },
    { type: "text_delta", contentIndex: 0, delta: "world" },
    { type: "done", reason: "stop", message: FINAL_MESSAGE },
  ]);

  let doneMessage = null;
  const frames = await collectSse(streamToSSE({
    events,
    id: "chatcmpl-x",
    created: 1,
    model: "p/m",
    includeUsage: true,
    emitReasoning: false,
    onDone: (message) => { doneMessage = message; },
  }));

  assert.equal(frames.at(-1), "[DONE]");

  const parsed = frames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.deepEqual(parsed[0].choices[0].delta, { role: "assistant" });
  const text = parsed.map((chunk) => chunk.choices?.[0]?.delta?.content || "").join("");
  assert.equal(text, "hello world");
  assert.equal(parsed.filter((chunk) => chunk.choices?.[0]?.finish_reason).at(-1).choices[0].finish_reason, "stop");

  const usageChunk = parsed.find((chunk) => chunk.usage);
  assert.ok(usageChunk);
  assert.equal(usageChunk.usage.total_tokens, 7);
  assert.equal(usageChunk.choices.length, 0);

  assert.equal(doneMessage, FINAL_MESSAGE);
});

test("streamToSSE: tool calls stream with dense indexes and tool_calls finish reason", async () => {
  const toolCall = { type: "toolCall", id: "call_a", name: "read", arguments: { path: "a.txt" } };
  const message = { role: "assistant", content: [toolCall], stopReason: "toolUse", usage: null };

  const events = eventsOf([
    { type: "start", partial: message },
    { type: "toolcall_start", contentIndex: 0, partial: { content: [toolCall] } },
    { type: "toolcall_delta", contentIndex: 0, delta: '{"path":', partial: { content: [toolCall] } },
    { type: "toolcall_delta", contentIndex: 0, delta: '"a.txt"}', partial: { content: [toolCall] } },
    { type: "toolcall_end", contentIndex: 0, toolCall, partial: { content: [toolCall] } },
    { type: "done", reason: "toolUse", message },
  ]);

  const frames = await collectSse(streamToSSE({
    events,
    id: "chatcmpl-t",
    created: 1,
    model: "p/m",
    includeUsage: false,
    emitReasoning: false,
  }));
  assert.equal(frames.at(-1), "[DONE]");

  const parsed = frames.slice(0, -1).map((frame) => JSON.parse(frame));
  const toolChunks = parsed.flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? []);
  assert.equal(toolChunks[0].index, 0);
  assert.equal(toolChunks[0].id, "call_a");
  assert.equal(toolChunks[0].function.name, "read");
  const args = toolChunks.map((chunk) => chunk.function?.arguments || "").join("");
  assert.deepEqual(JSON.parse(args), { path: "a.txt" });
  assert.equal(parsed.at(-1).choices[0].finish_reason, "tool_calls");
});

test("collectCompletion: returns the final message and surfaces upstream errors", async () => {
  const ok = await collectCompletion(eventsOf([
    { type: "start", partial: FINAL_MESSAGE },
    { type: "done", reason: "stop", message: FINAL_MESSAGE },
  ]));
  assert.equal(ok, FINAL_MESSAGE);

  await assert.rejects(
    () => collectCompletion(eventsOf([
      { type: "error", reason: "error", error: { errorMessage: "quota exceeded" } },
    ])),
    (e) => e.status === 502 && e.code === "upstream_error" && /quota/.test(e.message),
  );
});

test("streamToSSE: thinking deltas only when emitReasoning is on", async () => {
  const events = eventsOf([
    { type: "thinking_delta", contentIndex: 0, delta: "ponder" },
    { type: "text_delta", contentIndex: 1, delta: "answer" },
    { type: "done", reason: "stop", message: FINAL_MESSAGE },
  ]);
  const frames = await collectSse(streamToSSE({
    events, id: "c", created: 1, model: "m", includeUsage: false, emitReasoning: true,
  }));
  const parsed = frames.slice(0, -1).map((frame) => JSON.parse(frame));
  assert.equal(parsed.some((chunk) => chunk.choices?.[0]?.delta?.reasoning_content === "ponder"), true);
});
