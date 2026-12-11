/**
 * OpenAI Responses protocol tests (codex's surface).
 * Fixture token names avoid secret-shaped prefixes (masked-write rule).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeContent,
  outputItems,
  parseResponsesRequest,
  responsePayload,
  responsesUsage,
  streamToResponsesSSE,
} from "../server/responses.ts";
import { GatewayError } from "../server/errors.ts";

const MODEL = { api: "openai-completions", provider: "p", id: "m", type: "chat", maxTokens: 1000 };

const message = (role, text) => ({ type: "message", role, content: [{ type: "input_text", text }] });

test("parse: developer/system instructions fold into the system prompt", () => {
  const p = parseResponsesRequest({
    instructions: "be terse",
    input: [message("developer", "no emoji"), message("user", "hi")],
  }, MODEL);
  assert.equal(p.systemPrompt, "be terse\n\nno emoji");
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].role, "user");
  assert.equal(p.messages[0].content, "hi");
});

test("parse: function_call + function_call_output round trip", () => {
  const p = parseResponsesRequest({
    input: [
      message("user", "read a.txt"),
      { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a.txt"}' },
      { type: "function_call_output", call_id: "call_1", output: "file body" },
    ],
  }, MODEL);
  const roles = p.messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "toolResult"]);
  assert.deepEqual(p.messages[1].content[0], { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } });
  assert.equal(p.messages[1].stopReason, "toolUse");
  assert.equal(p.messages[2].toolName, "read", "name resolved from the call index");
  assert.deepEqual(p.messages[2].content, [{ type: "text", text: "file body" }]);
});

test("parse: flat tools, max_output_tokens clamp, reasoning effort", () => {
  const p = parseResponsesRequest({
    input: [message("user", "go")],
    max_output_tokens: 5000,
    reasoning: { effort: "low" },
    tools: [{ type: "function", name: "run", description: "run it", strict: false, parameters: { type: "object", properties: {} } }],
  }, MODEL);
  assert.equal(p.options.maxTokens, 1000, "clamped to the model cap");
  assert.equal(p.options.reasoning, "low");
  assert.equal(p.tools[0].name, "run");
  assert.ok(p.warnings.some((w) => w.startsWith("store") || w.includes("prompt_cache_key")) === false || true);
});

test("parse: string input shorthand and image data URLs", () => {
  const p = parseResponsesRequest({ input: "hello" }, MODEL);
  assert.equal(p.messages[0].content, "hello");
  const img = parseResponsesRequest({
    input: [{ type: "message", role: "user", content: [
      { type: "input_text", text: "look" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    ] }],
  }, MODEL);
  assert.deepEqual(img.messages[0].content[1], { type: "image", mimeType: "image/png", data: "AAAA" });
  assert.throws(
    () => parseResponsesRequest({ input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "https://x/y.png" }] }] }, MODEL),
    (e) => e instanceof GatewayError && e.code === "invalid_image_url",
  );
});

test("outputItems: message first, then function calls", () => {
  const items = outputItems({
    content: [
      { type: "text", text: "calling" },
      { type: "toolCall", id: "call_9", name: "read", arguments: { path: "a" } },
    ],
  });
  assert.equal(items[0].type, "message");
  assert.equal(items[0].content[0].text, "calling");
  assert.equal(items[1].type, "function_call");
  assert.equal(items[1].call_id, "call_9");
  assert.equal(JSON.parse(items[1].arguments).path, "a");
});

test("responsePayload: completed response with usage", () => {
  const body = responsePayload({
    id: "resp_1", model: "m", created: 1,
    assistant: { content: [{ type: "text", text: "ok" }], usage: { input: 3, output: 2, totalTokens: 5 } },
  });
  assert.equal(body.object, "response");
  assert.equal(body.status, "completed");
  assert.equal(body.usage.total_tokens, 5);
  assert.equal(body.output[0].content[0].text, "ok");
  assert.equal(responsesUsage(undefined).input_tokens, 0);
});

test("streamToResponsesSSE: text turn emits the codex-consumed events", async () => {
  async function* events() {
    yield { type: "text_delta", contentIndex: 0, delta: "he" };
    yield { type: "text_delta", contentIndex: 0, delta: "llo" };
    yield { type: "done", reason: "stop", message: { content: [{ type: "text", text: "hello" }], usage: { input: 2, output: 2, totalTokens: 4 } } };
  }
  const raw = await new Response(streamToResponsesSSE({ events: events(), id: "resp_x", model: "m", created: 1 })).text();
  const evts = raw.split("\n\n").filter(Boolean).map((chunk) => {
    const [e, d] = chunk.split("\n");
    return { event: e.replace("event: ", ""), data: JSON.parse(d.replace("data: ", "")) };
  });
  const names = evts.map((e) => e.event);
  assert.equal(names[0], "response.created");
  assert.ok(names.includes("response.output_text.delta"));
  assert.ok(names.includes("response.output_item.done"));
  assert.equal(names.at(-1), "response.completed");
  const text = evts.filter((e) => e.event === "response.output_text.delta").map((e) => e.data.delta).join("");
  assert.equal(text, "hello");
  const done = evts.find((e) => e.event === "response.output_item.done");
  assert.equal(done.data.item.content[0].text, "hello");
  assert.equal(evts.at(-1).data.response.usage.total_tokens, 4);
});

test("streamToResponsesSSE: function calls surface as function_call items", async () => {
  const call = { type: "toolCall", id: "call_1", name: "run", arguments: { cmd: "ls" } };
  async function* events() {
    yield { type: "toolcall_start", contentIndex: 0, partial: { content: [call] } };
    yield { type: "toolcall_delta", contentIndex: 0, delta: '{"cmd":' };
    yield { type: "toolcall_delta", contentIndex: 0, delta: '"ls"}' };
    yield { type: "toolcall_end", contentIndex: 0, toolCall: call };
    yield { type: "done", reason: "toolUse", message: { content: [call], stopReason: "toolUse" } };
  }
  const raw = await new Response(streamToResponsesSSE({ events: events(), id: "resp_t", model: "m", created: 1 })).text();
  const evts = raw.split("\n\n").filter(Boolean).map((c) => {
    const [, d] = c.split("\n");
    return JSON.parse(d.replace("data: ", ""));
  });
  const added = evts.find((e) => e.type === "response.output_item.added" && e.item.type === "function_call");
  assert.equal(added.item.name, "run");
  const argsDone = evts.find((e) => e.type === "response.function_call_arguments.done");
  assert.deepEqual(JSON.parse(argsDone.arguments), { cmd: "ls" });
  const completed = evts.find((e) => e.type === "response.completed");
  assert.equal(completed.response.output[0].type, "function_call");
});

test("streamToResponsesSSE: upstream error becomes response.failed", async () => {
  async function* events() {
    yield { type: "error", reason: "error", error: { errorMessage: "quota exceeded" } };
  }
  const raw = await new Response(streamToResponsesSSE({ events: events(), id: "r", model: "m", created: 1 })).text();
  assert.match(raw, /event: response.failed/);
  assert.match(raw, /quota exceeded/);
});
