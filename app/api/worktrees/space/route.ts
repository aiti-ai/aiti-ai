import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { checkCwdAllowed } from "@/lib/worktree-query";
import { analyzeWorktreeSpace } from "@/lib/worktree-space";
import { getWorktreeRuntimeState } from "@/lib/worktree-runtime-state";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/worktrees/space  body: { cwd, currentCwd? } → WorktreeSpaceAnalysis
// Read-only: sizes, top-level buckets and holds for every worktree of the repository.
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; currentCwd?: unknown };
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    const runtime = getWorktreeRuntimeState();
    return NextResponse.json(await analyzeWorktreeSpace(body.cwd, {
      currentCwd: typeof body.currentCwd === "string" ? body.currentCwd : undefined,
      activeSessionCwds: runtime.activeSessionCwds,
      provisioningActive: runtime.provisioningActive,
      signal: req.signal,
    }));
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
