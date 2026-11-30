/**
 * session-manager — reasoning lane guards for the CLI adapters that spell the
 * reasoning role instead of streaming it separately (Cline family, goose/factory/amp
 * simple-cli family).
 *
 * The bug class: `role === "assistant" ? "assistant" : "user"` sends a reasoning row
 * into the user lane, so the viewer shows the agent quoting its own prompt, and the
 * index/search attributes it to the wrong side. The rule pinned here is the same as
 * everywhere else: a thought is never a row of its own — it rides on the next
 * assistant row and never merges into the body.
 *
 * Run: node --experimental-strip-types --test extensions/session-manager/lib/agents/reasoning-lanes.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ROOT = mkdtempSync(join(tmpdir(), "reasoning-lanes-"));
// HOME + USERPROFILE: Windows os.homedir() reads USERPROFILE only; every fixture lives
// under the sandbox home (adapters resolve homedir() lazily).
process.env.HOME = ROOT;
process.env.USERPROFILE = ROOT;

const { createClineFamilyAdapter } = await import("./cline.ts");
const simpleCli = await import("./simple-cli.ts");
globalThis.__simpleCli = simpleCli;

test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* temp */ } });

test("cline: reasoning 行挂到其后 assistant，不落成 user 行", () => {
  const taskId = "task-think-1";
  const dir = join(ROOT, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks", taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "api_conversation_history.json"), JSON.stringify([
    { role: "user", content: [{ type: "text", text: "查一下 hook" }] },
    { role: "reasoning", content: [{ type: "text", text: "先看 hook 文档" }] },
    { role: "assistant", modelInfo: { modelId: "claude-sonnet-9" }, content: [{ type: "text", text: "有，大致这样" }] },
  ]));
  // Task index next to the family root: title/cwd come from here.
  const stateDir = join(ROOT, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "taskHistory.json"), JSON.stringify([{ id: taskId, task: "查一下 hook", workspace: "/tmp/proj" }]));

  const adapter = createClineFamilyAdapter();
  const ref = adapter.list().find((r) => r.sid === taskId);
  assert.ok(ref, "task listed");
  const parsed = adapter.parse(ref);
  assert.ok(parsed);
  assert.deepEqual(parsed.messages.map((m) => m.role), ["user", "assistant"], "reasoning 行不落成 user");
  assert.equal(parsed.messages[1].text, "有，大致这样", "正文不含思考");
  assert.equal(parsed.messages[1].thinking, "先看 hook 文档");
  assert.equal(parsed.messages[1].model, "claude-sonnet-9", "模型戳不受影响");
});

test("goose: reasoning 行挂到其后 assistant，不落成 user 行", () => {
  const { createGooseAdapter } = globalThis.__simpleCli;
  const dir = join(ROOT, ".config", "goose", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "20261130-goose.jsonl"), [
    JSON.stringify({ role: "user", content: [{ type: "text", text: "查一下 hook" }], created: 1795872000 }),
    JSON.stringify({ role: "thinking", content: [{ type: "text", text: "先看 hook 文档" }], created: 1795872010 }),
    JSON.stringify({ role: "assistant", content: [{ type: "text", text: "有，大致这样" }], created: 1795872020 }),
  ].join("\n") + "\n");
  const adapter = createGooseAdapter();
  const ref = adapter.list().find((r) => r.sid.includes("goose"));
  assert.ok(ref, "goose session listed");
  const parsed = adapter.parse(ref);
  assert.ok(parsed);
  assert.deepEqual(parsed.messages.map((m) => m.role), ["user", "assistant"], "reasoning 行不落成 user");
  assert.equal(parsed.messages[1].text, "有，大致这样");
  assert.equal(parsed.messages[1].thinking, "先看 hook 文档");
});
