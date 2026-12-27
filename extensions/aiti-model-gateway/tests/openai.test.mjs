import test from "node:test";
import assert from "node:assert/strict";

import {
  completionPayload,
  finishReasonOf,
  openAiUsage,
  parseChatRequest,
  textOfBlocks,
  textOfContent,
  toolCallsOf,
} from "../server/openai.ts";
import { GatewayError } from "../server/errors.ts";

const MODEL = { api: "openai-completions", provider: "test-provider", id: "test-model", type: "chat" };

test("parseChatRequest: system messages merge into systemPrompt", () => {
  const parsed = parseChatRequest({
    model: "test-provider/test-model",
    messages: [
      { role: "system", content: "be brief" },
      { role: "developer", content: "no emoji" },
      { role: "user", content: "hi" },
    ],
  }, MODEL);
  assert.equal(parsed.systemPrompt, "be brief\n\nno emoji");
  assert.equal(parsed.messages.length, 1);
  assert.equal(parsed.messages[0].role, "user");
  assert.equal(parsed.messages[0].content, "hi");
  assert.ok(parsed.messages[0].timestamp > 0);
});

test("parseChatRequest: multimodal user content keeps data-url images", () => {
  const parsed = parseChatRequest({
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    }],
  }, MODEL);
  const content = parsed.messages[0].content;
  assert.ok(Array.isArray(content));
  assert.deepEqual(content[0], { type: "text", text: "what is this" });
  assert.deepEqual(content[1], { type: "image", mimeType: "image/png", data: "AAAA" });
});

test("parseChatRequest: remote image URLs are refused", () => {
  assert.throws(
    () => parseChatRequest({
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/x.png" } }] }],
    }, MODEL),
    (e) => e instanceof GatewayError && e.status === 400 && e.code === "invalid_image_url",
  );
});

test("parseChatRequest: assistant tool_calls + tool results map to pi messages", () => {
  const parsed = parseChatRequest({
    messages: [
      { role: "user", content: "read a.txt" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "hello" },
    ],
  }, MODEL);

  const assistant = parsed.messages[1];
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.stopReason, "toolUse");
  assert.deepEqual(assistant.content, [{
    type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" },
  }]);

  const toolResult = parsed.messages[2];
  assert.equal(toolResult.role, "toolResult");
  assert.equal(toolResult.toolCallId, "call_1");
  assert.equal(toolResult.toolName, "read");
  assert.deepEqual(toolResult.content, [{ type: "text", text: "hello" }]);
  assert.equal(toolResult.isError, false);
});

test("parseChatRequest: invalid tool arguments are preserved as argumentsError", () => {
  const parsed = parseChatRequest({
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", tool_calls: [{ id: "c1", function: { name: "x", arguments: "{oops" } }] },
    ],
  }, MODEL);
  const block = parsed.messages[1].content[0];
  assert.deepEqual(block.arguments, {});
  assert.match(block.argumentsError, /JSON/);
  assert.equal(parsed.messages[1].stopReason, "toolUse");
});

test("parseChatRequest: tools normalize and tool_choice degrades", () => {
  const parsed = parseChatRequest({
    messages: [{ role: "user", content: "go" }],
    tools: [{ type: "function", function: { name: "read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
    tool_choice: { type: "function", function: { name: "read" } },
  }, MODEL);
  assert.equal(parsed.tools.length, 1);
  assert.equal(parsed.tools[0].name, "read");
  assert.equal(parsed.toolChoice, "auto");
  assert.ok(parsed.warnings.some((w) => w.includes("tool_choice")));
});

test("parseChatRequest: n>1 rejected, noise parameters ignored with warnings", () => {
  assert.throws(
    () => parseChatRequest({ messages: [{ role: "user", content: "x" }], n: 3 }, MODEL),
    (e) => e instanceof GatewayError && e.code === "unsupported_parameter",
  );
  const parsed = parseChatRequest({
    messages: [{ role: "user", content: "x" }],
    stop: ["a"], response_format: { type: "json_object" }, user: "u1", logprobs: true,
  }, MODEL);
  assert.ok(parsed.warnings.some((w) => w.startsWith("stop")));
  assert.ok(parsed.warnings.some((w) => w.startsWith("response_format")));
});

test("parseChatRequest: sampling options and reasoning map", () => {
  const parsed = parseChatRequest({
    messages: [{ role: "user", content: "x" }],
    max_tokens: 64,
    temperature: 0.3,
    top_p: 0.9,
    seed: 7,
    reasoning_effort: "low",
  }, MODEL);
  assert.equal(parsed.options.maxTokens, 64);
  assert.equal(parsed.options.temperature, 0.3);
  assert.equal(parsed.options.reasoning, "low");
  // default (no reasoning_effort): no thinking level is sent, so the model keeps its own
  // behavior (forcing a level used to downgrade reasoning models)
  const def = parseChatRequest({ messages: [{ role: "user", content: "x" }] }, MODEL);
  assert.equal(def.options.reasoning, undefined);
  assert.deepEqual(parsed.options.samplingParams, { top_p: 0.9, seed: 7 });
});

test("parseChatRequest: all-empty messages fail with a clear 400", () => {
  assert.throws(
    () => parseChatRequest({ messages: [{ role: "user", content: "" }] }, MODEL),
    (e) => e instanceof GatewayError && e.status === 400 && e.code === "invalid_messages",
  );
});

test("parseChatRequest: unsupported role and empty messages fail with 400", () => {
  assert.throws(() => parseChatRequest({}, MODEL), (e) => e instanceof GatewayError && e.status === 400);
  assert.throws(
    () => parseChatRequest({ messages: [{ role: "wizard", content: "x" }] }, MODEL),
    (e) => e instanceof GatewayError && e.code === "invalid_messages",
  );
});

test("completionPayload: text stop reason", () => {
  const payload = completionPayload({
    id: "chatcmpl-1",
    created: 1,
    model: "p/m",
    assistant: {
      content: [{ type: "text", text: "hello" }],
      stopReason: "stop",
      usage: { input: 3, output: 2, cacheRead: 1, totalTokens: 5 },
    },
  });
  assert.equal(payload.object, "chat.completion");
  assert.equal(payload.choices[0].message.content, "hello");
  assert.equal(payload.choices[0].finish_reason, "stop");
  assert.deepEqual(payload.usage, {
    prompt_tokens: 3,
    completion_tokens: 2,
    total_tokens: 5,
    prompt_tokens_details: { cached_tokens: 1 },
  });
});

test("completionPayload: tool calls use finish_reason tool_calls and null content", () => {
  const payload = completionPayload({
    id: "chatcmpl-2",
    created: 1,
    model: "p/m",
    assistant: {
      content: [{ type: "toolCall", id: "call_9", name: "read", arguments: { path: "a" } }],
      stopReason: "toolUse",
    },
  });
  assert.equal(payload.choices[0].message.content, null);
  assert.equal(payload.choices[0].finish_reason, "tool_calls");
  assert.equal(payload.choices[0].message.tool_calls[0].id, "call_9");
  assert.equal(payload.choices[0].message.tool_calls[0].function.name, "read");
  assert.deepEqual(JSON.parse(payload.choices[0].message.tool_calls[0].function.arguments), { path: "a" });
});

test("text/tool helpers", () => {
  assert.equal(textOfContent([{ type: "text", text: "a" }, { type: "image" }]), "a");
  assert.equal(textOfBlocks([{ type: "text", text: "x" }, { type: "thinking", thinking: "t" }]), "x");
  assert.deepEqual(toolCallsOf([{ type: "text", text: "x" }]), []);
  assert.equal(finishReasonOf("length", false), "length");
  assert.equal(finishReasonOf("stop", true), "tool_calls");
  assert.equal(openAiUsage(undefined), undefined);
});
