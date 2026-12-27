import { NextResponse } from "next/server";
import { existsSync } from "fs";
import {
  addWorktree,
  removeWorktree,
  resolveProject,
  WorktreeBranchInUseError,
  isWorktreeDirty,
  worktreeRemovalRequiresForce,
} from "@/lib/worktree";
import { errorMessage } from "@/lib/errors";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { checkCwdAllowed, checkWorktreeRootAllowed, queryWorktrees } from "@/lib/worktree-query";
import {
  isWorktreeHookApproved,
  readWorktreeHooks,
  rememberWorktreeHookApproval,
} from "@/lib/worktree-hooks";
import {
  findActiveProvisioningForPath,
  runArchiveHook,
  startProvisioning,
} from "@/lib/worktree-provisioning";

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

// POST /api/worktrees  body: { cwd, branch, setup?, approvedSetupHash?, rememberApprovals? }
//   setup: "inherit" (default) | "run" | "skip"
// →  { path, branch, provisioning?: { id, state, ... } }
//   409 { code: "branch_in_use" | "branch_worktree_missing", ... } from addWorktree
//   409 { code: "setup_approval_required", setup: { script, hash } }
//   409 { code: "setup_approval_mismatch", setup: { script, hash } }
export async function POST(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: string;
      branch?: string;
      setup?: unknown;
      approvedSetupHash?: unknown;
      rememberApprovals?: unknown;
    };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.branch || typeof body.branch !== "string") {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    if (body.setup !== undefined && body.setup !== "inherit" && body.setup !== "run" && body.setup !== "skip") {
      return NextResponse.json({ error: "setup must be inherit, run or skip" }, { status: 400 });
    }
    if (body.approvedSetupHash !== undefined && typeof body.approvedSetupHash !== "string") {
      return NextResponse.json({ error: "approvedSetupHash must be a string" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    if (!existsSync(body.cwd)) {
      return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
    }
    const rootDenied = await checkWorktreeRootAllowed(body.cwd);
    if (rootDenied) return rootDenied;

    const projectRoot = (await resolveProject(body.cwd)).projectRoot;
    const hooks = await readWorktreeHooks(projectRoot);
    // Absent means skip: an older client (or the branch chip) must keep
    // working when a repository newly gains a setup script. New clients send
    // "inherit" explicitly to use the remembered approval.
    const setupMode = (body.setup ?? "skip") as "inherit" | "run" | "skip";

    let runSetup = false;
    if (hooks.setup && setupMode !== "skip") {
      if (typeof body.approvedSetupHash === "string") {
        if (body.approvedSetupHash !== hooks.setup.hash) {
          return NextResponse.json(
            {
              code: "setup_approval_mismatch",
              error: "The repository setup script changed since it was approved",
              setup: { script: hooks.setup.script, hash: hooks.setup.hash },
            },
            { status: 409 },
          );
        }
        runSetup = true;
      } else if (await isWorktreeHookApproved(projectRoot, "setup", hooks.setup.hash)) {
        runSetup = true;
      } else {
        return NextResponse.json(
          {
            code: "setup_approval_required",
            error: "The repository setup script needs approval",
            setup: { script: hooks.setup.script, hash: hooks.setup.hash },
          },
          { status: 409 },
        );
      }
    }

    const result = await addWorktree(body.cwd, body.branch);
    if (runSetup && hooks.setup && body.rememberApprovals !== false) {
      await rememberWorktreeHookApproval(projectRoot, "setup", hooks.setup.hash);
    }

    const provisioning =
      runSetup || hooks.sharedDirectories.length > 0 || hooks.includePaths.length > 0
        ? startProvisioning({
            repoRoot: projectRoot,
            worktreePath: result.path,
            branch: result.branch,
            setup: runSetup ? hooks.setup : null,
            sharedDirectories: hooks.sharedDirectories,
            includePaths: hooks.includePaths,
          })
        : undefined;
    return NextResponse.json({ ...result, ...(provisioning ? { provisioning } : {}) });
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

// DELETE /api/worktrees  body: { cwd, path, force?, runArchiveHook?, approvedArchiveHash?, rememberApprovals? }
// →  { success: true, archive?: ArchiveHookResult }
//   409 { code: "provisioning_running", id }
//   409 { code: "archive_approval_required" | "archive_approval_mismatch", archive: { script, hash } }
//   409 { code: "archive_hook_failed", exitCode, logTail, logPath, error }
export async function DELETE(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: string;
      path?: string;
      force?: boolean;
      runArchiveHook?: boolean;
      approvedArchiveHash?: string;
      rememberApprovals?: boolean;
    };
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

    const active = findActiveProvisioningForPath(body.path);
    if (active) {
      return NextResponse.json(
        { code: "provisioning_running", error: "A provisioning job is still running for this worktree", id: active.id },
        { status: 409 },
      );
    }

    // Check before the archive script: a dirty worktree cannot be removed
    // without force, and the archive must not run for a removal that will fail.
    if (body.runArchiveHook === true && body.force !== true && await isWorktreeDirty(body.path)) {
      return NextResponse.json(
        { error: "Worktree contains modified or untracked files; use force to delete it", dirty: true },
        { status: 409 },
      );
    }

    let archive: Awaited<ReturnType<typeof runArchiveHook>> | undefined;
    if (body.runArchiveHook === true) {
      const projectRoot = (await resolveProject(body.cwd)).projectRoot;
      const hooks = await readWorktreeHooks(projectRoot);
      if (hooks.archive) {
        let approved = body.approvedArchiveHash === hooks.archive.hash;
        if (body.approvedArchiveHash !== undefined && !approved) {
          return NextResponse.json(
            {
              code: "archive_approval_mismatch",
              error: "The repository archive script changed since it was approved",
              archive: { script: hooks.archive.script, hash: hooks.archive.hash },
            },
            { status: 409 },
          );
        }
        if (!approved) approved = await isWorktreeHookApproved(projectRoot, "archive", hooks.archive.hash);
        if (!approved) {
          return NextResponse.json(
            {
              code: "archive_approval_required",
              error: "The repository archive script needs approval",
              archive: { script: hooks.archive.script, hash: hooks.archive.hash },
            },
            { status: 409 },
          );
        }
        archive = await runArchiveHook({
          repoRoot: projectRoot,
          worktreePath: body.path,
          script: hooks.archive,
        });
        if (archive.ok && body.rememberApprovals !== false) {
          await rememberWorktreeHookApproval(projectRoot, "archive", hooks.archive.hash);
        }
        if (!archive.ok && body.force !== true) {
          return NextResponse.json(
            {
              code: "archive_hook_failed",
              error: archive.error ?? "The archive script failed",
              exitCode: archive.exitCode,
              logTail: archive.logTail,
              logPath: archive.logPath,
            },
            { status: 409 },
          );
        }
      }
    }

    await removeWorktree(body.cwd, body.path, body.force === true);
    return NextResponse.json({ success: true, ...(archive && !archive.ok ? { archive } : {}) });
  } catch (error) {
    const message = errorMessage(error);
    // Git refuses some worktree removals without --force, including worktrees
    // with submodule state. Surface that so the UI can offer confirmation.
    const dirty = worktreeRemovalRequiresForce(message);
    return NextResponse.json({ error: message, dirty }, { status: dirty ? 409 : 400 });
  }
}
