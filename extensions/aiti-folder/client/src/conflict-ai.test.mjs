/**
 * conflict-ai.test.mjs — AI conflict handoff prompt builder (tests conflict-ai.ts directly).
 * Run: node --experimental-strip-types --test extensions/aiti-folder/client/src/conflict-ai.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { buildConflictAiPrompt, conflictContinueCommand, conflictItemsFromRefs } = await import("./conflict-ai.ts");

const CONFLICTS = [
  { path: "src/app.ts", xy: "UU" },
  { path: "src/legacy.ts", xy: "UD" },
  { path: "src/shared-new.ts", xy: "AA" },
];

test("conflictContinueCommand maps each in-progress operation", () => {
  assert.equal(conflictContinueCommand("merge"), "git -c core.editor=true merge --continue");
  assert.equal(conflictContinueCommand("rebase"), "git -c core.editor=true rebase --continue");
  assert.equal(conflictContinueCommand("cherry-pick"), "git -c core.editor=true cherry-pick --continue");
  assert.equal(conflictContinueCommand("revert"), "git -c core.editor=true revert --continue");
  assert.equal(conflictContinueCommand("am"), "git -c core.editor=true am --continue");
  assert.equal(conflictContinueCommand(null), "");
});

test("all scope (en): lists repo/operation/branch/conflicts, continue command, guards, guidance", () => {
  const prompt = buildConflictAiPrompt({
    repo: "/repo",
    operation: "merge",
    branch: "main",
    conflicts: CONFLICTS,
    scope: "all",
    guidance: "keep our naming; prefer incoming for config",
  }, "en");
  assert.match(prompt, /Repository: \/repo/);
  assert.match(prompt, /Operation in progress: merge/);
  assert.match(prompt, /Branch: main/);
  assert.ok(prompt.includes("- src/app.ts (UU)"));
  assert.ok(prompt.includes("- src/legacy.ts (UD)"));
  assert.ok(prompt.includes("- src/shared-new.ts (AA)"));
  assert.ok(prompt.includes("git -c core.editor=true merge --continue"));
  assert.match(prompt, /Do NOT run `git push`/);
  assert.match(prompt, /git reset --hard/);
  assert.match(prompt, /git checkout -- \./);
  assert.match(prompt, /git clean/);
  assert.match(prompt, /--ours.*stage 2.*upstream/i);
  assert.match(prompt, /--theirs.*stage 3/i);
  assert.match(prompt, /stop and ask/i);
  assert.ok(prompt.endsWith("User guidance:\nkeep our naming; prefer incoming for config"));
});

test("rebase scope (en): warns about inverted ours/theirs and uses rebase --continue", () => {
  const prompt = buildConflictAiPrompt({
    repo: "/repo",
    operation: "rebase",
    branch: "feat",
    conflicts: [{ path: "f.ts", xy: "UU" }],
    scope: "all",
  }, "en");
  assert.ok(prompt.includes("git -c core.editor=true rebase --continue"));
  assert.match(prompt, /During a rebase, `--ours` \(index stage 2\) is the branch being rebased onto \(upstream\) and `--theirs` \(stage 3\) is the commit being replayed/);
  assert.ok(!prompt.includes("git merge --continue"));
});

test("file scope (en): only touches the target file and never runs continue", () => {
  const prompt = buildConflictAiPrompt({
    repo: "/repo",
    operation: "merge",
    branch: "main",
    conflicts: CONFLICTS,
    scope: "file",
    file: "src/app.ts",
  }, "en");
  assert.match(prompt, /Scope: resolve ONLY src\/app\.ts/);
  assert.ok(prompt.includes("git add -- src/app.ts"));
  assert.ok(!prompt.includes("git -c core.editor=true merge --continue"), "file scope must not include the continue command");
  assert.match(prompt, /do not touch any other file/i);
  assert.match(prompt, /do not run continue\/commit\/abort/i);
});

test("zh prompt: natural Chinese wording with same hard constraints", () => {
  const prompt = buildConflictAiPrompt({
    repo: "/repo",
    operation: "merge",
    branch: "main",
    conflicts: CONFLICTS,
    scope: "all",
    guidance: "保留我们的命名",
  }, "zh");
  assert.match(prompt, /仓库：\/repo/);
  assert.match(prompt, /当前操作：merge/);
  assert.match(prompt, /当前分支：main/);
  assert.ok(prompt.includes("- src/app.ts (UU)"));
  assert.ok(prompt.includes("git -c core.editor=true merge --continue"));
  assert.ok(prompt.includes("禁止执行 `git push`"));
  assert.match(prompt, /--ours.*stage 2.*变基目标/);
  assert.match(prompt, /--theirs.*stage 3.*被重放的提交/);
  assert.match(prompt, /先停下并向我说明/);
  assert.ok(prompt.endsWith("用户补充说明：\n保留我们的命名"));
});

test("zh file scope: only the current file, no continue command", () => {
  const prompt = buildConflictAiPrompt({
    repo: "/repo",
    operation: "rebase",
    branch: "feat",
    conflicts: [{ path: "src/app.ts", xy: "UU" }],
    scope: "file",
    file: "src/app.ts",
  }, "zh");
  assert.match(prompt, /处理范围：仅当前文件 src\/app\.ts/);
  assert.ok(prompt.includes("git add -- src/app.ts"));
  assert.ok(!prompt.includes("rebase --continue"));
  assert.match(prompt, /不要执行 continue \/ commit \/ abort/);
});

test("conflictItemsFromRefs pairs conflicts with dirtyFiles xy pairs", () => {
  const items = conflictItemsFromRefs({
    conflicts: ["src/app.ts", "src/legacy.ts"],
    dirtyFiles: [{ xy: "UU", path: "src/app.ts" }, { xy: "UD", path: "src/legacy.ts" }, { xy: "M ", path: "other.ts" }],
  });
  assert.deepEqual(items, [{ path: "src/app.ts", xy: "UU" }, { path: "src/legacy.ts", xy: "UD" }]);
  assert.deepEqual(conflictItemsFromRefs(null), []);
});

test("no in-progress operation: resolves and stages, never invents continue", () => {
  const prompt = buildConflictAiPrompt({
    repo: "/repo",
    conflicts: [{ path: "a.txt" }],
    scope: "all",
  }, "en");
  assert.match(prompt, /Operation in progress: none detected/);
  assert.match(prompt, /do not invent a continue\/commit step/);
  assert.ok(!prompt.includes("--continue"));
  assert.ok(!prompt.includes("User guidance:"), "empty guidance must not add a trailing section");
});
