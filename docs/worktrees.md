# Worktrees in Pi Web

Pi Web can show all Git worktrees for one project in the sidebar. Use this when you want to keep separate checkouts for different branches, while keeping the project's sessions grouped together.

## When the Worktree Control Appears

The worktree switcher appears below the project picker when the selected directory is a Git repository root.

It is hidden when:

- The selected directory is not a Git repository.
- The selected directory is inside a repository, but not the repository root.
- Git cannot read the repository's worktree list.

If you are inside a repo subdirectory, open the repository root from the project picker to manage worktrees.

## Switching Worktrees

Use the worktree switcher to choose which checkout Pi Web should use for new work in that project.

Switching worktrees affects:

- New sessions started from the sidebar.
- The file Explorer.
- File mentions inserted from the Explorer.

Existing sessions stay grouped under the same project. Opening an existing session moves the effective working directory back to that session's checkout.

A new session can also pick its checkout right above the message box. While a new chat is still empty, a small bar there shows its project and, at a repository root, its worktree. Choosing another one moves the new chat there, keeping what you have typed, attached images, and the model and reasoning level you picked (a model the other project does not offer goes back to automatic). It offers the same project and worktree menus as the sidebar's Files tab, with `Use default directory` and `Open another project...` for any other folder; only the Files tab removes worktrees. A project's `+` in the sidebar starts the new chat in the worktree you are using for that project (or in the main checkout of another project); use the bar to pick a different one.

The project group's `⋯` menu also offers **Open in new tab**. It opens a new chat in the same directory the group's `+` would use, without switching the original browser tab or copying its conversation or draft. Merely opening the new tab does not create a session or send a prompt.

## Creating a Worktree

Choose `New worktree...` from the worktree menu and enter a branch name. From the bar above an empty new chat, the new chat then moves into the new worktree.

Pi Web creates the checkout at:

```text
<repo>-worktrees/<branch>
```

For example, if the main checkout is:

```text
/Users/alex/Documents/Workspace/pi-web
```

and you create branch `codex/worktree-help`, the worktree is created under:

```text
/Users/alex/Documents/Workspace/pi-web-worktrees/codex-worktree-help
```

`PI_WEB_WORKTREE_BASE_SUFFIX` replaces the `-worktrees` in that path, and it is `-worktrees` when the variable is unset or blank. The same value names a removed worktree's repository, so checkouts made under a value the server no longer has group as a project of their own. Restart after changing it; existing worktrees stay where they are.

A value that starts with `/` puts the folder inside the repository, for a parent folder you want to keep to repositories only:

```bash
PI_WEB_WORKTREE_BASE_SUFFIX=/.worktrees pi-web
```

The worktree above is then `/Users/alex/Documents/Workspace/pi-web/.worktrees/codex-worktree-help`. Git shows `.worktrees/` as untracked in the main checkout until you ignore it, in the repository's `.gitignore`, or in `.git/info/exclude` to keep that to yourself.

If the branch already exists, Pi Web adds a worktree for that branch. If it does not exist, Pi Web creates the branch from the current `HEAD`.

## Removing a Worktree

In the Files tab's worktree menu, use the remove button next to a non-main worktree to remove that checkout.

Removing a worktree does not delete:

- The Git branch.
- Pi Web session history.
- The main checkout.

If the worktree has uncommitted or untracked files, Git refuses the removal. Pi Web then offers a force remove action. Force removal discards the uncommitted files in that checkout, so use it only when you no longer need those changes.

## Merging a Worktree

The `⋯` menu on a non-main worktree row offers **Merge…** and **Merge & clean up…**. Both open a merge card with two selectors: the source worktree (the row you clicked) and the target worktree (the main checkout by default). The preview runs against the target worktree's checked-out branch and refreshes when either side changes:

- **Already merged into the target** — only a cleanup is left.
- **Fast-forward possible** — the target can simply move to the worktree's commits.
- **Clean merge** — both sides have commits; a merge commit is created.
- **Conflicts** — list of the files that would conflict.
- **Cannot merge** — for example the target checkout has uncommitted changes or an unfinished merge.

When a merge is possible you choose **Fast-forward** (only offered when it is possible) or **Merge commit**. Nothing is pushed to a remote.

When the preview is blocked or conflicting, **Always hand the merge to AI** is preselected: the local buttons could not run anyway, so the AI handoff is one click away. Uncheck it to go back to the local options.

When the target checkout has uncommitted changes, the card lists them. Checking a file strikes it through and adds it to the AI prompt as a file you do not need: it is only a note for the AI (which decides whether to restore or delete it), the card itself deletes nothing.

`Merge & clean up…` additionally removes the worktree and deletes its branch with `git branch -d` after a successful merge. A branch that is not fully merged, or a worktree with uncommitted files, is kept and the reason is reported.

### Conflicting merges and AI

On a conflict you can type guidance for an AI and press **Hand to AI**: Pi Web starts a new AI session with a prompt that asks it to run the merge, resolve the conflicts, stage the result and finish the merge commit. The session starts in the current page's cwd by default; the folder selector in the handoff block switches it to the merge target checkout (**Git folder**) or a custom absolute path. The checkbox **Always hand the merge to AI** skips the local attempt entirely and only sends the generated prompt. With **Clean up after the AI merge succeeds** the prompt also allows the session to remove the worktree and branch once the merge is complete and the worktree is clean.

If a merge was started and left in conflict, **Abort merge** restores the target checkout (it only aborts the merge that started from the recorded HEAD).

## Sessions and Worktrees

Pi Web groups sessions by project root, so sessions from the main checkout and linked worktrees appear together.

Each session still remembers the working directory it was created with. That means:

- A session started in a worktree continues to use that worktree path.
- A session started in the main checkout continues to use the main checkout.
- If a worktree has been removed, old sessions from it stay visible under the project so you can still find the history.

## Troubleshooting

**I do not see the worktree switcher.**
Select a Git repository root. A repo subdirectory shows a small hint instead of the switcher; a non-Git directory shows the project picker alone.

**A branch cannot be added as a worktree.**
Git allows a branch to be checked out in only one worktree at a time. Switch to the existing worktree for that branch, or remove it first.

**A removed worktree still shows up in Git.**
Git can keep prunable worktree records after a checkout disappears. Pi Web filters those out of the switcher.

**The Explorer shows a different branch than the open chat.**
The Explorer follows the selected worktree. The chat follows the opened session. Click the session again to move the sidebar back to that session's checkout.
