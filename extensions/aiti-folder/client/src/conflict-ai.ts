/**
 * conflict-ai · prompt builder for handing conflicted git state to an AI session.
 *
 * Pure module (no React / host imports) so node --test can load it directly.
 * Mirrors the merge handoff conventions: bounded scope, keep both intents, never push,
 * no unrelated edits, explain decisions, stop when uncertain.
 */

export type ConflictAiLang = "zh" | "en";
export type ConflictAiScope = "all" | "file";
export type ConflictAiOperation = "merge" | "rebase" | "cherry-pick" | "revert" | "am";

export interface ConflictAiFile {
  path: string;
  /** git status porcelain pair (UU / UD / AA / ...). */
  xy?: string;
}

export interface ConflictAiPromptInput {
  /** Repository root (also the AI session cwd). */
  repo: string;
  operation?: ConflictAiOperation | null;
  branch?: string | null;
  conflicts: ConflictAiFile[];
  scope: ConflictAiScope;
  /** Target path when scope === "file" (repo-relative). */
  file?: string | null;
  /** User guidance, appended verbatim. */
  guidance?: string | null;
}

const CONTINUE_COMMANDS: Record<ConflictAiOperation, string> = {
  merge: "git -c core.editor=true merge --continue",
  rebase: "git -c core.editor=true rebase --continue",
  "cherry-pick": "git -c core.editor=true cherry-pick --continue",
  revert: "git -c core.editor=true revert --continue",
  am: "git -c core.editor=true am --continue",
};

/** The command that finishes the in-progress operation after every conflict is staged. */
export function conflictContinueCommand(operation?: ConflictAiOperation | null): string {
  return operation ? CONTINUE_COMMANDS[operation] : "";
}

/** Pair engine refs.conflicts with the xy pairs carried by refs.dirtyFiles (uncapped for conflicts). */
export function conflictItemsFromRefs(refs?: {
  conflicts?: string[] | null;
  dirtyFiles?: { xy: string; path: string }[] | null;
} | null): ConflictAiFile[] {
  const xyByPath = new Map((refs?.dirtyFiles ?? []).map((f) => [f.path, f.xy]));
  return (refs?.conflicts ?? []).map((path) => {
    const xy = xyByPath.get(path);
    return xy ? { path, xy } : { path };
  });
}

function conflictListLines(conflicts: ConflictAiFile[]): string[] {
  return conflicts.map((c) => `- ${c.path}${c.xy ? ` (${c.xy})` : ""}`);
}

export function buildConflictAiPrompt(input: ConflictAiPromptInput, lang: ConflictAiLang = "en"): string {
  const repo = String(input.repo || "").trim() || "(unknown repository)";
  const op = input.operation || null;
  const conflicts = (Array.isArray(input.conflicts) ? input.conflicts : []).filter((c) => c && c.path);
  const scope: ConflictAiScope = input.scope === "file" ? "file" : "all";
  const file = typeof input.file === "string" ? input.file.trim() : "";
  const guidance = typeof input.guidance === "string" ? input.guidance.trim() : "";
  const branch = typeof input.branch === "string" ? input.branch.trim() : "";
  const command = op ? CONTINUE_COMMANDS[op] : "";

  if (lang === "zh") {
    const lines: string[] = [];
    lines.push("请帮我解决这个 git 仓库里的冲突，并完成后续处理。", "");
    lines.push(`仓库：${repo}`);
    lines.push(`当前操作：${op ?? "无进行中的多步操作"}`);
    lines.push(`当前分支：${branch || "未知"}`);
    lines.push(`冲突文件（${conflicts.length} 个）：${conflicts.length ? "" : "（无）"}`);
    lines.push(...conflictListLines(conflicts));
    lines.push("");
    if (scope === "file") {
      lines.push(`处理范围：仅当前文件 ${file || "（未指定）"}`);
    } else {
      lines.push(`处理范围：全部冲突${op ? `并继续 ${op}` : ""}`);
    }
    lines.push("");
    lines.push("要求：");
    lines.push("1. 逐个解决冲突，保留双方的合理意图，不要盲目选择某一侧（除非下方补充说明明确要求）；如果同一处两边都有必要内容，合理合并而不是简单覆盖。");
    lines.push("2. 每解决一个文件，用 `git add -- <path>` 标记该文件已解决。");
    if (scope === "file") {
      lines.push(`3. 只修改并解决当前文件（${file || "该文件"}）的冲突，并 ` +
        `\`git add -- ${file || "<file>"}\` 标记已解决；不要修改其他文件，也不要执行 continue / commit / abort——其余冲突由用户处理。`);
    } else if (op) {
      lines.push(`3. 全部冲突解决并暂存后，执行 \`${command}\` 完成本次 ${op}；如果继续后又在其它提交或文件上遇到新冲突，同样解决并继续，直到操作完成；结束时不要留下未解决的冲突或未暂存的解决结果。`);
    } else {
      lines.push("3. 解决全部冲突并用 `git add` 暂存后停止并汇报（当前未检测到进行中的多步操作，不要凭空执行 continue/commit）。");
    }
    lines.push("4. 禁止执行 `git push`、`git reset --hard`、`git checkout -- .`、`git clean`；不要丢弃或改动与本次冲突无关的工作区改动。");
    lines.push("5. 如果当前操作是 rebase：`--ours`（index stage 2）是变基目标（上游），`--theirs`（stage 3）是被重放的提交；不要按字面猜 ours/theirs，要按实际变基方向判断。");
    lines.push("6. 对没有冲突标记的文件（modify/delete、add/add、二进制等），按双方意图谨慎判断并说明理由；如果不确定或有风险，先停下并向我说明，不要乱改。");
    lines.push("7. 完成后汇报：改了哪些文件、每个冲突如何解决、最终 commit hash（如果停下则说明剩余冲突）。");
    if (guidance) {
      lines.push("", "用户补充说明：", guidance);
    }
    return lines.join("\n");
  }

  const lines: string[] = [];
  lines.push("Please resolve the conflicts in this git repository and finish the operation.", "");
  lines.push(`Repository: ${repo}`);
  lines.push(`Operation in progress: ${op ?? "none detected"}`);
  lines.push(`Branch: ${branch || "(unknown)"}`);
  lines.push(`Conflicted files (${conflicts.length}):${conflicts.length ? "" : " (none)"}`);
  lines.push(...conflictListLines(conflicts));
  lines.push("");
  if (scope === "file") {
    lines.push(`Scope: resolve ONLY ${file || "(unspecified file)"}`);
  } else {
    lines.push(`Scope: resolve all conflicts${op ? ` and continue the ${op}` : ""}`);
  }
  lines.push("");
  lines.push("Rules:");
  lines.push("1. Resolve each conflict keeping the intent of both sides; do not blindly pick one side (unless the user guidance below says so). When both sides carry needed content, merge them thoughtfully instead of overwriting.");
  lines.push("2. After resolving a file, stage it with `git add -- <path>`.");
  if (scope === "file") {
    lines.push(`3. Only modify and resolve the conflicts in "${file || "the target file"}", then stage it with \`git add -- ${file || "<file>"}\`; do not touch any other file and do not run continue/commit/abort — leave the remaining conflicts to the user.`);
  } else if (op) {
    lines.push(`3. Once every conflict is resolved and staged, finish the ${op} with \`${command}\`. If continuing hits new conflicts in later commits or files, resolve and continue again until the operation completes; leave no unresolved conflicts or unstaged resolutions.`);
  } else {
    lines.push("3. Resolve every conflict and stage the results with `git add`, then stop and report (no multi-step operation is in progress; do not invent a continue/commit step).");
  }
  lines.push("4. Do NOT run `git push`, `git reset --hard`, `git checkout -- .`, or `git clean`; do not discard or modify unrelated working-tree changes.");
  lines.push("5. During a rebase, `--ours` (index stage 2) is the branch being rebased onto (upstream) and `--theirs` (stage 3) is the commit being replayed; never infer the sides from the words alone — follow the actual rebase direction.");
  lines.push("6. For files without conflict markers (modify/delete, add/add, binary, ...), decide carefully from both intents and explain your reasoning; if it is ambiguous or risky, stop and ask instead of guessing.");
  lines.push("7. When done, report: which files you changed, how each conflict was resolved, and the final commit hash (or the remaining conflicts if you stopped).");
  if (guidance) {
    lines.push("", "User guidance:", guidance);
  }
  return lines.join("\n");
}
