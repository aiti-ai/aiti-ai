import assert from "node:assert/strict";
import test from "node:test";
import { buildMergeAiPrompt, mergeBadgeCode } from "./merge-ai-prompt.mjs";

const base = {
  sourceBranch: "feature/x",
  sourcePath: "/repo-worktrees/feature-x",
  targetBranch: "main",
  targetPath: "/repo",
};

test("prompt names both branches, both paths and forbids push and deletion", () => {
  const prompt = buildMergeAiPrompt(base);
  assert.match(prompt, /feature\/x/);
  assert.match(prompt, /main/);
  assert.match(prompt, /\/repo-worktrees\/feature-x/);
  assert.match(prompt, /\/repo/);
  assert.match(prompt, /Do not push/);
  assert.match(prompt, /Do not delete the worktree or the branch/);
  assert.doesNotMatch(prompt, /git worktree remove/);
  assert.match(prompt, /Run the merge yourself/);
});

test("conflicts switch the prompt to resolution and list the files", () => {
  const prompt = buildMergeAiPrompt({ ...base, conflicts: ["src/a.ts", "b.md"], mergeStarted: true });
  assert.match(prompt, /already started/);
  assert.match(prompt, /src\/a\.ts, b\.md/);
  assert.doesNotMatch(prompt, /Run the merge yourself/);
});

test("a previewed conflict still asks the AI to run the merge", () => {
  const prompt = buildMergeAiPrompt({ ...base, conflicts: ["src/a.ts"] });
  assert.match(prompt, /Run the merge yourself/);
  assert.match(prompt, /expected to conflict in: src\/a\.ts/);
  assert.doesNotMatch(prompt, /already started/);
});

test("autoCleanup adds the conditional removal command", () => {
  const prompt = buildMergeAiPrompt({ ...base, autoCleanup: true });
  assert.match(prompt, /git worktree remove/);
  assert.match(prompt, /git branch -d/);
  assert.match(prompt, /only if the worktree is clean/);
});

test("user guidance is kept verbatim and trimmed", () => {
  const prompt = buildMergeAiPrompt({ ...base, userPrompt: "  keep our naming, prefer the worktree side  " });
  assert.match(prompt, /User guidance: keep our naming, prefer the worktree side/);
  assert.doesNotMatch(prompt, /User guidance:.*\n.*\n.*prefer/);
});

test("empty guidance adds no line", () => {
  const prompt = buildMergeAiPrompt({ ...base, userPrompt: "   " });
  assert.doesNotMatch(prompt, /User guidance/);
});

test("badge code maps preview states", () => {
  assert.equal(mergeBadgeCode(null), null);
  assert.equal(mergeBadgeCode({ state: "up_to_date" }), "merged");
  assert.equal(mergeBadgeCode({ state: "fast_forward" }), "fastForward");
  assert.equal(mergeBadgeCode({ state: "clean" }), "mergeable");
  assert.equal(mergeBadgeCode({ state: "conflict" }), "conflict");
  assert.equal(mergeBadgeCode({ state: "blocked" }), null);
  assert.equal(mergeBadgeCode({ state: "conflict", mergeInProgress: true }), "merging");
});

test("blockers tell the AI what to clear before merging", () => {
  const prompt = buildMergeAiPrompt({ ...base, blockers: ["target_dirty", "target_merge_in_progress"] });
  assert.match(prompt, /blocked by: target_dirty; target_merge_in_progress/);
  assert.match(prompt, /Clear these first/);
});

test("discard files become cleanup notes scoped to the marked paths", () => {
  const prompt = buildMergeAiPrompt({ ...base, discardFiles: [".scratch/merge-debug.log", "tmp/probe.png"] });
  assert.match(prompt, /marked these uncommitted files in the target checkout as not needed: \.scratch\/merge-debug\.log, tmp\/probe\.png/);
  assert.match(prompt, /leave every other uncommitted change alone/);
});
