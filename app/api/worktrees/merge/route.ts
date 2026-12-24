import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { checkCwdAllowed, checkWorktreeRootAllowed } from "@/lib/worktree-query";
import { findActiveProvisioningForPath } from "@/lib/worktree-provisioning";
import {
  abortWorktreeMerge,
  mergeWorktree,
  previewWorktreeMerge,
  WorktreeMergeError,
} from "@/lib/worktree-merge";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/worktrees/merge
//   { cwd, worktreePath, targetBranch?, action: "preview" }
//     → MergePreview (never writes)
//   { cwd, worktreePath, targetBranch?, action: "merge", strategy: "ff"|"no-ff",
//     expectedTargetHead, cleanup?, deleteBranch? }
//     → { merged: true, strategy, commit, cleanup? }
//     409 { code: "conflict", conflicts }  (conflict left in place for AI resolution / abort)
//     409 { code: "blocked"|"stale", blockers }
//   { cwd, worktreePath, targetBranch?, action: "abort", expectedTargetHead }
//     → { ok: true }
function mergeErrorStatus(error: WorktreeMergeError): number {
  switch (error.code) {
    case "not_found": return 404;
    case "conflict":
    case "blocked":
    case "stale": return 409;
    default: return 500;
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: unknown;
      worktreePath?: unknown;
      targetBranch?: unknown;
      action?: unknown;
      strategy?: unknown;
      expectedTargetHead?: unknown;
      cleanup?: unknown;
      deleteBranch?: unknown;
    };
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (typeof body.worktreePath !== "string" || !body.worktreePath.trim()) {
      return NextResponse.json({ error: "worktreePath is required" }, { status: 400 });
    }
    if (body.targetBranch !== undefined && typeof body.targetBranch !== "string") {
      return NextResponse.json({ error: "targetBranch must be a string" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    const provisioningActive = (worktreePath: string) => Boolean(findActiveProvisioningForPath(worktreePath));
    const common = {
      repoPath: body.cwd,
      worktreePath: body.worktreePath,
      ...(typeof body.targetBranch === "string" && body.targetBranch.trim() ? { targetBranch: body.targetBranch.trim() } : {}),
    };

    if (body.action === "preview") {
      return NextResponse.json(await previewWorktreeMerge({ ...common, provisioningActive }));
    }

    if (body.action === "merge") {
      if (body.strategy !== "ff" && body.strategy !== "no-ff") {
        return NextResponse.json({ error: "strategy must be ff or no-ff" }, { status: 400 });
      }
      if (typeof body.expectedTargetHead !== "string" || !body.expectedTargetHead.trim()) {
        return NextResponse.json({ error: "expectedTargetHead is required" }, { status: 400 });
      }
      if (body.cleanup !== undefined && typeof body.cleanup !== "boolean") {
        return NextResponse.json({ error: "cleanup must be a boolean" }, { status: 400 });
      }
      if (body.deleteBranch !== undefined && typeof body.deleteBranch !== "boolean") {
        return NextResponse.json({ error: "deleteBranch must be a boolean" }, { status: 400 });
      }
      return NextResponse.json(await mergeWorktree({
        ...common,
        strategy: body.strategy,
        expectedTargetHead: body.expectedTargetHead,
        cleanup: body.cleanup === true,
        deleteBranch: body.deleteBranch !== false,
        provisioningActive,
      }));
    }

    if (body.action === "abort") {
      if (typeof body.expectedTargetHead !== "string" || !body.expectedTargetHead.trim()) {
        return NextResponse.json({ error: "expectedTargetHead is required" }, { status: 400 });
      }
      await abortWorktreeMerge({ ...common, expectedTargetHead: body.expectedTargetHead });
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: "action must be preview, merge or abort" }, { status: 400 });
  } catch (error) {
    if (error instanceof WorktreeMergeError) {
      return NextResponse.json({
        code: error.code,
        error: error.message,
        ...(error.blockers ? { blockers: error.blockers } : {}),
        ...(error.conflicts ? { conflicts: error.conflicts } : {}),
      }, { status: mergeErrorStatus(error) });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
