import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { parseArgs } from "../cli/args.mjs";
import { planScene, extractJsonObject, buildPlanPrompt } from "../cli/plan.mjs";
import { defaultScene, validateScene } from "../server/scene.ts";

const CLI = new URL("../cli/aiti-video-studio.mjs", import.meta.url).pathname;

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env, AITI_TEST_USE_HOST_DESKTOP: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function validScene(url = "https://example.com/") {
  const base = defaultScene("AI plan");
  return {
    ...base,
    name: "AI plan",
    target: { ...base.target, url },
    steps: [
      { action: "goto", id: "start", url, narration: "打开示例站点。" },
      { action: "wait", id: "beat", ms: 600, narration: "稍作停顿。" },
    ],
  };
}

test("plan flags parse (--prompt/--dry-run/--force/--gen-concurrency)", () => {
  const args = parseArgs(["plan", "/tmp/x", "--prompt", "demo the signup flow", "--ai-url", "http://127.0.0.1:1/v1", "--dry-run", "--force", "--gen-concurrency", "3"]);
  assert.deepEqual(args._, ["plan", "/tmp/x"]);
  assert.equal(args.prompt, "demo the signup flow");
  assert.equal(args.dryRun, true);
  assert.equal(args.force, true);
  assert.equal(args.genConcurrency, "3");
});

test("extractJsonObject tolerates fences and prose", () => {
  assert.deepEqual(extractJsonObject('here you go:\n```json\n{"a":1}\n```\n'), { a: 1 });
  assert.deepEqual(extractJsonObject('prefix {"b":{"c":2}} suffix'), { b: { c: 2 } });
  assert.equal(extractJsonObject("no json here"), null);
});

test("buildPlanPrompt carries the goal, language and the authoring skill", () => {
  const p = buildPlanPrompt({ description: "demo checkout", language: "en-US", url: "https://shop.example/", skill: "SKILL-BODY" });
  assert.match(p.system, /STRICT JSON/);
  const user = p.messages[0].content;
  assert.match(user, /demo checkout/);
  assert.match(user, /en-US/);
  assert.match(user, /https:\/\/shop\.example\//);
  assert.match(user, /SKILL-BODY/);
  assert.match(user, /scene\.json/);
});

test("planScene validates the AI answer before it can be written", async () => {
  const good = await planScene({
    description: "demo",
    name: "Demo",
    invokeAI: async () => ({ text: JSON.stringify(validScene()) }),
  });
  assert.equal(good.ok, true, good.errors.join("\n"));
  assert.equal(good.scene.steps.length, 2);

  const empty = await planScene({ description: "demo", invokeAI: async () => ({ text: "I cannot help with that." }) });
  assert.equal(empty.ok, false);
  assert.match(empty.errors.join("\n"), /did not return a JSON object/);

  const invalid = await planScene({
    description: "demo",
    invokeAI: async () => ({ text: JSON.stringify({ ...validScene(), steps: [{ action: "click" }] }) }),
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.length > 0);
});

test("planScene fills target.url from --url when the model omits it", async () => {
  const scene = validScene();
  delete scene.target.url;
  const r = await planScene({
    description: "demo",
    url: "https://example.com/from-flag",
    invokeAI: async () => ({ text: JSON.stringify(scene) }),
  });
  assert.equal(r.ok, true, r.errors.join("\n"));
  assert.equal(r.scene.target.url, "https://example.com/from-flag");
});

test("CLI plan writes scene.json through a real chat-completions endpoint", { timeout: 60_000 }, async () => {
  const scene = validScene();
  const ai = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const userText = (parsed.messages || []).map((m) => String(m.content || "")).join("\n");
      if (!/demo the checkout flow/.test(userText)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unexpected request" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "fixture", choices: [{ message: { content: JSON.stringify(scene) } }] }));
    });
  });
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-cli-plan-"));
  const project = join(root, "planned");
  try {
    const res = await runCli(["plan", project, "--prompt", "demo the checkout flow", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "fixture", "--json"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    const written = JSON.parse(readFileSync(join(project, "scene.json"), "utf8"));
    assert.equal(written.steps.length, 2);
    assert.equal(validateScene(written).ok, true);

    // existing scene.json is protected unless --force
    const again = await runCli(["plan", project, "--prompt", "demo the checkout flow", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "fixture", "--json"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.notEqual(again.code, 0);
    assert.match(again.stderr, /already exists/);

    // dry run never writes
    const dryDir = join(root, "dry");
    const dry = await runCli(["plan", dryDir, "--prompt", "demo the checkout flow", "--ai-url", `http://127.0.0.1:${ai.address().port}/v1`, "--ai-model", "fixture", "--dry-run"], { AITI_VS_DATA_ROOT: join(root, "data") });
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(existsSync(join(dryDir, "scene.json")), false);
    const parsedDry = JSON.parse(dry.stdout);
    assert.equal(parsedDry.ok, true);
    writeFileSync(join(root, "unused.txt"), "");
  } finally {
    ai.close();
  }
});
