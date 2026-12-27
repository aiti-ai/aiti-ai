import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { resolveProject } from "@/lib/worktree";
import { checkCwdAllowed } from "@/lib/worktree-query";
import {
  isWorktreeHookApproved,
  readWorktreeHooks,
  revokeWorktreeHookApprovals,
  type WorktreeHookKind,
} from "@/lib/worktree-hooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/worktrees/hooks  body: { cwd, revoke?: "setup" | "archive" | "all" }
// → { projectRoot, config, approved, warnings }
// Reads the primary checkout's aiti.yaml / .worktreeinclude; never writes to the repository.
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; revoke?: unknown };
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;

    let revoke: WorktreeHookKind | "all" | undefined;
    if (body.revoke !== undefined) {
      if (body.revoke !== "setup" && body.revoke !== "archive" && body.revoke !== "all") {
        return NextResponse.json({ error: "revoke must be setup, archive or all" }, { status: 400 });
      }
      revoke = body.revoke;
    }

    const projectRoot = (await resolveProject(body.cwd)).projectRoot;
    if (revoke) await revokeWorktreeHookApprovals(projectRoot, revoke);

    const config = await readWorktreeHooks(projectRoot);
    const approved = {
      setup: config.setup ? await isWorktreeHookApproved(projectRoot, "setup", config.setup.hash) : false,
      archive: config.archive ? await isWorktreeHookApproved(projectRoot, "archive", config.archive.hash) : false,
    };
    return NextResponse.json({
      projectRoot,
      config: {
        setup: config.setup,
        archive: config.archive,
        sharedDirectories: config.sharedDirectories,
        includePaths: config.includePaths,
        startupPolicy: config.startupPolicy,
      },
      approved,
      warnings: config.warnings,
    });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
