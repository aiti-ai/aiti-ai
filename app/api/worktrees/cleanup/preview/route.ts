import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { checkCwdAllowed } from "@/lib/worktree-query";
import { previewWorktreeCleanup, type CleanupRules } from "@/lib/worktree-cleanup";
import { getWorktreeRuntimeState } from "@/lib/worktree-runtime-state";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/worktrees/cleanup/preview  body: { cwd, rules?, currentCwd? } → CleanupPlan
// Stores a plan; deletes nothing.
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; rules?: unknown; currentCwd?: unknown };
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (body.rules !== undefined && (body.rules === null || typeof body.rules !== "object" || Array.isArray(body.rules))) {
      return NextResponse.json({ error: "rules must be an object" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    const runtime = getWorktreeRuntimeState();
    return NextResponse.json(await previewWorktreeCleanup({
      repoPath: body.cwd,
      rules: (body.rules ?? undefined) as Partial<CleanupRules> | undefined,
      currentCwd: typeof body.currentCwd === "string" ? body.currentCwd : undefined,
      activeSessionCwds: runtime.activeSessionCwds,
      provisioningActive: runtime.provisioningActive,
      signal: req.signal,
    }));
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
