import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { findCurrentWorktreePath, isWorktreeRoot, listWorktrees, resolveProject } from "@/lib/worktree";
import { allowFileRoot, getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "@/lib/file-access";
import { projectIdentityKey } from "@/lib/project-identity";

/** Same gate as /api/files: only session cwds / project roots / explicitly
 *  allowed dirs may be inspected or mutated through this endpoint. */
export async function checkCwdAllowed(cwd: string): Promise<NextResponse | null> {
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots) || !isExistingFilePathAllowed(cwd, allowedRoots)) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  return null;
}

/**
 * Worktree mutations belong to a repository or worktree root, not a
 * subdirectory inside a repository: otherwise a subdirectory workspace could
 * create (and auto-allow) or delete worktrees of its enclosing repository.
 */
export async function checkWorktreeRootAllowed(cwd: string): Promise<NextResponse | null> {
  if (await isWorktreeRoot(cwd) === false) {
    return NextResponse.json(
      { error: "Worktrees can only be managed from a repository or worktree root" },
      { status: 403 },
    );
  }
  return null;
}

/** True when `repoRoot`'s worktree list answers and `cwd` is none of its checkouts. */
async function isRemovedFrom(repoRoot: string, cwd: string): Promise<boolean> {
  try {
    return findCurrentWorktreePath(await listWorktrees(repoRoot), cwd) === null;
  } catch {
    return false;
  }
}

/** Shared query body for GET /api/worktrees?cwd= and POST /api/worktrees/query.
 *  →  { projectRoot, projectKey, isGit, isTopLevel, currentWorktreePath, worktrees, removedWorktree? } */
export async function queryWorktrees(cwd: string): Promise<NextResponse> {
  const project = await resolveProject(cwd);
  let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
  let currentWorktreePath: string | null = null;
  let isGit = true;
  let removedWorktree = false;
  try {
    // For a removed-worktree cwd (session of a deleted worktree), fall back
    // to the inferred project root so the switcher still shows the project.
    worktrees = await listWorktrees(existsSync(cwd) ? cwd : project.projectRoot);
    currentWorktreePath = findCurrentWorktreePath(worktrees, cwd);
  } catch {
    isGit = false;
    // Upstream #1875/#1925: git refusing a folder resolveProject() takes for a linked
    // worktree may mean one removed with its folder still standing (an interrupted
    // removal, or something that recreated it), no place for a new session just as
    // when the folder is gone. Only the repository can say so: a live worktree fails
    // here too (a timeout, ownership).
    removedWorktree = project.isWorktree && await isRemovedFrom(project.projectRoot, cwd);
  }
  if (project.isTopLevel && currentWorktreePath !== null) {
    // Every listed path is a git-verified worktree of this project; allow the
    // file explorer to browse them even before they have any session (the
    // in-memory allowlist from addWorktree does not survive server restarts).
    for (const w of worktrees) allowFileRoot(w.path);
  } else {
    // A subdirectory keeps its own project root and file allow-list boundary:
    // keep `isGit` for the sidebar's disabled "Open repo root" guide, but do
    // not expose or grant file access to the enclosing repo or its worktrees.
    worktrees = [];
    currentWorktreePath = null;
  }
  return NextResponse.json({
    projectRoot: project.projectRoot,
    projectKey: projectIdentityKey(project.projectRoot),
    isGit,
    isTopLevel: project.isTopLevel,
    currentWorktreePath,
    worktrees,
    ...(removedWorktree ? { removedWorktree: true } : {}),
  });
}
