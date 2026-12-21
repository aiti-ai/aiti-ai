#!/usr/bin/env node
/**
 * test-delayed-send.mjs — delayed-send schedule plan surface:
 *   - POST /plans keeps backend/detach/fireAndForget/images/files (sanitized)
 *   - GET /plans list entries do not echo raw attachment base64
 *   - an automatic one-shot fire-and-forget run sends images/files with the prompt,
 *     completes without waiting for a settle, and drops the stored attachments
 *   - a recurring plan keeps attachments and fires again on the next cron tick
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { default: ext } = await import("../index.ts");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiCall(method, path, body) {
  const [pathname, query = ""] = path.split("?");
  const res = await ext.server.api(new Request("http://local" + path, {
    method,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
  }), { path: pathname.split("/").filter(Boolean), method, searchParams: new URLSearchParams(query) });
  return { status: res.status, body: res.body ? await res.json() : null };
}

test("delayed-send plan: attachment sanitize, prompt delivery, fire-and-forget cleanup", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "sched-delayed-"));
  const configDir = join(tmp, "ext", "config");
  mkdirSync(configDir, { recursive: true });
  const oldEnabled = process.env.AITI_AI_SCHEDULE_ENABLED;
  process.env.AITI_AI_SCHEDULE_ENABLED = "1";

  const calls = [];
  let resolveFirstPrompt;
  const firstPromptSeen = new Promise((resolve) => { resolveFirstPrompt = resolve; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), body });
    if (String(url).endsWith("/api/agent/new")) {
      return new Response(JSON.stringify({ success: true, sessionId: "s_delayed", model: { modelId: "m1" } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    resolveFirstPrompt?.();
    return new Response(JSON.stringify({ success: true }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };

  await ext.server.startup({ id: "aiti-ai-schedule", configDir, invokeAI: async () => ({ text: "ok" }) });
  try {
    const at = Date.now() + 80;
    const created = await apiCall("POST", "/plans", {
      name: "delayed",
      schedule: { type: "once", at: new Date(at).toISOString() },
      prompt: "hello",
      mode: "session",
      cwd: "/repo",
      backend: "fake-backend",
      detach: true,
      fireAndForget: true,
      enabled: true,
      autoApprove: true,
      createdBy: "user",
      images: [
        { type: "image", data: "aW1n", mimeType: "image/png" },
        { type: "image", data: "YmFk", mimeType: "text/plain" },
      ],
      files: [{ data: "ZmlsZQ==", mimeType: "application/pdf", filename: "a.pdf" }],
    });
    assert.equal(created.status, 200);
    const id = created.body.plan.id;
    assert.equal(created.body.plan.backend, "fake-backend");
    assert.equal(created.body.plan.detach, true);
    assert.equal(created.body.plan.fireAndForget, true);
    assert.equal("images" in created.body.plan, false, "API response must not echo attachment base64");
    assert.equal("files" in created.body.plan, false);
    const createdRaw = JSON.parse((await import("node:fs")).readFileSync(join(tmp, "ext", "state", "plans.json"), "utf8"));
    const createdStored = createdRaw.find((p) => p.id === id);
    assert.equal(createdStored.images.length, 1);
    assert.equal(createdStored.files.length, 1);

    const listed = await apiCall("GET", "/plans");
    const entry = listed.body.plans.find((p) => p.id === id);
    assert.ok(entry);
    assert.equal("images" in entry, false, "list entries must not echo attachment base64");
    assert.equal("files" in entry, false);

    // The engine tick (1s) fires the once schedule automatically.
    await Promise.race([
      firstPromptSeen,
      wait(6000).then(() => { throw new Error("timeout waiting for the once schedule to fire"); }),
    ]);
    await wait(50);
    assert.equal(calls.length, 2, "ensure_session + prompt");
    assert.match(calls[0].url, /\/api\/agent\/new$/);
    assert.deepEqual({ type: calls[0].body.type, providerType: calls[0].body.providerType, detach: calls[0].body.detach }, {
      type: "ensure_session", providerType: "fake-backend", detach: true,
    });
    assert.match(calls[1].url, /\/api\/agent\/s_delayed$/);
    assert.deepEqual(calls[1].body.images, [{ type: "image", data: "aW1n", mimeType: "image/png" }]);
    assert.deepEqual(calls[1].body.files, [{ data: "ZmlsZQ==", mimeType: "application/pdf", filename: "a.pdf" }]);

    const runs = await apiCall("GET", "/runs?limit=10");
    assert.ok(runs.body.runs.some((r) => r.targetId === "plan:" + id && r.status === "ok" && r.sessionId === "s_delayed"));
    const plans = (await apiCall("GET", "/plans")).body.plans;
    const done = plans.find((p) => p.id === id);
    assert.equal(done.enabled, false, "once plan self-disables");
    assert.equal(done.done, true, "exhausted once plan is reported as processed (not merely disabled)");
    // Attachments are stripped after delivery; raw store can be checked through the module's saved state.
    const raw = JSON.parse((await import("node:fs")).readFileSync(join(tmp, "ext", "state", "plans.json"), "utf8"));
    const saved = raw.find((p) => p.id === id);
    assert.equal(saved.images, undefined);
    assert.equal(saved.files, undefined);
  } finally {
    ext.server.shutdown?.();
    globalThis.fetch = realFetch;
    if (oldEnabled === undefined) delete process.env.AITI_AI_SCHEDULE_ENABLED;
    else process.env.AITI_AI_SCHEDULE_ENABLED = oldEnabled;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("recurring delayed-send plan keeps attachments and fires on subsequent occurrences", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "sched-recurring-"));
  const configDir = join(tmp, "ext", "config");
  mkdirSync(configDir, { recursive: true });
  const oldEnabled = process.env.AITI_AI_SCHEDULE_ENABLED;
  process.env.AITI_AI_SCHEDULE_ENABLED = "1";

  const calls = [];
  let promptCount = 0;
  let resolveTwoPrompts;
  const twoPromptsSeen = new Promise((resolve) => { resolveTwoPrompts = resolve; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(url).endsWith("/api/agent/new")) {
      return new Response(JSON.stringify({ success: true, sessionId: "s_rec", model: { modelId: "m1" } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    promptCount += 1;
    if (promptCount >= 2) resolveTwoPrompts?.();
    return new Response(JSON.stringify({ success: true }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };

  await ext.server.startup({ id: "aiti-ai-schedule", configDir, invokeAI: async () => ({ text: "ok" }) });
  try {
    const created = await apiCall("POST", "/plans", {
      name: "recurring",
      schedule: { type: "cron", expr: "* * * * * *", startAt: Date.now() + 80 },
      prompt: "hello again",
      mode: "session",
      cwd: "/repo",
      backend: "fake-backend",
      fireAndForget: true,
      enabled: true,
      autoApprove: true,
      createdBy: "user",
      images: [{ type: "image", data: "aW1n", mimeType: "image/png" }],
      files: [{ data: "ZmlsZQ==", mimeType: "application/pdf", filename: "a.pdf" }],
    });
    assert.equal(created.status, 200);
    const id = created.body.plan.id;

    await Promise.race([
      twoPromptsSeen,
      wait(8000).then(() => { throw new Error(`timeout waiting for two recurring fires (prompts=${promptCount})`); }),
    ]);
    await wait(50);
    assert.ok(calls.length >= 4, `expected at least two fires (4 calls), got ${calls.length}`);
    const promptCalls = calls.filter((c) => /\/api\/agent\/s_rec$/.test(c.url));
    assert.ok(promptCalls.length >= 2, "recurring plan should fire more than once");
    for (const call of promptCalls) {
      assert.deepEqual(call.body.images, [{ type: "image", data: "aW1n", mimeType: "image/png" }]);
      assert.deepEqual(call.body.files, [{ data: "ZmlsZQ==", mimeType: "application/pdf", filename: "a.pdf" }]);
    }
    const raw = JSON.parse((await import("node:fs")).readFileSync(join(tmp, "ext", "state", "plans.json"), "utf8"));
    const stored = raw.find((p) => p.id === id);
    assert.equal(stored.enabled, true, "recurring plan stays enabled");
    assert.equal(stored.images.length, 1, "recurring plan keeps attachments for future fires");
    assert.equal(stored.files.length, 1);

    // Editing other fields through the schedule UI sends the plain cron text back;
    // the anchored startAt must survive that round-trip.
    await apiCall("POST", `/plans/${id}/disable`);
    const anchor = stored.schedule.startAt;
    const edited = await apiCall("PUT", `/plans/${id}`, { name: "recurring renamed", schedule: "* * * * * *", prompt: "hello again" });
    assert.equal(edited.status, 200);
    const afterEdit = JSON.parse((await import("node:fs")).readFileSync(join(tmp, "ext", "state", "plans.json"), "utf8")).find((p) => p.id === id);
    assert.equal(afterEdit.schedule.startAt, anchor, "unchanged schedule keeps its anchor");
    assert.equal(afterEdit.images.length, 1, "edit preserves stored attachments");
    // Changing the expression itself replaces the schedule (no stale anchor).
    const changed = await apiCall("PUT", `/plans/${id}`, { schedule: "*/30 * * * * *" });
    assert.equal(changed.status, 200);
    const afterChange = JSON.parse((await import("node:fs")).readFileSync(join(tmp, "ext", "state", "plans.json"), "utf8")).find((p) => p.id === id);
    assert.equal(afterChange.schedule, "*/30 * * * * *");
  } finally {
    ext.server.shutdown?.();
    globalThis.fetch = realFetch;
    if (oldEnabled === undefined) delete process.env.AITI_AI_SCHEDULE_ENABLED;
    else process.env.AITI_AI_SCHEDULE_ENABLED = oldEnabled;
    rmSync(tmp, { recursive: true, force: true });
  }
});
