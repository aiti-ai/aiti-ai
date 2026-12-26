/**
 * plan 采认记账集成测试（fusion 实施档 §2.3：planRecordBegin/End/Note 三原语）。
 * 覆盖：accepted（before/after 双 commit + 成对 tag 锚点 + 台账单一 op 带 stores[]）、
 * rolledback（无净 diff → 只落台账行）、note 丢弃行、无 store 降级、recordId 缺失降级、
 * 台账 op 编号不受 plan 行影响（readRows/recoverLastOp 只认 op 行）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { TraceEngine } from "../src/engine.ts";
import { ledgerFileFor } from "../src/paths.ts";
import { storeGitDir } from "../src/store.ts";
import { readRows, recoverLastOp } from "../src/ledger.ts";

const GIT_ENV = { ...process.env };
function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
}

interface Fixture {
  repo: string;
  dataDir: string;
  write(rel: string, content: string): void;
  cleanup(): void;
}

function mkFixture(t: import("node:test").TestContext): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiti-gt-plan-${t.name.replace(/[^a-z0-9]/gi, "-").slice(0, 30)}-`));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main", repo], root);
  git(["-C", repo, "config", "user.email", "t@t.local"], repo);
  git(["-C", repo, "config", "user.name", "t"], repo);
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(["-C", repo, "add", "-A"], repo);
  git(["-C", repo, "commit", "-q", "-m", "init"], repo);
  const fx: Fixture = {
    repo,
    dataDir: path.join(root, "data"),
    write: (rel, content) => {
      const abs = path.join(repo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    },
    cleanup: () => fs.rmSync(root, { force: true, recursive: true }),
  };
  t.after(() => fx.cleanup());
  return fx;
}

function newEngine(fx: Fixture, sessionId: string, extra: Record<string, unknown> = {}): TraceEngine {
  return new TraceEngine({ cwd: fx.repo, sessionId, dataDir: fx.dataDir, ...extra });
}

/** 读台账里的 plan 行（kind 行，无 op 编号） */
function planRows(fx: Fixture, sid: string): any[] {
  const file = ledgerFileFor(fx.dataDir, sid);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((r) => r && typeof r.kind === "string" && r.kind.startsWith("plan-"));
}

function storeTags(fx: Fixture): string[] {
  return git(["tag", "-l"], path.join(fx.repo, ".aiti-trace")).split("\n").filter(Boolean);
}

test("planRecord accepted：before/after 双 commit + 成对 tag + 台账单一 op 带 stores[]", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "planrec1");
  await e.init();
  assert.equal(e.tracked, true, "store tracked");

  const rec = await e.planRecordBegin("采认前现场");
  assert.ok(rec && rec.startsWith("plan-"), `recordId: ${rec}`);

  fx.write("acc.txt", "accepted\n");
  await e.planRecordEnd(rec, { outcome: "accepted", summary: "采认交付物", sandbox: "sb-1", files: ["acc.txt"], deletions: [], conflicts: [], mission: "m-1" });

  const rows = planRows(fx, "planrec1");
  assert.equal(rows.length, 1, `恰好一条 plan 行: ${JSON.stringify(rows)}`);
  const row = rows[0];
  assert.equal(row.kind, "plan-accept");
  assert.equal(row.tool, "plan-accept");
  assert.equal(row.sandbox, "sb-1");
  assert.equal(row.mission, "m-1");
  assert.deepEqual(row.files, ["acc.txt"]);
  assert.ok(Array.isArray(row.stores) && row.stores.length === 1, `stores: ${JSON.stringify(row.stores)}`);
  const st = row.stores[0];
  assert.ok(st.before, "before 引用非空（begin 已打现场）");
  assert.ok(st.after, "after 引用非空");
  assert.deepEqual([st.files.A, st.files.M, st.files.D], [1, 0, 0], `files 计数: ${JSON.stringify(st.files)}`);
  assert.ok(st.paths.includes("acc.txt"), `paths: ${JSON.stringify(st.paths)}`);

  // paired lazy tags (tag base = recordId)
  const tags = storeTags(fx);
  assert.ok(tags.includes(`aiti/planrec1/before-${rec}`), `tags: ${JSON.stringify(tags)}`);
  assert.ok(tags.includes(`aiti/planrec1/after-${rec}`), `tags: ${JSON.stringify(tags)}`);

  // ledger op numbering unaffected by plan rows (readRows/recoverLastOp only match op rows)
  assert.equal(recoverLastOp(ledgerFileFor(fx.dataDir, "planrec1")), 0);
  assert.equal(readRows(ledgerFileFor(fx.dataDir, "planrec1")).length, 0);
});

test("planRecord rolledback：无净 diff → 只落 plan-rollback 台账行（无 stores）", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "planrec2");
  await e.init();
  const rec = await e.planRecordBegin("采认前");
  assert.ok(rec);
  fx.write("g.txt", "will be reverted\n");
  await e.planRecordEnd(rec, { outcome: "rolledback", summary: "门禁失败", sandbox: "sb-2", files: ["g.txt"], deletions: [], conflicts: [] });
  const rows = planRows(fx, "planrec2");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "plan-rollback");
  assert.equal(rows[0].stores, undefined, `无 stores: ${JSON.stringify(rows[0])}`);
});

test("planRecordNote 丢弃 → plan-discard 台账行", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "planrec3");
  await e.init();
  await e.planRecordNote({ summary: "丢弃沙箱", sandbox: "sb-3", projectDir: fx.repo });
  const rows = planRows(fx, "planrec3");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "plan-discard");
  assert.equal(rows[0].sandbox, "sb-3");
});

test("无 store（workspace 禁用）→ begin 返回 null，end 只落台账行", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "planrec4");
  // no git dir + autoInit off -> noStore
  const bare = path.join(path.dirname(fx.repo), "bare");
  fs.mkdirSync(bare, { recursive: true });
  const e2 = new TraceEngine({ cwd: bare, sessionId: "planrec4", dataDir: fx.dataDir, autoInit: false, looseDenylist: false });
  await e2.init();
  assert.equal(e2.noStore, true);
  assert.equal(await e2.planRecordBegin("x"), null);
  await e2.planRecordEnd(null, { outcome: "accepted", summary: "降级采认", sandbox: "sb-4", files: [], deletions: [], conflicts: [] });
  const rows = planRows(fx, "planrec4");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "plan-accept");
  assert.equal(rows[0].stores, undefined);
  void e;
});

test("recordId 缺失（begin 阶段已降级）→ accepted 行无 stores，不补 commit", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "planrec5");
  await e.init();
  fx.write("d.txt", "degraded\n");
  await e.planRecordEnd(null, { outcome: "accepted", summary: "s", sandbox: "sb-5", files: ["d.txt"], deletions: [], conflicts: [] });
  const rows = planRows(fx, "planrec5");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "plan-accept");
  assert.equal(rows[0].stores, undefined);
  // store untouched by end (no aiti branch tags)
  assert.equal(storeTags(fx).filter((x) => x.includes("plan-")).length, 0);
});

test("planRecordBase：干净起点返回分支 tip，重复调用零写", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "planbase1");
  await e.init();
  const b1 = await e.planRecordBase("sandbox base");
  assert.ok(b1 && /^[0-9a-f]{40,64}$/.test(b1), `base commit: ${b1}`);
  const b2 = await e.planRecordBase("sandbox base");
  assert.equal(b2, b1, "clean workspace: same tip, zero writes");
  // base is an ancestor of the later plan op
  const rec = await e.planRecordBegin("采认前");
  fx.write("x.txt", "x\n");
  await e.planRecordEnd(rec, { outcome: "accepted", summary: "s", sandbox: "sb", files: ["x.txt"], deletions: [], conflicts: [] });
  const after = planRows(fx, "planbase1")[0].stores[0].after;
  // merge-base --is-ancestor throws on failure -> test fails
  git(["merge-base", "--is-ancestor", b1!, after], path.join(fx.repo, ".aiti-trace"));
});

test("planRecordBase：脏起点提交工作区（含 untracked），base 链前进", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "planbase2");
  await e.init();
  const b1 = await e.planRecordBase("sandbox base");
  fx.write("dirty.txt", "dirty\n");
  fx.write("sub/untracked.txt", "u\n");
  const b2 = await e.planRecordBase("sandbox base");
  assert.ok(b2 && b2 !== b1, `base advanced: ${b1} -> ${b2}`);
  const store = path.join(fx.repo, ".aiti-trace");
  assert.equal(git(["show", `${b2}:dirty.txt`], store), "dirty\n");
  assert.equal(git(["show", `${b2}:sub/untracked.txt`], store), "u\n");
  git(["merge-base", "--is-ancestor", b1!, b2!], store);
});

test("planRecordBase：无 store → null", async (t) => {
  const fx = mkFixture(t);
  const bare = path.join(path.dirname(fx.repo), "bare");
  fs.mkdirSync(bare, { recursive: true });
  const e = new TraceEngine({ cwd: bare, sessionId: "planbase3", dataDir: fx.dataDir, autoInit: false, looseDenylist: false });
  await e.init();
  assert.equal(await e.planRecordBase("x"), null);
});

// ---------------- planMerge (three-way) ----------------

test("planMerge：干净合并（非重叠改动自动合并）", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "pm1");
  await e.init();
  // m.txt exists in base (tracked): both sides edit different lines -> auto-merge;
  // if absent from base it would be add/add (both create the same name), out of scope here.
  fx.write("m.txt", "l1\nl2\nl3\n");
  const base = await e.planRecordBase("sandbox base");
  assert.ok(base);
  // ours: user edits line 1
  fx.write("m.txt", "USER-l1\nl2\nl3\n");
  fx.write("useronly.txt", "user\n");
  // theirs: sandbox edits line 3 + adds a file
  const view = path.join(path.dirname(fx.repo), "view");
  fs.mkdirSync(path.join(view, "sub"), { recursive: true });
  fs.writeFileSync(path.join(view, "m.txt"), "l1\nl2\nSANDBOX-l3\n");
  fs.writeFileSync(path.join(view, "sandbox-only.txt"), "sandbox\n");
  const r = await e.planMerge({ baseCommit: base!, viewRoot: view, files: ["m.txt", "sandbox-only.txt"], deletions: [] });
  assert.equal(r.status, "merged", JSON.stringify(r, null, 2).slice(0, 500));
  const m = r.clean.find((x) => x.rel === "m.txt");
  assert.ok(m && m.kind === "write" && m.content === "USER-l1\nl2\nSANDBOX-l3\n", `m.txt: ${JSON.stringify(m)}`);
  assert.ok(r.clean.find((x) => x.rel === "sandbox-only.txt"), "sandbox-only added");
  assert.equal(r.conflicts.length, 0);
});

test("planMerge：content 冲突返回 zdiff3 标记内容与 base/ours/theirs", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "pm2");
  await e.init();
  const base = await e.planRecordBase("b");
  fx.write("f.txt", "base\n");
  const b2 = await e.planRecordBase("b2"); // pin base content (base commit tree has f.txt=base)
  fx.write("f.txt", "USER\n");
  const view = path.join(path.dirname(fx.repo), "view2");
  fs.mkdirSync(view, { recursive: true });
  fs.writeFileSync(path.join(view, "f.txt"), "SANDBOX\n");
  const r = await e.planMerge({ baseCommit: b2!, viewRoot: view, files: ["f.txt"], deletions: [] });
  assert.equal(r.status, "conflict");
  assert.equal(r.conflicts.length, 1);
  const c = r.conflicts[0]!;
  assert.equal(c.rel, "f.txt");
  assert.equal(c.kind, "content");
  assert.equal(c.base, "base\n");
  assert.equal(c.ours, "USER\n");
  assert.equal(c.theirs, "SANDBOX\n");
  // ours unchanged -> not in clean (merged tree holds f.txt as conflict markers); verify markers exist
  const marker = await execFileSync("git", ["cat-file", "blob", `${r.mergedTree}:f.txt`], { cwd: path.join(fx.repo, ".aiti-trace"), encoding: "utf8" });
  assert.ok(marker.includes("<<<<<<<") && marker.includes(">>>>>>>"), marker);
});

test("planMerge：modify/delete 冲突（沙箱删、用户改）", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "pm3");
  await e.init();
  const base = await e.planRecordBase("b");
  fx.write("keep.txt", "original\n");
  fx.write("other.txt", "x\n");
  // base pins both files; afterwards ours modifies keep, sandbox view deletes keep (absent)
  const base2 = await e.planRecordBase("b2");
  fx.write("keep.txt", "USER-modified\n");
  const view = path.join(path.dirname(fx.repo), "view3");
  fs.mkdirSync(view, { recursive: true });
  fs.writeFileSync(path.join(view, "other.txt"), "SANDBOX-other\n"); // keep.txt absent from view = sandbox deleted it
  const r = await e.planMerge({ baseCommit: base2!, viewRoot: view, files: ["other.txt"], deletions: ["keep.txt"] });
  assert.equal(r.status, "conflict");
  const md = r.conflicts.find((c) => c.rel === "keep.txt");
  assert.ok(md && md.kind === "modify-delete", `keep.txt: ${JSON.stringify(md)}`);
  assert.equal(md!.ours, "USER-modified\n");
  assert.equal(md!.theirs, null);
  assert.equal(md!.base, "original\n");
  const clean = r.clean.find((x) => x.rel === "other.txt");
  assert.ok(clean && clean.kind === "write" && clean.content === "SANDBOX-other\n");
});

test("planMerge：无 store / 坏 base → unavailable", async (t) => {
  const fx = mkFixture(t);
  const e = newEngine(fx, "pm4");
  await e.init();
  const bad = await e.planMerge({ baseCommit: "deadbeef".repeat(8).slice(0, 40), viewRoot: fx.repo, files: [], deletions: [] });
  assert.equal(bad.status, "unavailable");
  const bare = path.join(path.dirname(fx.repo), "bare");
  fs.mkdirSync(bare, { recursive: true });
  const e2 = new TraceEngine({ cwd: bare, sessionId: "pm4b", dataDir: fx.dataDir, autoInit: false, looseDenylist: false });
  await e2.init();
  const r2 = await e2.planMerge({ baseCommit: "0".repeat(40), viewRoot: bare, files: [], deletions: [] });
  assert.equal(r2.status, "unavailable");
});
