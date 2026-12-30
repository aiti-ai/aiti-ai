#!/usr/bin/env node
/**
 * test-self-manage.mjs - task self-management tests (zero-dep:
 *   node --test --test-force-exit tools/test-self-manage.mjs)
 *
 * Covers:
 *   - buildRunContext: identity/memory/stats/workspace/self block; invokeAI has no
 *     workspace/self; memory truncation; selfEvolve=false / env gate remove the self block
 *   - listWorkspace + describeSchedule + runStats
 *   - Engine self tokens: bind to one plan, capped uses, newest token revokes the old one
 *   - handleSelfGet/Post: token errors, note required, prompt/memory whitelist and caps,
 *     plan update + audit history + badge fields, use exhaustion
 *   - Store: recentRuns(targetId) filter, plan history filter
 *   - task-self.mjs helper CLI against a stub HTTP server
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const { Engine, SELF_TOKEN_MAX_USES } = await import("../sched/engine.ts");
const { buildRunContext, listWorkspace, describeSchedule, runStats, MEMORY_MAX, PROMPT_MAX } = await import("../sched/context.ts");
const { handleSelfGet, handleSelfPost, logPlanEdit, planSnapshot } = await import("../sched/self-manage.ts");

const tmp = (tag) => mkdtempSync(join(tmpdir(), "sched-self-" + tag + "-"));

function mkPlan(over = {}) {
  return {
    id: "p_" + Math.random().toString(36).slice(2, 8),
    name: "self-plan", schedule: "0 9 * * *", prompt: "do the thing",
    mode: "session", enabled: true, autoApprove: true, notify: false,
    createdAt: new Date().toISOString(), createdBy: "user",
    ...over,
  };
}

function mkEngine(dir) {
  return new Engine(dir, { emit() {} }, null);
}

function ctxOpts(over = {}) {
  return {
    plan: mkPlan({ memory: "npm api works", runCount: 4, lastStatus: "ok", lastRunAt: Date.now() - 3600e3 }),
    specs: [{ type: "cron", expr: "0 9 * * *" }],
    runCount: 4,
    todayCount: 1,
    dailyCap: 5,
    globalCount: 3,
    globalCap: 20,
    recentRuns: [
      { id: "r1", targetId: "plan:x", kind: "ai", name: "n", at: new Date().toISOString(), status: "ok", ms: 1200 },
      { id: "r2", targetId: "plan:x", kind: "ai", name: "n", at: new Date().toISOString(), status: "error", ms: 800, error: "boom" },
    ],
    workspace: { dir: "/tmp/ws", scripts: [{ name: "stats.mjs", size: 1200, head: "// stats" }], notes: [] },
    self: { extDir: "/ext/dir", stateFile: "/tmp/ws/self.json" },
    ...over,
  };
}

// ───────────────────────── context ─────────────────────────

test("buildRunContext：带任务编号/记忆/统计/工作区/自管理入口", () => {
  const text = buildRunContext(ctxOpts());
  assert.match(text, /id=p_[a-z0-9]+/);
  assert.match(text, /\[任务记忆\]/);
  assert.match(text, /npm api works/);
  assert.match(text, /统计（最近 2 次）/);
  assert.match(text, /scripts\/stats\.mjs/);
  assert.match(text, /task-self\.mjs/);
  assert.match(text, /task-self-manage\/SKILL\.md/);
  assert.ok(text.startsWith("do the thing\n"));
  assert.ok(text.indexOf("[aiti-schedule 任务上下文]") > text.indexOf("do the thing"));
});

test("buildRunContext：invokeAI 无工作区/自管理段；selfEvolve=false 只去掉自管理段", () => {
  const inv = buildRunContext(ctxOpts({ plan: mkPlan({ mode: "invokeAI" }), workspace: null, self: null }));
  assert.doesNotMatch(inv, /\[自管理\]/);
  assert.doesNotMatch(inv, /\[任务工作区\]/);
  assert.match(inv, /\[任务记忆\]/);

  const off = buildRunContext(ctxOpts({ self: null }));
  assert.doesNotMatch(off, /\[自管理\]/);
  assert.match(off, /\[任务工作区\]/);
});

test("buildRunContext：记忆超上限被截断并标注", () => {
  const long = "x".repeat(MEMORY_MAX + 50);
  const text = buildRunContext(ctxOpts({ plan: mkPlan({ memory: long }) }));
  assert.match(text, /已截断/);
  assert.ok(text.length < long.length + 2000);
});

test("describeSchedule / runStats / listWorkspace", () => {
  assert.equal(describeSchedule([]), "事件触发");
  assert.equal(describeSchedule([{ type: "cron", expr: "0 9 * * *" }, { type: "interval", everySec: 60 }]), "0 9 * * * · 每 60s");
  const s = runStats([
    { status: "ok", ms: 100 }, { status: "ok", ms: 300 }, { status: "error", ms: 200 }, { status: "skipped" },
  ]);
  assert.deepEqual({ total: s.total, ok: s.ok, error: s.error, skipped: s.skipped, avgMs: s.avgMs }, { total: 4, ok: 2, error: 1, skipped: 1, avgMs: 200 });

  const dir = tmp("ws");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", "a.mjs"), "#!/usr/bin/env node\n// hello\n");
  mkdirSync(join(dir, "notes"), { recursive: true });
  writeFileSync(join(dir, "notes", "n.md"), "note");
  const w = listWorkspace(dir);
  assert.equal(w.scripts[0].name, "a.mjs");
  assert.match(w.scripts[0].head, /hello/);
  assert.equal(w.notes[0].name, "n.md");
  rmSync(dir, { recursive: true, force: true });
});

// ───────────────────────── tokens ─────────────────────────

test("自管理令牌：绑定单任务、次数上限、新令牌作废旧令牌", () => {
  const dir = tmp("tok");
  const engine = mkEngine(dir);
  const t1 = engine.issueSelfToken("p_a", "r1");
  const r1 = engine.resolveSelfToken(t1);
  assert.equal(r1.ok, true);
  assert.equal(r1.planId, "p_a");
  assert.equal(r1.remaining, SELF_TOKEN_MAX_USES);

  assert.equal(engine.consumeSelfToken(t1).remaining, SELF_TOKEN_MAX_USES - 1);
  assert.equal(engine.resolveSelfToken(t1).remaining, SELF_TOKEN_MAX_USES - 1);
  for (let left = SELF_TOKEN_MAX_USES - 2; left >= 0; left -= 1) {
    assert.equal(engine.consumeSelfToken(t1).remaining, left);
  }
  const exhausted = engine.consumeSelfToken(t1);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.status, 429);

  const t2 = engine.issueSelfToken("p_a", "r2");
  assert.equal(engine.resolveSelfToken(t1).ok, false); // revoked by the newer token
  assert.equal(engine.resolveSelfToken(t2).ok, true);
  assert.equal(engine.resolveSelfToken("nope").ok, false);
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

// ───────────────────────── /self API ─────────────────────────

function setupWithPlan(over = {}) {
  const dir = tmp("api");
  const engine = mkEngine(dir);
  const plan = mkPlan({ memory: "old fact", ...over });
  engine.store.plans.push(plan);
  engine.upsertPlanEntry(plan, false);
  const token = engine.issueSelfToken(plan.id, "r_test");
  return { dir, engine, plan, token };
}

test("GET /self：任务摘要 + 最近运行 + 编辑历史 + 工作区；坏令牌 403", () => {
  const { dir, engine, plan, token } = setupWithPlan();
  mkdirSync(join(engine.workspaceDir(plan.id), "scripts"), { recursive: true });
  writeFileSync(join(engine.workspaceDir(plan.id), "scripts", "s.mjs"), "// s\n");
  engine.store.appendRun({ id: "r1", targetId: "plan:" + plan.id, kind: "ai", name: plan.name, at: new Date().toISOString(), status: "ok", ms: 10 });

  const good = handleSelfGet(engine, token);
  assert.equal(good.status, 200);
  assert.equal(good.body.task.id, plan.id);
  assert.equal(good.body.task.memory, "old fact");
  assert.equal(good.body.runs.length, 1);
  assert.equal(good.body.workspace.scripts[0].name, "s.mjs");
  assert.equal(good.body.remaining, SELF_TOKEN_MAX_USES);

  const bad = handleSelfGet(engine, "bogus");
  assert.equal(bad.status, 403);
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("POST /self：白名单/上限/note 校验，失败不消耗次数；成功后审计 + 回显", () => {
  const { dir, engine, plan, token } = setupWithPlan();

  assert.equal(handleSelfPost(engine, { token, patch: { memory: "x" } }).status, 400); // note
  assert.equal(handleSelfPost(engine, { token, patch: { enabled: false }, note: "x" }).status, 400); // field
  assert.equal(handleSelfPost(engine, { token, patch: { prompt: "   " }, note: "x" }).status, 400);
  assert.equal(handleSelfPost(engine, { token, patch: { prompt: "y".repeat(PROMPT_MAX + 1) }, note: "x" }).status, 400);
  assert.equal(handleSelfPost(engine, { token, patch: { memory: "z".repeat(MEMORY_MAX + 1) }, note: "x" }).status, 400);
  assert.equal(engine.resolveSelfToken(token).remaining, SELF_TOKEN_MAX_USES); // validation failures consumed nothing
  assert.equal(plan.enabled, true);

  const ok = handleSelfPost(engine, { token, patch: { memory: "better fact", prompt: "new prompt" }, note: "learned" });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.changed.sort(), ["memory", "prompt"]);
  assert.equal(ok.body.remaining, SELF_TOKEN_MAX_USES - 1);
  assert.equal(plan.memory, "better fact");
  assert.equal(plan.prompt, "new prompt");
  assert.equal(plan.lastSelfEditNote, "learned");
  assert.ok(plan.memoryUpdatedAt);
  const hist = engine.store.recentPlanHistory(5, plan.id);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].source, "self");
  assert.deepEqual(hist[0].before, { prompt: "do the thing", memory: "old fact" });
  assert.deepEqual(hist[0].after, { prompt: "new prompt", memory: "better fact" });

  // clearing memory is an explicit change
  const cleared = handleSelfPost(engine, { token, patch: { memory: "" }, note: "cleanup" });
  assert.equal(cleared.status, 200);
  assert.equal(plan.memory, undefined);

  // use the remaining writes, then exhausted
  for (let left = SELF_TOKEN_MAX_USES - 2; left > 0; left -= 1) {
    assert.equal(handleSelfPost(engine, { token, patch: { memory: "again" }, note: "again" }).status, 200);
  }
  const exhausted = handleSelfPost(engine, { token, patch: { memory: "nope" }, note: "after cap" });
  assert.equal(exhausted.status, 429);
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("logPlanEdit：只记变化字段；无变化不写", () => {
  const { dir, engine, plan } = setupWithPlan();
  const before = planSnapshot(plan);
  plan.prompt = "changed";
  assert.deepEqual(logPlanEdit(engine, plan.id, before, planSnapshot(plan), "user"), ["prompt"]);
  assert.deepEqual(logPlanEdit(engine, plan.id, planSnapshot(plan), planSnapshot(plan), "user"), []);
  assert.equal(engine.store.recentPlanHistory(10, plan.id).length, 1);
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

// ───────────────────────── store filters ─────────────────────────

test("Store：recentRuns 按 targetId 过滤且新→旧；plan history 按计划过滤", () => {
  const dir = tmp("store");
  const engine = mkEngine(dir);
  const run = (targetId, status) => engine.store.appendRun({ id: "r" + Math.random(), targetId, kind: "ai", name: "n", at: new Date().toISOString(), status });
  run("plan:p1", "ok");
  run("plan:p2", "error");
  run("plan:p1", "skipped");
  const only = engine.store.recentRuns(10, "plan:p1");
  assert.equal(only.length, 2);
  assert.equal(only[0].status, "skipped"); // newest first
  assert.equal(engine.store.recentRuns(10, "p1").length, 2); // bare id accepted
  assert.equal(engine.store.recentRuns(10).length, 3);

  engine.store.appendPlanHistory({ at: new Date().toISOString(), planId: "p1", source: "user", before: { prompt: "a" }, after: { prompt: "b" } });
  engine.store.appendPlanHistory({ at: new Date().toISOString(), planId: "p2", source: "self", note: "n", before: { memory: "a" }, after: { memory: "b" } });
  assert.equal(engine.store.recentPlanHistory(10, "p1").length, 1);
  assert.equal(engine.store.recentPlanHistory(10)[0].planId, "p2");
  engine.stop();
  rmSync(dir, { recursive: true, force: true });
});

// ───────────────────────── helper CLI ─────────────────────────

test("task-self.mjs：--state 读连接信息，memory --append 走 /self", async () => {
  let memory = "first";
  const posts = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://local");
    if (!url.pathname.endsWith("/self")) { res.writeHead(404).end(); return; }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, task: { memory }, remaining: 3 }));
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      posts.push(body);
      memory = body.patch.memory;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, changed: Object.keys(body.patch), remaining: 2 }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const dir = tmp("cli");
  const stateFile = join(dir, "self.json");
  writeFileSync(stateFile, JSON.stringify({ base: "http://127.0.0.1:" + port, token: "tok", planId: "p_x" }));
  const helper = new URL("../tools/task-self.mjs", import.meta.url).pathname;
  try {
    const out = (await run(process.execPath, [helper, "--state", stateFile, "memory", "--append", "second", "--note", "merge"], { encoding: "utf8" })).stdout;
    assert.match(out, /已更新/);
    assert.equal(memory, "first\nsecond");
    assert.equal(posts[0].token, "tok");
    assert.equal(posts[0].note, "merge");

    const shown = (await run(process.execPath, [helper, "--state", stateFile, "memory"], { encoding: "utf8" })).stdout;
    assert.match(shown, /first\nsecond/);

    // write without --note is rejected locally (non-zero exit), no request sent
    await assert.rejects(run(process.execPath, [helper, "--state", stateFile, "memory", "--set", "x"], { encoding: "utf8" }));
    assert.equal(posts.length, 1);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── end-to-end: run → self.json → /self API ─────────────────────────

test("端到端：执行写 self.json，/self 读改任务（API 路由）", async () => {
  const { default: ext } = await import("../index.ts");
  const dir = tmp("e2e");
  const origFetch = globalThis.fetch;
  const oldData = process.env.AITI_AI_SCHEDULE_DATA_DIR;
  const oldSelf = process.env.AITI_AI_SCHEDULE_SELF_MANAGE;
  delete process.env.AITI_AI_SCHEDULE_DATA_DIR;
  delete process.env.AITI_AI_SCHEDULE_SELF_MANAGE;
  const posts = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/api/agent/new")) {
      posts.push(JSON.parse(String(init?.body || "{}")));
      return new Response(JSON.stringify({ success: true, sessionId: "s_e2e", model: { modelId: "m" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return origFetch(url, init);
  };
  try {
    await ext.server.startup({ id: "aiti-ai-schedule", configDir: dir, invokeAI: async () => ({ text: "ok" }) });
    const call = async (method, path, body) => {
      const [pathname, query = ""] = path.split("?");
      const res = await ext.server.api(new Request("http://local" + path, {
        method, body: body !== undefined ? JSON.stringify(body) : undefined,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      }), { path: pathname.split("/").filter(Boolean), method, searchParams: new URLSearchParams(query) });
      return { status: res.status, body: await res.json() };
    };
    const created = await call("POST", "/plans", {
      name: "e2e-self", schedule: "0 9 * * *", prompt: "original prompt",
      mode: "session", enabled: true, autoApprove: true, fireAndForget: true,
    });
    assert.equal(created.body.ok, true);
    const id = created.body.plan.id;
    assert.equal((await call("POST", "/plans/" + id + "/run")).body.ok, true);

    // the prompt carries the absolute state file; no need to re-derive the state dir layout here
    const stateFile = posts[0].message.match(/--state "([^"]+)"/)[1];
    for (let i = 0; i < 50 && !(existsSync(stateFile) && readFileSync(stateFile, "utf8").includes("token")); i++) await new Promise((r) => setTimeout(r, 20));
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(state.planId, id);
    assert.ok(state.token);
    assert.match(posts[0].message, /\[aiti-schedule 任务上下文\]/);
    assert.match(posts[0].message, new RegExp("id=" + id));
    assert.match(posts[0].message, /task-self\.mjs/);
    assert.ok(posts[0].message.startsWith("original prompt"));

    const got = await call("GET", "/self?token=" + encodeURIComponent(state.token));
    assert.equal(got.status, 200);
    assert.equal(got.body.task.id, id);
    assert.equal(got.body.task.prompt, "original prompt");

    const put = await call("POST", "/self", { token: state.token, patch: { memory: "e2e fact" }, note: "e2e" });
    assert.equal(put.status, 200);
    assert.deepEqual(put.body.changed, ["memory"]);

    const list = await call("GET", "/plans");
    const plan = list.body.plans.find((x) => x.id === id);
    assert.equal(plan.memory, "e2e fact");
    assert.equal(plan.lastSelfEditNote, "e2e");
    const hist = await call("GET", "/plans/" + id + "/history");
    assert.equal(hist.body.entries[0].source, "self");
    assert.equal(hist.body.entries[0].after.memory, "e2e fact");

    // An expired one-shot stays editable while its schedule is untouched (it is still
    // manually runnable), but moving it to another past time is still rejected.
    const onceAt = Date.now() + 2000;
    const once = await call("POST", "/plans", {
      name: "expired-once", schedule: { type: "once", at: onceAt }, prompt: "expired prompt",
      mode: "invokeAI", enabled: false,
    });
    assert.equal(once.body.ok, true);
    const onceId = once.body.plan.id;
    await new Promise((r) => setTimeout(r, 2500));
    const renamed = await call("PUT", "/plans/" + onceId, { name: "expired-once renamed" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.plan.name, "expired-once renamed");
    // The edit form round-trips a once time at second precision (milliseconds are lost):
    // that must still count as unchanged instead of tripping the expiry check.
    const roundTrip = await call("PUT", "/plans/" + onceId, { schedule: { type: "once", at: Math.floor(onceAt / 1000) * 1000 } });
    assert.equal(roundTrip.status, 200);
    const repast = await call("PUT", "/plans/" + onceId, { schedule: { type: "once", at: onceAt - 3600_000 } });
    assert.equal(repast.status, 400);
    assert.match(repast.body.error, /已过期/);
  } finally {
    globalThis.fetch = origFetch;
    if (oldData === undefined) delete process.env.AITI_AI_SCHEDULE_DATA_DIR; else process.env.AITI_AI_SCHEDULE_DATA_DIR = oldData;
    if (oldSelf === undefined) delete process.env.AITI_AI_SCHEDULE_SELF_MANAGE; else process.env.AITI_AI_SCHEDULE_SELF_MANAGE = oldSelf;
    ext.server.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
