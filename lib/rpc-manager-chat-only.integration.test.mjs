import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });

const EXTENSION_MODEL_ERROR = "extprov/ext-model is provided by an extension, and Chat only loads no extensions. Choose another model or tool preset.";

/**
 * Hermetic precondition (#804): the extension's provider must be the ONLY model
 * source. Ambient provider credentials (a developer shell exporting
 * OPENROUTER_API_KEY, a CI job with OPENAI_API_KEY, …) add real models to the
 * runtime, the chat-only session then falls back to one of them, and the
 * "no model to run" path this test covers never happens. Credentials and the
 * user config root are therefore parked for the duration of the test and
 * restored afterwards; nothing here talks to the network.
 */
function parkAmbientProviderEnv() {
  const parked = new Map();
  const park = (key) => { parked.set(key, process.env[key]); delete process.env[key]; };
  for (const key of Object.keys(process.env)) {
    if (/(_API_KEY|_TOKEN|_BASE_URL|_API_BASE)$/i.test(key)) park(key);
    else if (/^(OPENROUTER|OPENAI|ANTHROPIC|GEMINI|GOOGLE_GENERATIVE_AI|ZAI|MOONSHOT|DEEPSEEK|GROQ|MISTRAL|XAI|CEREBRAS|TOGETHER)_/i.test(key)) park(key);
  }
  return () => {
    for (const [key, value] of parked) if (value !== undefined) process.env[key] = value;
  };
}

test("Chat only names a model only an extension provides instead of a bare not found (#804)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-chat-only-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(parkAmbientProviderEnv());
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.PI_CODING_AGENT_DIR = dir;
  // Sandbox home too: ~/.pi settings must not contribute providers either.
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
  });
  // The extension's provider is the only model source, and the default model.
  await mkdir(join(dir, "extensions"), { recursive: true });
  await writeFile(join(dir, "extensions", "extprov.ts"), `export default function (pi) {
  pi.registerProvider("extprov", { baseUrl: "http://127.0.0.1:9", apiKey: "dummy", api: "openai-completions",
    models: [{ id: "ext-model", name: "Ext", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }] });
}
`);
  await writeFile(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "extprov", defaultModel: "ext-model" }));

  const { rememberProviderModels } = await jiti.import("./deferred-provider-models.ts");
  const { startRpcSession } = await jiti.import("./rpc-manager.ts");
  // The model selector's listing loads extensions, as /api/models does.
  const listing = await createAgentSessionServices({ cwd: dir, agentDir: dir });
  await rememberProviderModels(listing.modelRuntime);

  const { session } = await startRpcSession("__new__chat-only", "", dir, { toolNames: [] });
  t.after(() => session.shutdown());
  await assert.rejects(
    session.send({ type: "set_model", provider: "extprov", modelId: "ext-model" }),
    { message: EXTENSION_MODEL_ERROR },
  );
  // Left without a model, the prompt names the default it could not load, not a missing API key.
  await assert.rejects(session.send({ type: "prompt", message: "hi" }), { message: EXTENSION_MODEL_ERROR });

  // A model the browser chose is refused rather than replaced by another one.
  await assert.rejects(
    startRpcSession("__new__chat-only-chosen", "", dir, {
      toolNames: [],
      initialModel: { provider: "extprov", modelId: "ext-model" },
    }),
    { message: EXTENSION_MODEL_ERROR },
  );
});
