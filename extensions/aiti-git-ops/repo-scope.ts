/**
 * aiti-git-ops · repo scope helpers shared by the hook installer and policy
 * surfaces: repo detection, the rule key (git-common-dir parent — worktrees fold
 * into the main repo, plan §6.1) and the repo root. Pure async shims over `git`.
 */
import { execFile } from "node:child_process";
import { dirname, isAbsolute, resolve } from "node:path";

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolveP) => {
    execFile("git", args, { cwd, timeout: 5000, encoding: "utf8" }, (err, stdout) => {
      resolveP(err ? null : String(stdout || "").trim() || null);
    });
  });
}

/** True when cwd is inside a git work tree. */
export async function isRepo(cwd: string): Promise<boolean> {
  if (!cwd) return false;
  return (await git(cwd, ["rev-parse", "--git-dir"])) !== null;
}

/** Repo root (`--show-toplevel`), null outside a repo / in a bare repo. */
export async function repoRootOf(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return root || null;
}

/**
 * Rule key (§6.1): the parent directory of `--git-common-dir`, so a linked
 * worktree and its main repo share one rule file. Falls back to the repo root.
 */
export async function ruleKeyOf(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  const common = await git(cwd, ["rev-parse", "--git-common-dir"]);
  if (common) {
    const abs = isAbsolute(common) ? common : resolve(cwd, common);
    const parent = dirname(abs);
    if (parent && parent !== abs) return parent;
  }
  return repoRootOf(cwd);
}

/** Hooks directory git will actually use (`--git-path hooks`, resolved absolute). */
export async function hooksPathOf(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  const p = await git(cwd, ["rev-parse", "--git-path", "hooks"]);
  if (!p) return null;
  return isAbsolute(p) ? p : resolve(cwd, p);
}

/** Common dir (`--git-common-dir`), resolved absolute; null outside a repo. */
export async function commonDirOf(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  const p = await git(cwd, ["rev-parse", "--git-common-dir"]);
  if (!p) return null;
  return isAbsolute(p) ? p : resolve(cwd, p);
}
