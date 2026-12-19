import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { addWorktree, removeWorktree, WorktreeBranchInUseError, worktreeRemovalRequiresForce } from "@/lib/worktree";
import { errorMessage } from "@/lib/errors";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { checkCwdAllowed, checkWorktreeRootAllowed, queryWorktrees } from "@/lib/worktree-query";

// GET /api/worktrees?cwd= — kept in query-string form for existing callers; new code must use POST /api/worktrees/query (cwd goes in the JSON body, never in the URL/access logs).
// →  { projectRoot, projectKey, isGit, isTopLevel, currentWorktreePath, worktrees, removedWorktree? }
export async function GET(req: Request) {
  try {
    const cwd = new URL(req.url).searchParams.get("cwd");
    if (!cwd) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    // A removed worktree's folder is gone, so the existing-path check below
    // would refuse it as outside the roots: answer the typed refusal instead,
    // for a path the roots allow by name, so a new session leaves it (#1875).
    if (!existsSync(cwd) && isFilePathAllowed(cwd, await getAllowedFileRoots())) {
      return NextResponse.json(cwdMissingBody(cwd), { status: 400 });
    }
    const denied = await checkCwdAllowed(cwd);
    if (denied) return denied;

    return await queryWorktrees(cwd);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/worktrees  body: { cwd, branch }  →  { path, branch }
//   409 { code: "branch_in_use", branch, worktreePath } when another worktree has the branch,
//   code "branch_worktree_missing" when that worktree's folder is gone (git worktree prune clears it)
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; branch?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.branch || typeof body.branch !== "string") {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    if (!existsSync(body.cwd)) {
      return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
    }
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    const result = await addWorktree(body.cwd, body.branch);
    return NextResponse.json(result);
  } catch (error) {
    const message = errorMessage(error);
    if (error instanceof WorktreeBranchInUseError) {
      return NextResponse.json(
        {
          error: message,
          code: error.missing ? "branch_worktree_missing" : "branch_in_use",
          branch: error.branch,
          worktreePath: error.worktreePath,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

// DELETE /api/worktrees  body: { cwd, path, force? }
export async function DELETE(req: Request) {
  try {
    const body = await req.json() as { cwd?: string; path?: string; force?: boolean };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.path || typeof body.path !== "string") {
      return NextResponse.json({ error: "path is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    await removeWorktree(body.cwd, body.path, body.force === true);
    return NextResponse.json({ success: true });
  } catch (error) {
    const message = errorMessage(error);
    // Git refuses some worktree removals without --force, including worktrees
    // with submodule state. Surface that so the UI can offer confirmation.
    const dirty = worktreeRemovalRequiresForce(message);
    return NextResponse.json({ error: message, dirty }, { status: dirty ? 409 : 400 });
  }
}
