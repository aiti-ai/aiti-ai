/**
 * planMerge (web-side read-only three-way merge) tests: base/ours/theirs construction, non-overlap auto-merge,
 * content conflicts (with base/ours/theirs contents), modify/delete, unavailable degradation.
 * Throwaway repos only; never touches any real workspace.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { initStore, storeOf, storeOk, planMerge, safetyCommit, sessionBranch } from "./trace-core.ts";

const g = (args, cwd, env) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...(env ?? {}) }, stdio: ["ignore", "pipe", "pipe"] });

function mkFixture(t) {
  const root = mkdtempSync(join(tmpdir(), `aiti-gt-pmweb-${t.name.replace(/[^a-z0-9]/gi, "-").slice(0, 30)}-`));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  g(["init", "-q", "-b", "main"], repo);
  g(["config", "user.email", "t@t.local"], repo);
  g(["config", "user.name", "t"], repo);
  const fx = {
    root, repo,
    write: (rel, content) => {
      const abs = join(repo, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    },
    cleanup: () => rmSync(root, { force: true, recursive: true }),
  };
  t.after(() => fx.cleanup());
  return fx;
}

test("planMerge web: non-overlap edits auto-merge", async (t) => {
  const fx = mkFixture(t);
  fx.write("m.txt", "l1\nl2\nl3\n");
  g(["add", "-A"], fx.repo);
  g(["commit", "-q", "-m", "init"], fx.repo);
  await initStore(fx.repo);
  assert.ok(storeOk(fx.repo));
  const store = storeOf(fx.repo, "pmweb1");
  const base = await safetyCommit(store, "sandbox base");
  assert.ok(base);
  // ours: user edits line 1 + adds a file
  fx.write("m.txt", "USER-l1\nl2\nl3\n");
  fx.write("user.txt", "user\n");
  // theirs view: sandbox edits line 3 + adds a file
  const view = join(fx.root, "view");
  mkdirSync(view, { recursive: true });
  writeFileSync(join(view, "m.txt"), "l1\nl2\nSANDBOX-l3\n");
  writeFileSync(join(view, "sb.txt"), "sandbox\n");
  const r = await planMerge({ repoRoot: fx.repo, sessionId: "pmweb1", baseCommit: base, viewRoot: view, files: ["m.txt", "sb.txt"], deletions: [] });
  assert.equal(r.status, "merged", JSON.stringify(r).slice(0, 400));
  const m = r.clean.find((x) => x.rel === "m.txt");
  assert.ok(m && m.content === "USER-l1\nl2\nSANDBOX-l3\n", `m.txt: ${JSON.stringify(m)}`);
  assert.ok(r.clean.find((x) => x.rel === "sb.txt"), "sb.txt added");
  assert.equal(r.conflicts.length, 0);
});

test("planMerge web: content conflict returns base/ours/theirs", async (t) => {
  const fx = mkFixture(t);
  fx.write("f.txt", "base\n");
  g(["add", "-A"], fx.repo);
  g(["commit", "-q", "-m", "init"], fx.repo);
  await initStore(fx.repo);
  const store = storeOf(fx.repo, "pmweb2");
  const base = await safetyCommit(store, "b");
  fx.write("f.txt", "USER\n");
  const view = join(fx.root, "view");
  mkdirSync(view, { recursive: true });
  writeFileSync(join(view, "f.txt"), "SANDBOX\n");
  const r = await planMerge({ repoRoot: fx.repo, sessionId: "pmweb2", baseCommit: base, viewRoot: view, files: ["f.txt"], deletions: [] });
  assert.equal(r.status, "conflict", `status=${r.status} reason=${r.reason ?? "-"}`);
  const c = r.conflicts[0];
  assert.equal(c.rel, "f.txt");
  assert.equal(c.kind, "content");
  assert.equal(c.base, "base\n");
  assert.equal(c.ours, "USER\n");
  assert.equal(c.theirs, "SANDBOX\n");
});

test("planMerge web: modify/delete (sandbox deletes, user edits)", async (t) => {
  const fx = mkFixture(t);
  fx.write("d.txt", "orig\n");
  fx.write("other.txt", "x\n");
  g(["add", "-A"], fx.repo);
  g(["commit", "-q", "-m", "init"], fx.repo);
  await initStore(fx.repo);
  const store = storeOf(fx.repo, "pmweb3");
  const base = await safetyCommit(store, "b");
  fx.write("d.txt", "USER-modified\n");
  const view = join(fx.root, "view");
  mkdirSync(view, { recursive: true });
  writeFileSync(join(view, "other.txt"), "SANDBOX-other\n"); // d.txt absent from view = sandbox deleted it
  const r = await planMerge({ repoRoot: fx.repo, sessionId: "pmweb3", baseCommit: base, viewRoot: view, files: ["other.txt"], deletions: ["d.txt"] });
  assert.equal(r.status, "conflict", `status=${r.status} reason=${r.reason ?? "-"}`);
  const md = r.conflicts.find((c) => c.rel === "d.txt");
  assert.ok(md && md.kind === "modify-delete", JSON.stringify(r.conflicts));
  assert.equal(md.ours, "USER-modified\n");
  const clean = r.clean.find((x) => x.rel === "other.txt");
  assert.ok(clean && clean.content === "SANDBOX-other\n");
});

test("planMerge web: bad base / no store -> unavailable", async (t) => {
  const fx = mkFixture(t);
  g(["add", "-A"], fx.repo).toString();
  const bad = await planMerge({ repoRoot: fx.repo, sessionId: "pmweb4", baseCommit: "0".repeat(40), viewRoot: fx.repo, files: [], deletions: [] });
  assert.equal(bad.status, "unavailable");
  const bare = join(fx.root, "bare");
  mkdirSync(bare, { recursive: true });
  const r2 = await planMerge({ repoRoot: bare, sessionId: "pmweb4b", baseCommit: "0".repeat(40), viewRoot: bare, files: [], deletions: [] });
  assert.equal(r2.status, "unavailable");
});
