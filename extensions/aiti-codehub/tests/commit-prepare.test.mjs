/**
 * prepare/validate semantics + session binding lifecycle + prune (plan §10.1,
 * rows: commit-prepare, session-workitems, prune, meta-gate).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { after } from "node:test";

const base = mkdtempSync(join(tmpdir(), "cp-prepare-"));
const configDir = join(base, "config");
const stateDir = join(base, "state");
mkdirSync(configDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });

const storeMod = await import("../server/commit-policy-store.ts");
storeMod.initCommitPolicyDirs(configDir, stateDir);
const { initCommitPolicyDirs, readSession, writeSession, writeRule, readPendingRepos } = storeMod;
const { bindItems, unbindItem, reorderItems, getBinding, touchRepo, MAX_SESSION_ITEMS, snapshotToPolicyItem } = await import("../server/session-workitems.ts");
const { pruneSessions } = await import("../server/commit-policy-prune.ts");
const { createCommitPolicyApi } = await import("../server/commit-policy-service.ts");
const api = createCommitPolicyApi();
const { ruleKeyOf } = await import("../server/rule-scope.ts");

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const initRepo = (rel) => {
  const repo = join(base, rel);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "t@t"]);
  git(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "f.txt"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "i", "--no-verify"]);
  return repo;
};

const targetRepo = initRepo("target");
const metaRoot = initRepo("meta");
const upstream = initRepo("upstream");
initCommitPolicyDirs(configDir, stateDir); // re-pin after imports (idempotent)

after(() => {
  rmSync(base, { recursive: true, force: true });
});

test("prepare: session binding → resolved repo rule → injected message", async () => {
  writeRule(targetRepo, "repo", { enabled: true, mode: "warn", template: "{ref}", layout: "auto" });
  bindItems("sp1", metaRoot, [{ ref: "#12", key: "12", title: "t" }]);
  const out = await api.prepare({ cwd: targetRepo, sessionId: "sp1", message: "fix login" });
  assert.equal(out.message, "#12 fix login");
  assert.equal(out.changed, true);
  assert.equal(out.resolvedFrom, targetRepo);
  // idempotent
  const out2 = await api.prepare({ cwd: targetRepo, sessionId: "sp1", message: "#12 fix login" });
  assert.equal(out2.changed, false);
});

test("prepare records the repo for the managed gate (touchRepo) on first app commit", async () => {
  bindItems("sp2", metaRoot, [{ ref: "#20", key: "20", title: "t" }]);
  writeRule(metaRoot, "meta", { enabled: true, mode: "warn", template: "{ref}", layout: "auto" });
  // upstream is NOT in the project mirror yet; prepare must still resolve (rule file
  // belongs to the target repo itself) and register the repo for future meta gating
  const out = await api.prepare({ cwd: upstream, sessionId: "sp2", message: "x" });
  assert.equal(out.message, "#20 x");
  assert.ok((readSession("sp2")?.repos || []).includes(upstream), "session repos recorded by prepare");
});

test("meta gate: app-in prepare opens the gate itself (R30); terminal resolve stays gated", async () => {
  // sp3 works in metaRoot, rule lives on the meta project, upstream not yet managed.
  bindItems("sp3", metaRoot, [{ ref: "#30", key: "30", title: "t" }]);
  writeRule(metaRoot, "meta", { enabled: true, mode: "warn", template: "{ref}", layout: "auto" });
  // Read-only resolve (what the hook sees) is still gated: no injection.
  const before = await api.resolve({ cwd: upstream, sessionId: "sp3" });
  assert.equal(before.resolvedFrom, "default");
  // App-in prepare opens the gate for this very commit (R30).
  const out = await api.prepare({ cwd: upstream, sessionId: "sp3", message: "now injected" });
  assert.equal(out.message, "#30 now injected");
  const afterPrepare = await api.resolve({ cwd: upstream, sessionId: "sp3" });
  assert.equal(afterPrepare.resolvedFrom, metaRoot);
});

test("validate is read-only: never re-injects a deleted ref", async () => {
  bindItems("sp4", metaRoot, [{ ref: "#41", key: "41", title: "t" }]);
  writeRule(targetRepo, "repo", { enabled: true, mode: "warn", template: "{ref}", layout: "auto" });
  const v = await api.validate({ cwd: targetRepo, sessionId: "sp4", message: "user deleted the ref" });
  assert.equal(v.blocked, false, "warn never blocks");
  assert.equal(v.message, undefined, "validate returns no rewritten message");
  assert.ok(v.reason);
  const v2 = await api.validate({ cwd: targetRepo, sessionId: "sp4", message: "#41 user kept it" });
  assert.equal(v2.ok, true);
  assert.equal(v2.reason, undefined);
});

test("validate require + session blocks; without session passes (C4)", async () => {
  bindItems("sp5", metaRoot, [{ ref: "#51", key: "51", title: "t" }]);
  writeRule(targetRepo, "repo", { enabled: true, mode: "require", template: "{ref}", layout: "auto" });
  const v = await api.validate({ cwd: targetRepo, sessionId: "sp5", message: "no refs" });
  assert.equal(v.blocked, true);
  const v2 = await api.validate({ cwd: targetRepo, sessionId: "", message: "no refs" });
  assert.equal(v2.blocked, false);
  writeRule(targetRepo, "repo", { enabled: true, mode: "require", requireNeedsSession: false });
  const v3 = await api.validate({ cwd: targetRepo, sessionId: "", message: "no refs" });
  assert.equal(v3.blocked, true, "requireNeedsSession=false enforces even without a session");
});

test("session binding lifecycle: cap 20, dedupe, reorder, unbind deletes file", () => {
  const sid = "cap-test";
  const items = Array.from({ length: MAX_SESSION_ITEMS }, (_, i) => ({ ref: `#${100 + i}`, key: String(100 + i), title: `t${i}` }));
  const b = bindItems(sid, metaRoot, items);
  assert.equal(b.items.length, MAX_SESSION_ITEMS);
  assert.throws(() => bindItems(sid, metaRoot, [{ ref: "#999", key: "999", title: "over" }]), /limit/);
  // duplicate ref is ignored
  const b2 = bindItems(sid, metaRoot, [{ ref: "#100", key: "100", title: "dup" }]);
  assert.equal(b2.items.length, MAX_SESSION_ITEMS);
  // reorder
  const refs = b2.items.map((i) => i.ref);
  const b3 = reorderItems(sid, [refs[1], refs[0]]);
  assert.equal(b3.items[0].ref, refs[1]);
  // snapshot mapping
  const snap = snapshotToPolicyItem({ key: "77", title: "s", number: 77 });
  assert.equal(snap.ref, "#77");
  assert.equal(snapshotToPolicyItem({ key: "A-1" }).ref, "A-1");
  // unbind to zero deletes the file
  unbindItem(sid, refs);
  assert.equal(getBinding(sid), null);
});

test("pruneSessions: drops >60d files, keeps fresh ones, no timers", () => {
  const sid = "prune-old";
  bindItems(sid, metaRoot, [{ ref: "#1", key: "1" }]);
  const dir = join(stateDir, "commit-policy", "sessions");
  // backdate the file's updatedAt inside the JSON
  const file = join(dir, "prune-old.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.updatedAt = Date.now() - 61 * 24 * 60 * 60 * 1000;
  writeFileSync(file, JSON.stringify(raw));
  bindItems("prune-keep", metaRoot, [{ ref: "#2", key: "2" }]);
  pruneSessions();
  assert.ok(!existsSync(file), "old binding pruned");
  assert.ok(getBinding("prune-keep"), "fresh binding kept");
});

test("preview mirrors prepare without bookkeeping", async () => {
  bindItems("sp6", metaRoot, [{ ref: "#60", key: "60", title: "t" }]);
  writeRule(targetRepo, "repo", { enabled: true, mode: "warn", template: "{ref}", layout: "auto" });
  const p = await api.preview({ cwd: targetRepo, sessionId: "sp6", message: "subject" });
  assert.equal(p.message, "#60 subject");
  const r = await api.resolve({ cwd: targetRepo, sessionId: "sp6" });
  assert.equal(r.items.length, 1);
  assert.equal(r.hasSession, true);
});

test("getRule/setRule through the service face", async () => {
  const saved = await api.setRule({ scope: targetRepo, kind: "repo", rule: { enabled: true, mode: "off" } });
  assert.equal(saved.saved.mode, "off");
  const got = await api.getRule({ scope: targetRepo });
  assert.equal(got?.rule.mode, "off");
});
