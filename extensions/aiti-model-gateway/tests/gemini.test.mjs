/**
 * Gemini surface mapping tests (pure functions — no host, no network).
 *
 * The wire shape is pinned to what gemini-cli actually sends (captured 2026-11-29):
 *   POST /v1beta/models/<model>:generateContent
 *   body: { contents, systemInstruction, generationConfig, tools?, toolConfig? }
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  geminiErrorBody,
  geminiModelsPayload,
  geminiUsage,
  parseGeminiPath,
  parseGeminiRequest,
  toGeminiResponse,
} from "../server/gemini.ts";

test("parseGeminiPath handles pi refs (slashes) and both actions", () => {
  const a = parseGeminiPath("v1beta/models/opencode-go/deepseek-v4.1-flash:generateContent");
  assert.deepEqual(a, { model: "opencode-go/deepseek-v4.1-flash", action: "generateContent", altSse: false });

  const b = parseGeminiPath("v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse");
  assert.equal(b?.action, "streamGenerateContent");
  assert.equal(b?.altSse, true);

  assert.equal(parseGeminiPath("v1beta/models/x:countTokens"), null);
  assert.equal(parseGeminiPath("v1beta/other"), null);
});

test("parseGeminiRequest maps system instruction, roles and generation config", () => {
  const parsed = parseGeminiRequest({
    systemInstruction: { parts: [{ text: "be terse" }] },
    contents: [
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ text: "hello" }] },
      { role: "user", parts: [{ text: "again" }] },
    ],
    generationConfig: { temperature: 0.2, maxOutputTokens: 64, topP: 0.9 },
  }, { id: "deepseek-v4.1-flash", provider: "opencode-go", api: "openai-completions", maxTokens: 32 });

  assert.equal(parsed.systemPrompt, "be terse");
  assert.deepEqual(parsed.messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.equal(parsed.options.temperature, 0.2);
  // clamped to the model's declared output cap
  assert.equal(parsed.options.maxTokens, 32);
  assert.equal(parsed.options.samplingParams.topP, 0.9);
});

test("parseGeminiRequest maps functionDeclarations and toolConfig", () => {
  const parsed = parseGeminiRequest({
    contents: [{ role: "user", parts: [{ text: "read a file" }] }],
    tools: [{ functionDeclarations: [{ name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } }] }],
    toolConfig: { functionCallingConfig: { mode: "NONE" } },
  }, { id: "m", provider: "p" });

  assert.equal(parsed.tools?.length, 1);
  assert.equal(parsed.tools?.[0].name, "read_file");
  assert.equal(parsed.toolChoice, "none");
});

test("parseGeminiRequest pairs functionCall/functionResponse turns", () => {
  const parsed = parseGeminiRequest({
    contents: [
      { role: "user", parts: [{ text: "list" }] },
      { role: "model", parts: [{ functionCall: { name: "ls", args: { dir: "/tmp" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "ls", response: { entries: 2 } } }] },
    ],
  }, { id: "m", provider: "p" });

  const assistant = parsed.messages.find((m) => m.role === "assistant");
  assert.equal(assistant.content[0].type, "toolCall");
  assert.equal(assistant.content[0].name, "ls");
  assert.deepEqual(assistant.content[0].arguments, { dir: "/tmp" });

  const toolResult = parsed.messages.find((m) => m.role === "toolResult");
  assert.equal(toolResult.toolCallId, assistant.content[0].id);
  assert.match(toolResult.content[0].text, /entries/);
});

test("parseGeminiRequest asks for JSON when responseMimeType is application/json", () => {
  const parsed = parseGeminiRequest({
    systemInstruction: { parts: [{ text: "route the task" }] },
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: { type: "object", properties: { score: { type: "number" } } } },
  }, { id: "m", provider: "p" });

  assert.match(parsed.systemPrompt, /single JSON value/);
  assert.match(parsed.systemPrompt, /score/);
});

test("parseGeminiRequest rejects malformed input and warns on unsupported parts", () => {
  assert.throws(() => parseGeminiRequest({ contents: [] }, { id: "m" }), /contents is required/);
  const parsed = parseGeminiRequest({
    contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AAA" } }, { text: "look" }] }],
    generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
  }, { id: "m", provider: "p" });
  assert.ok(parsed.warnings.some((w) => /media parts are not supported/.test(w)));
  assert.ok(parsed.warnings.some((w) => /thinkingConfig is not mapped/.test(w)));
});

test("toGeminiResponse maps text, tool calls, finish reason and usage", () => {
  const resp = toGeminiResponse({
    content: [{ type: "text", text: "hello" }, { type: "toolCall", id: "c1", name: "ls", arguments: { dir: "/" } }],
    stopReason: "toolUse",
    usage: { input: 10, output: 4, cacheRead: 2, totalTokens: 14 },
  }, { model: "opencode-go/deepseek-v4.1-flash" });

  const candidate = resp.candidates[0];
  assert.equal(candidate.content.role, "model");
  assert.equal(candidate.content.parts[0].text, "hello");
  assert.deepEqual(candidate.content.parts[1].functionCall, { name: "ls", args: { dir: "/" } });
  assert.equal(candidate.finishReason, "STOP");
  assert.deepEqual(resp.usageMetadata, {
    promptTokenCount: 10,
    candidatesTokenCount: 4,
    cachedContentTokenCount: 2,
    totalTokenCount: 14,
  });
  assert.equal(resp.modelVersion, "opencode-go/deepseek-v4.1-flash");
});

test("toGeminiResponse marks truncated and failed turns", () => {
  assert.equal(toGeminiResponse({ content: [{ type: "text", text: "x" }], stopReason: "length" }, { model: "m" }).candidates[0].finishReason, "MAX_TOKENS");
  assert.equal(toGeminiResponse({ content: [{ type: "text", text: "x" }], stopReason: "error" }, { model: "m" }).candidates[0].finishReason, "OTHER");
});

test("geminiUsage fills total when the provider omits it", () => {
  assert.equal(geminiUsage({ input: 3, output: 2 }).totalTokenCount, 5);
});

test("geminiErrorBody mirrors the HTTP status into a Gemini status string", () => {
  assert.equal(geminiErrorBody(401, "nope").error.status, "UNAUTHENTICATED");
  assert.equal(geminiErrorBody(429, "slow down").error.status, "RESOURCE_EXHAUSTED");
  assert.equal(geminiErrorBody(502, "boom").error.status, "INTERNAL");
  assert.equal(geminiErrorBody(404, "missing", "model_not_found").error.details[0].reason, "model_not_found");
});

test("geminiModelsPayload exposes refs as models/<provider>/<id>", () => {
  const payload = geminiModelsPayload([{ provider: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek 4.1 Flash", contextWindow: 200000, maxTokens: 8192 }]);
  const model = payload.models[0];
  assert.equal(model.name, "models/opencode-go/deepseek-v4.1-flash");
  assert.equal(model.displayName, "DeepSeek 4.1 Flash");
  assert.equal(model.inputTokenLimit, 200000);
  assert.deepEqual(model.supportedGenerationMethods, ["generateContent", "streamGenerateContent"]);
});
