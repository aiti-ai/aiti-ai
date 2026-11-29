/**
 * gateway-model-group tests — advanced model config must reach the client
 * (context window / output cap / reasoning / modalities), otherwise the CLI silently
 * downgrades to its built-in assumptions (the 200k-window problem).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  gatewayEnvFor,
  gatewayModelEntries,
  gatewayModelMeta,
  gatewayModelRef,
  isGatewayModel,
} from "./gateway-model-group.ts";

const MODELS = {
  providers: {
    "opencode-go": {
      models: [
        { id: "glm-5.3", name: "GLM-5.3", contextWindow: 1000000, maxTokens: 131072, reasoning: true, input: ["text", "image"], cost: { input: 1 } },
        { id: "tiny", name: "Tiny", contextWindow: 32000, maxTokens: 4096 },
        { id: "img-only", type: "image", contextWindow: 0 },
      ],
    },
    "zai-coding-cn": { models: [{ id: "glm-4.7", name: "GLM-4.7", contextWindow: 200000, maxTokens: 98304 }] },
  },
};

test("entries: chat models only, gateway-prefixed, labeled", () => {
  const entries = gatewayModelEntries(MODELS);
  assert.equal(entries.length, 3, "image-only entries are skipped");
  assert.equal(entries[0].id, "gateway:opencode-go/glm-5.3");
  assert.equal(entries[0].label, "pi: GLM-5.3");
  assert.equal(entries[0].provider, "gateway");
});

test("meta: full advanced config is preserved", () => {
  const meta = gatewayModelMeta(MODELS, "opencode-go/glm-5.3");
  assert.equal(meta.contextWindow, 1000000);
  assert.equal(meta.maxTokens, 131072);
  assert.equal(meta.reasoning, true);
  assert.deepEqual(meta.input, ["text", "image"]);
  assert.equal(gatewayModelMeta(MODELS, "nope/x"), null);
  assert.equal(gatewayModelMeta(null, "opencode-go/glm-5.3"), null);
});

test("anthropic env: window and output cap are declared, base has no /v1", () => {
  const env = gatewayEnvFor({
    baseUrl: "http://gw/api/extensions/aiti-model-gateway/",
    token: "TOKEN",
    family: "anthropic",
    modelRef: "opencode-go/glm-5.3",
    meta: gatewayModelMeta(MODELS, "opencode-go/glm-5.3"),
  });
  assert.equal(env.ANTHROPIC_BASE_URL, "http://gw/api/extensions/aiti-model-gateway", "no /v1 suffix");
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "1000000");
  assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "131072");
  assert.equal(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, "1");
  assert.equal(env.ANTHROPIC_MODEL, "opencode-go/glm-5.3");
});

test("openai env: /v1 base and the token", () => {
  const env = gatewayEnvFor({ baseUrl: "http://gw/x", token: "TOKEN", family: "openai" });
  assert.equal(env.OPENAI_BASE_URL, "http://gw/x/v1");
  assert.equal(env.OPENAI_API_KEY, "TOKEN");
  assert.equal(env.ANTHROPIC_BASE_URL, undefined, "family isolation");
});

test("ref helpers", () => {
  assert.equal(isGatewayModel("gateway:a/b"), true);
  assert.equal(isGatewayModel("a/b"), false);
  assert.equal(gatewayModelRef("gateway:opencode-go/glm-5.3"), "opencode-go/glm-5.3");
  assert.equal(gatewayModelRef("plain/model"), "plain/model");
});

test("meta without a window leaves the env free of window keys (no invented defaults)", () => {
  const env = gatewayEnvFor({ baseUrl: "http://gw/x", token: "T", family: "anthropic", modelRef: "a/b", meta: { maxTokens: 4096 } });
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "4096");
});
