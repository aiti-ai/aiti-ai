# @aiti-ai/aiti-codehub

> Research collaboration hub for pi-web — one meta-model for work items and code
> across **Yunxiao**, **GitHub**, **Gitee**, **GitLab**, **CODING**, **AtomGit | GitCode** and **CNB** (PAT + OAuth), with agent tools
> and a "Get a workspace" clone source.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: R&D collaboration · Tags: `codehub` · `workitem` · `yunxiao` · `github` · `gitee` · `gitlab` · `multi-account` · `agent`

## Install

Experimental extension — currently distributed as source, not yet bundled with a release or published to npm.

Manual install: place this package at `~/.pi/web/extensions/aiti-codehub/`, run `node tools/build-client.mjs`, and reload pi-web.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-codehub.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-codehub.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## What it does

- **Work items surface** — Yunxiao projects/work items and CODING project work items
  (search, filters, detail, comments, custom fields); GitHub / Gitee / GitLab / AtomGit|GitCode /
  CNB / Gitea / Bitbucket issues (repo-scoped, list/detail/comments; Gitea pull requests are
  filtered out of the issue list). The
  work-items window opens as a **floating dialog by default**; it can be docked to the
  right/left panel from the float header.
- **Rich descriptions** — RICHTEXT (sanitized HTML) and Markdown bodies are rendered with
  formatting; images and attachments inside Yunxiao work items are proxied through the
  extension (the PAT never reaches the browser).
- **Repositories surface** — namespaces/groups → repositories → branches → files/commits,
  favorites, clone URLs, merge-request creation (Yunxiao, CODING), and pull requests
  (list/detail/comments/create/merge/close-reopen on GitHub, Gitee, GitLab and Gitea).
- **Pull requests and discussions** — PRs also appear in the work-items list (tagged PR);
  GitHub Discussions get their own repo-workspace tab (list/detail/comment/create).
- **Two independent surfaces** — each docks in the right panel by default and can be
  floated or moved to the left sidebar; "Recent" belongs to the work-items surface and
  "Settings" is shared.
- **Multiple accounts** — a platform can hold several accounts (personal + work + bot).
  The default account keeps the platform id (`github`), extra ones are `github~work`;
  each has an editable alias and its own credentials, favorites, recents and cache.
- **Agent tools** — `aiti_codehub_*` lets the AI query work items, read repos/branches,
  create / update / comment on work items (archive and delete are opt-in, delete only
  where the platform allows it), create a branch from a template, and (opt-in) create merge requests.
- **Workspace integration** — clones run through the `aiti-quickstart` clone engine and
  appear as a "代码托管" source tab in the *Get a workspace* dialog.

## Providers

| Provider | Auth | Work items | Code | Merge request |
|---|---|---|---|---|
| Backlog.md (local) | none: a Markdown store on disk | local tasks (read/write, comments, acceptance criteria) | — | — |
| Yunxiao | PAT + OAuth (DCR + PKCE, zero setup) | projects/work items | groups/repos/branches | create |
| GitHub | PAT + device code (shared OAuth App) + local `gh` CLI | issues + PRs | org/repos/branches | read/write (PR) |
| Gitee | PAT only (this round) | issues + PRs | org/repos/branches | read/write (PR) |
| GitLab | PAT + device code (shared non-confidential app, 17.1+) | issues + MRs | groups/repos/branches | read/write (MR) |
| Jihu GitLab | PAT (fill `https://gitlab.cn` or `https://jihulab.com` as the instance) | issues + MRs | groups/repos/branches | read/write (MR) |
| CODING | PAT (`Authorization: token`, 30 req/s per team) | project work items (iteration, custom fields, comments) | project/repos/branches/files/commits | create |
| AtomGit | GitCode | PAT (either host: `api.atomgit.com` default, `api.gitcode.com` override) | issues | org/repos/branches | read-only |
| CNB | PAT (`Bearer`) | repo issues + comments | group/repos/branches/files/commits | read-only |
| Gitea / Forgejo | PAT + instance URL (Codeberg works as-is) | issues + PRs | repos/branches/files/commits | read/write (PR) |
| Bitbucket Cloud | Atlassian email + API token (HTTP Basic) | issues | workspace/repos/branches/files/commits | read-only |

**Third-party provider plugins**: a provider can also ship as its own extension and register at
runtime through the server service `aiti-codehub.provider` (same `ForgeProvider` shape, see
`providers/_template/README.md`). [`aiti-codehub-joplin`](../aiti-codehub-joplin/) is the reference
implementation: Joplin notebooks/notes/todos as read-only work items via the Web Clipper API.

> **Work-item writes**: every provider supports create / update / comment through the generic
> tools and routes; native archive is Linear only; delete is declared where the platform allows it
> (Gitee / GitLab / Gitea / Bitbucket / Yunxiao / Jira / Azure Boards / YouTrack / CODING).
> AtomGit | GitCode and CNB declare create/update/comment only, and Feishu Project is
> create/comment-only until its update API is verified. Status updates take the platform's
> display name (state-style platforms accept open / closed); unsupported fields are ignored
> by the provider instead of being written somewhere else.

> **CODING is sunsetting**: the standard plan was retired on 2025-09-01, sales stopped
> on 2025-09-30 and the service ends on **2028-09-30**. Tencent points customers at
> **CNB** (supported here as its own provider) as the successor. Keep the adapter
> read-only-friendly and do not build long-term workflows on it.
>
> **Bitbucket Cloud** app passwords were retired on 2025-09-09: configure the Atlassian
> account email plus an **API token** (Basic auth). The global `/2.0/repositories`
> endpoint no longer exists, so repositories are listed per workspace.
>
> **Gitea / Forgejo / Codeberg** need the instance URL (any self-hosted Gitea works; Gogs
> instances connect but only implement a subset). Issues and pull requests share one
> endpoint; both are kept and PRs are tagged in the work-items surface.
>
> **Pull requests in the work-items list**: GitHub and Gitea keep the PRs their issues
> endpoint returns; Gitee and GitLab merge issues + PRs into one list. Merged lists are
> approximate across pages (`hasMore` = either source has more), and PRs also show up in
> the work-item picker (the commit template references the PR number).
>
> **SourceForge** has no public API for issues or code browsing (only project metadata),
> so it is not a provider — clone a SourceForge repository through *Get a workspace*.
>
> CNB tokens are scoped per endpoint: grant `account-profile:r` (profile), `account-engage:r`
> (my repositories), `repo-basic-info:r` (repo metadata/search), `repo-code:r` (branches, files,
> commits) and `issue:r` (issues, comments) at <https://cnb.cool/profile/token>.
>
> GitCode and AtomGit publish *the same* OpenAPI document, so they share one adapter
> (see the factory module under `providers/`) with Gitee; only the host and the organisation
> endpoint differ.

## Multiple accounts

- Settings → left tree: `+` adds an account per platform, the row's gear renames it,
  `×` deletes it (credentials, cache, favorites, recents and pending logins go with it).
- Pickers group accounts by platform (`云效 / 个人云效 / 公司云效`) and stay flat when a
  platform has a single account.
- Account ids are stable — `<platform>` for the default account, `<platform>~<slug>` for
  the rest; only the alias is user-editable. "Set as default" picks the account a
  surface opens with first.
- Agent tools accept an instance id (`github~work`) or `provider` + `account`
  (alias/slug). Templates gain `{account}`; `{provider}` stays the platform label.

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-codehub/`, run `node tools/build-client.mjs`, and reload pi-web.

## Setup

Open the CodeHub settings (toolbar icon → gear, or the extension manager) and pick a
provider tab. PATs are stored server-side in `config/providers/<id>.json` (mode 0600) and
are never echoed by the API.

- **Yunxiao OAuth** needs no app registration: metadata discovery, Dynamic Client
  Registration and PKCE. The callback is a virtual landing page served by the extension
  middleware (not `/api`); it defaults to `http://127.0.0.1:30141` and can be changed in
  settings (`oauthCallbackBase`, e.g. `http://127.0.0.1:30142/dev` for a dev instance).
- **GitHub / GitLab** use the device-code flow with a single shared public app: enter the
  app's Client ID in settings, then log in by entering the displayed code. No secret, no
  callback.
- **Gitee** uses a PAT this round; no OAuth app.
- Self-hosted: GitLab `baseUrl` and GitHub Enterprise `baseUrl` are supported.

## Usage

- Toolbar icon → work-items floating dialog (dockable); right-panel tab "代码库" (and "工作项" once docked).
- Work item detail: copy / write commit box / create branch / fill the current or a new
  session composer (never auto-sent; long bodies go to `.codehub` and come back as an @path) /
  open in browser.
- Repositories: search, favorite, copy clone URL, clone (opens the clone dialog),
  create merge request (Yunxiao).
- "Get a workspace" → "代码托管" tab → provider → repo → branch → destination → clone.

## Agent tools

`aiti_codehub_providers`, `aiti_codehub_workitems`, `aiti_codehub_workitem`,
`aiti_codehub_repos`, `aiti_codehub_branches`, `aiti_codehub_branch_create`,
`aiti_codehub_mr_create`. Write tools are off by default (`tool.*` features) and require
`confirm: true`.

Skills: `codehub-workitems`, `codehub-code`, `codehub-setup`.

## Development

```bash
npm run build:client   # vite → dist/aiti-codehub-client.mjs
npm test               # node --test tests/*.test.mjs
node tools/deploy.mjs  # dev deploy + reload
```

Server code is plain TypeScript loaded by the host (no build step); the client is a
single ESM bundle with React aliased to the host shim.

## Security

- Tokens/secrets: server-only, file mode 0600, redacted from every API response and log.
- OAuth: one-shot `state` (10 min TTL) + PKCE; the landing page is a non-API middleware
  route and exchanges the code via a same-origin POST. Device-code polling is the single
  protocol-mandated exception (stops on success/cancel/expiry).
- Outbound hosts are allow-listed per provider; clone URLs come from the provider API only.
- Each account has its own `providers/<instance>.json` (0600); the config API never
  returns tokens. Rich text is sanitized with DOMPurify; provider data never reaches `innerHTML` unsanitized. Authenticated Yunxiao files go through a server-side proxy (only work-item file endpoints on allow-listed hosts).

## License

MIT
