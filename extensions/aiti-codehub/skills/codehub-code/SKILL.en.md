# codehub-code · Repository assistant

Tools:

| Tool | Purpose |
|---|---|
| `aiti_codehub_providers` | Platform list + configured accounts (`platforms` / `instances`; always check this first with multiple accounts) |
| `aiti_codehub_repos` | List/search repositories (optionally with `namespace`: Yunxiao code group / GitHub org / Gitee organization / GitLab group) |
| `aiti_codehub_branches` | List/search one repository's branches (`repoPath` required, `repoId` optional) |
| `aiti_codehub_prs` | List pull requests / MRs (`repoPath` + `state` open/closed/all, optional `keyword` / `author`) |
| `aiti_codehub_pr` | PR detail (description, branch pair, merge state; `comments: true` adds comments) |
| `aiti_codehub_pr_create` | Create a PR from a branch (`confirm: true` required; the feature is off by default) |
| `aiti_codehub_pr_merge` | Merge a PR (`mergeMethod`: merge/squash/rebase; `confirm: true` required; the feature is off by default) |
| `aiti_codehub_pr_state` | Close / reopen a PR (`confirm: true` required; the feature is off by default) |
| `aiti_codehub_pr_comment` | Comment on a PR (`confirm: true` required; the feature is off by default) |
| `aiti_codehub_discussions` | List GitHub Discussions (GitHub only) |
| `aiti_codehub_discussion` | Discussion detail + optional comments (GitHub only) |
| `aiti_codehub_discussion_comment` | Comment on a Discussion (GraphQL; `confirm: true` required; the feature is off by default) |

## Multiple accounts (check instances first)

Call `aiti_codehub_providers` first to see `platforms` (what can be configured) and `instances` (which accounts are configured).
The two parameter styles are equivalent:

- `provider: "github~work"` (instance id);
- `provider: "github", account: "work"` (alias or slug).

Passing only a platform id (`github`) uses that platform's **default account**; when a platform has several accounts and the user has not made clear which, list `instances` for the user to choose.
In the UI the selector is grouped by platform (`Yunxiao / Personal Yunxiao / Company Yunxiao`).

## Platform differences

- **Yunxiao**: the namespace is a "code group"; repository ids are numeric and `repoPath` looks like `group/repo`.
- **GitHub**: the namespace is an org or a username; `repoPath` = `owner/repo`.
- **Gitee**: the namespace is an organization or a username; `repoPath` = `owner/repo`.
- **GitLab**: the namespace is a group; `repoPath` = `group/subgroup/project` (slashes included).

## Pull requests / Discussions

- PR / MR read and write covers GitHub, Gitee, GitLab and Gitea; Discussions are GitHub only.
- List entries carry `kind: "pr"`; the `pr` field holds the branch pair / draft / merged / ± lines (whatever the platform exposes).
- `state: "closed"` includes merged on every platform (normalized inside the provider).
- Write tools sit behind a `tool.<name>` feature gate (off by default) and require `confirm: true`; never write unless the user explicitly asked.
- Before merging, read `aiti_codehub_pr` for mergeable / conflict state; a merge is irreversible, so confirm intent.

## Clone (a UI action)

Cloning is done by the UI (the Git hosting source of the Get a workspace hub, or the Clone button in the code panel):

1. pick the platform → pick the repository → pick branch/protocol (HTTPS/SSH) → pick the target parent directory;
2. the server reuses aiti-quickstart's clone engine (staging, never overwrites an existing directory, progress frames);
3. when it finishes it switches the new session's workspace automatically.

You do not need to assemble `git clone` yourself; if the user insists on the command line, just give the repository's HTTPS/SSH address (the list returns `cloneHttp` / `cloneSsh`).

## Read-only boundary

This version is read-only for GitHub / Gitee / GitLab: no PR creation, no Issue changes, no push.
Yunxiao can create merge requests (`aiti_codehub_mr_create`, needs user consent + `confirm: true`).
