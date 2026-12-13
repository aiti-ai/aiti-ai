/**
 * commit-rule + rule-scope vectors (plan §10.1): input normalization, default
 * pattern derivation, CRUD; the four-tier chain over real temp git repos
 * (repo → session meta with managed gate → ancestor → default; worktree folds).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { after } from "node:test";
import {
  normalizeRuleInput,
  defaultPatternFor,
  saveRule,
  getRule,
  removeRule,
  allRules,
  RuleValidationError,
} from "../server/commit-rule.ts";
import { initCommitPolicyDirs, writeProject, writeSession } from "../server/commit-policy-store.ts";
import { repoRootOf, ruleKeyOf, resolveScope, effectiveRule } from "../server/rule-scope.ts";
import { DEFAULT_COMMIT_RULE } from "@aiti-ai/ext-shared/commit-policy";

test("normalizeRuleInput: defaults, validation, rejection", () => {
  assert.deepEqual(normalizeRuleInput(null), { ...DEFAULT_COMMIT_RULE });
  assert.equal(normalizeRuleInput({ enabled: true, mode: "require" }).mode, "require");
  assert.equal(normalizeRuleInput({ mode: "banana" }).mode, "warn"); // falls back
  assert.throws(() => normalizeRuleInput({ template: "{nope}" }), RuleValidationError);
  assert.throws(() => normalizeRuleInput({ pattern: "([" }), RuleValidationError);
  assert.equal(normalizeRuleInput({ pattern: "" }).pattern, DEFAULT_COMMIT_RULE.pattern);
  assert.equal(normalizeRuleInput({ requireNeedsSession: false }).requireNeedsSession, false);
});

test("defaultPatternFor derives per ref shape (§3.1)", () => {
  assert.equal(defaultPatternFor(["#123"]), "(^|\\s)#[0-9]+(\\s|$)");
  assert.equal(defaultPatternFor(["PROJ-9"]), "(^|\\s)[A-Za-z][A-Za-z0-9]*-[0-9]+(\\s|$)");
  assert.equal(defaultPatternFor(["#1", "PROJ-9"]), DEFAULT_COMMIT_RULE.pattern);
  assert.equal(defaultPatternFor([]), DEFAULT_COMMIT_RULE.pattern);
});

test("rule CRUD round trip", () => {
  const root = mkdtempSync(join(tmpdir(), "cp-rule-"));
  initCommitPolicyDirs(join(root, "config"), join(root, "state"));
  try {
    const scope = "/w/target-repo";
    saveRule(scope, "repo", { enabled: true, mode: "require", layout: "trailer" });
    const got = getRule(scope);
    assert.equal(got?.kind, "repo");
    assert.equal(got?.rule.mode, "require");
    assert.equal(got?.rule.layout, "trailer");
    assert.ok(allRules().some((r) => r.scope === scope));
    assert.equal(removeRule(scope), true);
    assert.equal(getRule(scope), null);
    assert.throws(() => saveRule("", "repo", { enabled: true }), RuleValidationError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ── rule-scope on real temp repos ── */

const base = mkdtempSync(join(tmpdir(), "cp-scope-"));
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
const metaRoot = initRepo("aiti-dev");
const upstream = initRepo("upstream");
initCommitPolicyDirs(join(base, "config"), join(base, "state"));

test("repoRootOf / ruleKeyOf resolve to the repo root", async () => {
  assert.equal(await repoRootOf(targetRepo), targetRepo);
  assert.equal(await ruleKeyOf(targetRepo), targetRepo);
  assert.equal(await repoRootOf("/definitely/not/a/repo"), null);
  assert.equal(await ruleKeyOf(""), null);
});

test("worktree folds into the main repo rule key", async () => {
  const wt = join(base, "wt");
  git(targetRepo, ["worktree", "add", wt, "-b", "wtb"]);
  assert.equal(await ruleKeyOf(wt), targetRepo, "linked worktree shares the main repo key");
});

test("resolveScope: ① repo rule wins over ② meta", async () => {
  saveRule(targetRepo, "repo", { enabled: true, mode: "require" });
  saveRule(metaRoot, "meta", { enabled: true, mode: "warn" });
  writeProject(metaRoot, [targetRepo]);
  const r = await resolveScope({ repoKey: targetRepo, sessionCwd: metaRoot, sessionId: "s" });
  assert.equal(r.resolvedFrom, targetRepo);
  assert.equal(r.kind, "repo");
  assert.equal(r.rule?.mode, "require");
  // ② without a repo rule, meta applies when managed
  removeRule(targetRepo);
  const r2 = await resolveScope({ repoKey: targetRepo, sessionCwd: metaRoot, sessionId: "s" });
  assert.equal(r2.resolvedFrom, metaRoot);
  assert.equal(r2.rule?.mode, "warn");
  // managed gate: unmanaged repo skips meta
  const r3 = await resolveScope({ repoKey: upstream, sessionCwd: metaRoot, sessionId: "s" });
  assert.equal(r3.resolvedFrom, "default");
  assert.equal(r3.rule, null);
  // session repos satisfy the gate too
  const { writeSession } = await import("../server/commit-policy-store.ts");
  writeSession({ sessionId: "s2", cwd: metaRoot, items: [{ ref: "#1", key: "1" }], repos: [upstream] });
  const r4 = await resolveScope({ repoKey: upstream, sessionCwd: metaRoot, sessionId: "s2" });
  assert.equal(r4.resolvedFrom, metaRoot);
});

test("resolveScope: ③ ancestor fallback (deepest registered root), ④ default", async () => {
  removeRule(metaRoot);
  const ancestor = base; // registered workspace root
  saveRule(ancestor, "workspace", { enabled: true, mode: "warn", template: "[{ref}]" });
  const r = await resolveScope({ repoKey: upstream, sessionCwd: metaRoot, sessionId: "sx" });
  assert.equal(r.resolvedFrom, ancestor);
  assert.equal(r.rule?.template, "[{ref}]");
  removeRule(ancestor);
  const r2 = await resolveScope({ repoKey: upstream, sessionCwd: metaRoot });
  assert.equal(r2.resolvedFrom, "default");
  const eff = await effectiveRule({ repoKey: upstream, sessionCwd: metaRoot });
  assert.deepEqual(eff.rule, DEFAULT_COMMIT_RULE);
});

function metaBase() {
  return metaRoot;
}

after(() => {
  rmSync(base, { recursive: true, force: true });
});
