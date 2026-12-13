/**
 * ai-escalate.test.mjs — the "@ AI" failure handoff (pure helpers, node --test).
 *
 * Pins the behaviour the user asked for: a failure report carries the full context (repo, branch,
 * direction counts, the exact commands attempted, the error), it is appended to the composer draft
 * instead of replacing it, and nothing is ever sent programmatically.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { appendToComposer, escalateLang, buildSyncFailureText, buildPlanFailureText, handoffToComposer } = await import("./ai-escalate.ts");

/** Minimal pi-web.composer stub: records calls, exposes a draft via textareaRef. */
function composerStub(draft) {
  const calls = [];
  const svc = {
    get(name) {
      if (name === "setInputValue") return (v) => calls.push(["set", v]);
      if (name === "focusComposer") return () => calls.push(["focus"]);
      if (name === "textareaRef") return { current: { value: draft } };
      return undefined;
    },
  };
  return { svc, calls };
}

test("appendToComposer keeps the draft and starts the report on a new line", () => {
  assert.equal(appendToComposer("", "A"), "A");
  assert.equal(appendToComposer("  \n\t", "A"), "A");
  assert.equal(appendToComposer(undefined, "A"), "A");
  assert.equal(appendToComposer("half typed", "A"), "half typed\nA");
  assert.equal(appendToComposer("half typed\n\n", "A"), "half typed\nA");
});

test("escalateLang: zh-* → zh, everything else → en", () => {
  assert.equal(escalateLang("zh-CN"), "zh");
  assert.equal(escalateLang("zh-TW"), "zh");
  assert.equal(escalateLang("en"), "en");
  assert.equal(escalateLang(undefined), "en");
});

test("sync report carries repo / branch / counts / attempted commands / error (zh + en)", () => {
  const r = {
    repo: "/repo/a", branch: "main", upstream: "origin/main",
    ahead: 9, behind: 2, action: "git pull --rebase --autostash && git push",
    error: "pull 失败（rebase）：conflict in f.txt",
  };
  const zh = buildSyncFailureText(r, "zh");
  for (const needle of ["/repo/a", "main → origin/main", "待拉取：2", "待推送：9", "git pull --rebase --autostash && git push", "conflict in f.txt"]) {
    assert.ok(zh.includes(needle), `zh report missing ${needle}`);
  }
  const en = buildSyncFailureText(r, "en");
  for (const needle of ["/repo/a", "To pull: 2", "to push: 9", "conflict in f.txt"]) {
    assert.ok(en.includes(needle), `en report missing ${needle}`);
  }
});

test("plan report names the stuck group (1-based) and the base HEAD", () => {
  const zh = buildPlanFailureText({ repo: "/repo/b", baseHead: "abc123", completed: 2, failedGroup: 2, error: "hook failed" }, "zh");
  assert.ok(zh.includes("起点 HEAD：abc123"));
  assert.ok(zh.includes("已提交：2 组；卡在第 3 组"));
  assert.ok(zh.includes("hook failed"));
  const en = buildPlanFailureText({ repo: "/repo/b", baseHead: "", completed: 0, failedGroup: null, error: "boom" }, "en");
  assert.ok(en.includes("Base HEAD: ?"));
  assert.ok(en.includes("stuck at group ?"));
});

test("handoff appends to the draft, focuses the composer, and never sends", () => {
  const { svc, calls } = composerStub("existing draft");
  assert.equal(handoffToComposer("report", () => svc), true);
  assert.deepEqual(calls, [["set", "existing draft\nreport"], ["focus"]]);
  assert.equal(calls.some(([k]) => k === "send"), false);
});

test("handoff degrades to false when the host has no composer service", () => {
  assert.equal(handoffToComposer("report", () => undefined), false);
  assert.equal(handoffToComposer("report", () => ({ get: () => undefined })), false);
  assert.equal(handoffToComposer("", () => composerStub("").svc), false);
});