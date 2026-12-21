/**
 * git-ops-client · pure builders for the AI merge handoff.
 *
 * Zero React, zero DOM: the branch panel asks these for the prompt it sends to
 * a fresh AI session, and node --test covers the wording rules (no push, no
 * worktree/branch deletion unless the user opted in, guidance kept verbatim).
 */

/**
 * Prompt for an AI session that finishes a merge in the target checkout.
 *
 * `mergeStarted` means the merge already ran and left the listed unmerged
 * paths; otherwise the AI runs the merge itself (the list is then a warning of
 * the files expected to conflict).
 *
 * @param {{
 *   sourceBranch: string, sourcePath: string,
 *   targetBranch: string, targetPath: string,
 *   conflicts?: string[], blockers?: string[], discardFiles?: string[], mergeStarted?: boolean, userPrompt?: string, autoCleanup?: boolean,
 * }} args
 */
export function buildMergeAiPrompt(args) {
  const conflicts = Array.isArray(args.conflicts) ? args.conflicts.filter(Boolean) : [];
  const blockers = Array.isArray(args.blockers) ? args.blockers.filter(Boolean) : [];
  const discardFiles = Array.isArray(args.discardFiles) ? args.discardFiles.filter(Boolean) : [];
  const lines = [
    `Merge the worktree branch "${args.sourceBranch}" (worktree at ${args.sourcePath}) into "${args.targetBranch}" in this checkout (${args.targetPath}).`,
  ];
  if (args.mergeStarted) {
    lines.push(
      `The merge has already started and left conflicts in: ${conflicts.join(", ") || "the working tree"}. Resolve them, keeping the intent of both sides.`,
    );
  } else {
    lines.push(
      conflicts.length > 0
        ? `Run the merge yourself (\`git merge\`). It is expected to conflict in: ${conflicts.join(", ")}. Resolve the conflicts.`
        : "Run the merge yourself (`git merge`). If it conflicts, resolve the conflicts.",
    );
  }
  if (blockers.length > 0) {
    lines.push(
      `The merge is currently blocked by: ${blockers.join("; ")}. Clear these first (for a dirty checkout, commit or stash its changes; for a pending merge, finish or abort it), then run the merge.`,
    );
  }
  if (discardFiles.length > 0) {
    lines.push(
      `The user marked these uncommitted files in the target checkout as not needed: ${discardFiles.join(", ")}. You may discard them (restore tracked files, delete untracked ones) before merging; leave every other uncommitted change alone.`,
    );
  }
  lines.push(
    "When done: stage the resolved files and complete the merge commit. Do not push.",
    "Do not delete the worktree or the branch unless the instructions below say so.",
  );
  if (args.autoCleanup) {
    lines.push(
      `After a successful merge, only if the worktree is clean and "${args.sourceBranch}" is fully merged, run: git worktree remove "${args.sourcePath}" && git branch -d "${args.sourceBranch}". Otherwise keep both and say why.`,
    );
  }
  const guidance = typeof args.userPrompt === "string" ? args.userPrompt.trim() : "";
  if (guidance) lines.push(`User guidance: ${guidance}`);
  lines.push("Report what you changed and the final commit id.");
  return lines.join("\n");
}

/**
 * Short label for the worktree row's merge state, as a stable code the
 * component localizes: null hides the badge.
 *
 * @param {{ state?: string, mergeInProgress?: boolean } | null} preview
 */
export function mergeBadgeCode(preview) {
  if (!preview) return null;
  if (preview.mergeInProgress) return "merging";
  switch (preview.state) {
    case "up_to_date": return "merged";
    case "fast_forward": return "fastForward";
    case "clean": return "mergeable";
    case "conflict": return "conflict";
    default: return null;
  }
}
