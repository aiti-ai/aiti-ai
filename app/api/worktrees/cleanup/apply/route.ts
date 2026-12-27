import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { checkCwdAllowed } from "@/lib/worktree-query";
import { applyWorktreeCleanup, WorktreeCleanupError } from "@/lib/worktree-cleanup";
import { getWorktreeRuntimeState } from "@/lib/worktree-runtime-state";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/worktrees/cleanup/apply  body: { cwd, planId, planHash, currentCwd? } → CleanupApplyResult
// Re-checks every hold under the repository lock; branches are never deleted.
export async function POST(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: unknown;
      planId?: unknown;
      planHash?: unknown;
      currentCwd?: unknown;
    };
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (typeof body.planId !== "string" || typeof body.planHash !== "string") {
      return NextResponse.json({ error: "planId and planHash are required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    const runtime = getWorktreeRuntimeState();
    return NextResponse.json(await applyWorktreeCleanup({
      repoPath: body.cwd,
      planId: body.planId,
      planHash: body.planHash,
      currentCwd: typeof body.currentCwd === "string" ? body.currentCwd : undefined,
      activeSessionCwds: runtime.activeSessionCwds,
      provisioningActive: runtime.provisioningActive,
      signal: req.signal,
    }));
  } catch (error) {
    if (error instanceof WorktreeCleanupError) {
      return NextResponse.json(
        { code: error.code, error: error.message },
        { status: error.code === "not_found" ? 404 : 409 },
      );
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
