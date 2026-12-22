import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { checkCwdAllowed } from "@/lib/worktree-query";
import { inspectBaseRef, syncBaseRef, undoBaseRefSync } from "@/lib/worktree-base-ref";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/worktrees/base-ref
//   { cwd, branch, action: "inspect" }
//   { cwd, branch, action: "sync", expectedLocalOid, expectedRemoteOid, acceptLocalOnly? }
//   { cwd, branch, action: "undo", backupBranch, expectedLocalOid }
// Sync and undo are ref-only: they never fetch, push, or touch the working tree.
export async function POST(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: unknown;
      branch?: unknown;
      action?: unknown;
      expectedLocalOid?: unknown;
      expectedRemoteOid?: unknown;
      acceptLocalOnly?: unknown;
      backupBranch?: unknown;
    };
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (typeof body.branch !== "string" || !body.branch.trim()) {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;

    if (body.action === "inspect") {
      return NextResponse.json(await inspectBaseRef(body.cwd, body.branch));
    }
    if (body.action === "sync") {
      if (typeof body.expectedLocalOid !== "string" || typeof body.expectedRemoteOid !== "string") {
        return NextResponse.json(
          { error: "expectedLocalOid and expectedRemoteOid are required" },
          { status: 400 },
        );
      }
      const result = await syncBaseRef(body.cwd, {
        branch: body.branch,
        expectedLocalOid: body.expectedLocalOid,
        expectedRemoteOid: body.expectedRemoteOid,
        acceptLocalOnly: body.acceptLocalOnly === true,
      });
      return NextResponse.json(result, { status: result.status === "failed" ? 409 : 200 });
    }
    if (body.action === "undo") {
      if (typeof body.backupBranch !== "string" || typeof body.expectedLocalOid !== "string") {
        return NextResponse.json(
          { error: "backupBranch and expectedLocalOid are required" },
          { status: 400 },
        );
      }
      const result = await undoBaseRefSync(body.cwd, {
        branch: body.branch,
        backupBranch: body.backupBranch,
        expectedLocalOid: body.expectedLocalOid,
      });
      return NextResponse.json(result, { status: result.status === "failed" ? 409 : 200 });
    }
    return NextResponse.json({ error: "action must be inspect, sync or undo" }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
