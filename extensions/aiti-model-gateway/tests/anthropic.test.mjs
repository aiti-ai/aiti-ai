/**
 * Anthropic Messages protocol translation tests (pure functions).
 * Fixture token names avoid secret-shaped prefixes (masked-write rule).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  anthropicUsage,
  errorPayloadFor,
  messagePayload,
  parseMessagesRequest,
  streamToAnthropicSSE,
} from "../server/anthropic.ts";
import { GatewayError } from "../server/errors.ts";

const MODEL = { api: "anthropic-messages", provider: "test-provider", id: "test-model", type: "chat" };

test("parse: system string + text blocks, max_tokens required", () => {
  const p = parseMessagesRequest({
    model: "p/m",
    max_tokens: 100,
    system: [{ type: "text", text: "be terse" }, { type: "text", text: "no emoji" }],
    messages: [{ role: "user", content: "hi" }],
  }, MODEL);
  assert.equal(p.systemPrompt, "be terse\n\nno emoji");
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].content, "hi");
  assert.equal(p.options.maxTokens, 100);

  const missing = parseMessagesRequest({ messages: [{ role: "user", content: "x" }] }, MODEL);
  assert.ok(missing.warnings.some((w) => w.includes("max_tokens")));
});

test("parse: assistant tool_use + user tool_result split into pi toolResult", () => {
  const p = parseMessagesRequest({
    max_tokens: 50,
    messages: [
      { role: "user", content: "read a.txt" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.txt" } }] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "file body" },
        { type: "text", text: "now summarize" },
      ] },
    ],
  }, MODEL);

  const roles = p.messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "toolResult", "user"]);

  const toolCall = p.messages[1].content[0];
  assert.equal(toolCall.type, "toolCall");
  assert.equal(toolCall.name, "read");
  assert.deepEqual(toolCall.arguments, { path: "a.txt" });
  assert.equal(p.messages[1].stopReason, "toolUse");

  const result = p.messages[2];
  assert.equal(result.toolCallId, "toolu_1");
  assert.equal(result.toolName, "read", "name resolved from the assistant tool_use index");
  assert.deepEqual(result.content, [{ type: "text", text: "file body" }]);
  assert.equal(result.isError, false);
});

test("parse: image blocks (base64 ok, url refused) + anthropic tools", () => {
  const p = parseMessagesRequest({
    max_tokens: 10,
    messages: [{ role: "user", content: [
      { type: "text", text: "what is this" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
    ] }],
    tools: [{ name: "read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
  }, MODEL);
  const content = p.messages[0].content;
  assert.ok(Array.isArray(content));
  assert.deepEqual(content[1], { type: "image", data: "AAAA", mimeType: "image/jpeg" });
  assert.equal(p.tools[0].name, "read");
  assert.deepEqual(p.tools[0].parameters.properties.path.type, "string");

  assert.throws(
    () => parseMessagesRequest({
      max_tokens: 10,
      messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x/y.png" } }] }],
    }, MODEL),
    (e) => e instanceof GatewayError && e.code === "invalid_image_url",
  );
});

test("parse: unknown role and empty messages rejected", () => {
  assert.throws(() => parseMessagesRequest({ messages: [] }, MODEL), (e) => e.status === 400);
  assert.throws(
    () => parseMessagesRequest({ max_tokens: 5, messages: [{ role: "system", content: "x" }] }, MODEL),
    (e) => e.code === "invalid_messages",
  );
});

test("messagePayload: text + tool_use + stop_reason mapping", () => {
  const text = messagePayload({
    id: "msg_1", model: "m",
    assistant: { content: [{ type: "text", text: "hello" }], stopReason: "stop", usage: { input: 3, output: 2 } },
  });
  assert.equal(text.type, "message");
  assert.equal(text.content[0].text, "hello");
  assert.equal(text.stop_reason, "end_turn");
  assert.deepEqual(text.usage, { input_tokens: 3, output_tokens: 2 });

  const tool = messagePayload({
    id: "msg_2", model: "m",
    assistant: { content: [{ type: "toolCall", id: "toolu_9", name: "read", arguments: { path: "a" } }], stopReason: "toolUse" },
  });
  assert.equal(tool.content[0].type, "tool_use");
  assert.equal(tool.content[0].id, "toolu_9");
  assert.equal(tool.stop_reason, "tool_use");

  const limited = messagePayload({ id: "m", model: "m", assistant: { content: [], stopReason: "length" } });
  assert.equal(limited.stop_reason, "max_tokens");
  assert.deepEqual(limited.content, [{ type: "text", text: "" }]);
});

test("streamToAnthropicSSE: text deltas produce the anthropic event sequence", async () => {
  async function* events() {
    yield { type: "start" };
    yield { type: "text_delta", contentIndex: 0, delta: "he" };
    yield { type: "text_delta", contentIndex: 0, delta: "llo" };
    yield { type: "done", reason: "stop", message: { content: [{ type: "text", text: "hello" }], stopReason: "stop", usage: { input: 4, output: 2 } } };
  }
  const text = await new Response(streamToAnthropicSSE({ events: events(), id: "msg_x", model: "m" })).text();
  const events2 = text.split("\n\n").filter(Boolean).map((chunk) => {
    const [e1, d1] = chunk.split("\n");
    return { event: e1.replace("event: ", ""), data: JSON.parse(d1.replace("data: ", "")) };
  });
  assert.deepEqual(events2.map((e) => e.event), [
    "message_start", "ping", "content_block_start", "content_block_delta", "content_block_delta",
    "content_block_stop", "message_delta", "message_stop",
  ]);
  assert.equal(events2[3].data.delta.text, "he");
  assert.equal(events2[6].data.delta.stop_reason, "end_turn");
  assert.equal(events2[6].data.usage.input_tokens, 4);
});

test("streamToAnthropicSSE: tool_use streams input_json_delta fragments", async () => {
  const call = { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } };
  async function* events() {
    yield { type: "toolcall_start", contentIndex: 0, partial: { content: [call] } };
    yield { type: "toolcall_delta", contentIndex: 0, delta: '{"path":' };
    yield { type: "toolcall_delta", contentIndex: 0, delta: '"a.txt"}' };
    yield { type: "toolcall_end", contentIndex: 0, toolCall: call };
    yield { type: "done", reason: "toolUse", message: { content: [call], stopReason: "toolUse" } };
  }
  const text = await new Response(streamToAnthropicSSE({ events: events(), id: "msg_t", model: "m" })).text();
  const parsed = text.split("\n\n").filter(Boolean).map((c) => {
    const [, d] = c.split("\n");
    return JSON.parse(d.replace("data: ", ""));
  });
  const start = parsed.find((p) => p.type === "content_block_start");
  assert.equal(start.content_block.type, "tool_use");
  assert.equal(start.content_block.name, "read");
  const fragments = parsed.filter((p) => p.delta?.type === "input_json_delta").map((p) => p.delta.partial_json).join("");
  assert.deepEqual(JSON.parse(fragments), { path: "a.txt" });
  const delta = parsed.find((p) => p.type === "message_delta");
  assert.equal(delta.delta.stop_reason, "tool_use");
});

test("streamToAnthropicSSE: upstream error becomes an anthropic error frame", async () => {
  async function* events() {
    yield { type: "error", reason: "error", error: { errorMessage: "quota exceeded" } };
  }
  const text = await new Response(streamToAnthropicSSE({ events: events(), id: "m", model: "m" })).text();
  assert.match(text, /event: error/);
  assert.match(text, /quota exceeded/);
});

test("errorPayloadFor: anthropic error envelope + status mapping", () => {
  const auth = errorPayloadFor(new GatewayError(401, "bad key"));
  assert.equal(auth.status, 401);
  assert.deepEqual(auth.body, { type: "error", error: { type: "authentication_error", message: "bad key" } });
  const upstream = errorPayloadFor(new GatewayError(502, "boom", { code: "upstream_error" }));
  assert.equal(upstream.body.error.type, "api_error");
  assert.equal(anthropicUsage(undefined), undefined);
});
