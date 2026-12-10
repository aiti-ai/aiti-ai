# Documentation index

This repository is a fork of [agegr/pi-web](https://github.com/agegr/pi-web) that grew into its own
distribution. Some documents below were written here, some are derived from upstream and kept
current for this fork, and some are upstream documents we do not rewrite. The third column tells
you which is which.

New to the project? Read the [README](../README.md), then
[ARCHITECTURE.md](../ARCHITECTURE.md). Contributing? Read [CONTRIBUTING.md](../CONTRIBUTING.md)
first.

## Status legend

| Status | Meaning |
|---|---|
| **Fork-owned** | Written for this fork; authoritative here; expected to survive upstream merges. |
| **Fork-maintained** | Derived from an upstream document, updated for this fork. Fork changes should stay minimal so upstream merges stay cheap. |
| **Upstream** | Copied from upstream; read it as upstream documentation. We only verify links and file paths, not the described behavior. |

Language: English is authoritative. Fork-owned documents that target end users or contributors
also ship a `zh-CN` counterpart. The `ja` / `ru` documents are upstream translations kept as-is;
they are not extended with new sections. No other languages are added.

## Project-level

| Document | Audience | Status |
|---|---|---|
| [README.md](../README.md) | users | Fork-maintained |
| [docs/README.zh-CN.md](./README.zh-CN.md) | users (Chinese) | Fork-maintained |
| [docs/README.ja.md](./README.ja.md) · [docs/README.ru.md](./README.ru.md) | users | Upstream (light touch: facts corrected, no new sections) |
| [ARCHITECTURE.md](../ARCHITECTURE.md) · [中文](../ARCHITECTURE.zh-CN.md) | contributors | Fork-owned |
| [CONTRIBUTING.md](../CONTRIBUTING.md) · [docs/CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md) | contributors | Fork-maintained |
| [AGENTS.md](../AGENTS.md) | contributors and AI assistants | Fork-maintained |
| [SECURITY.md](../SECURITY.md) | everyone | Fork-maintained |
| [CONTEXT.md](../CONTEXT.md) | contributors (glossary) | Upstream |

## What the fork adds

| Document | Content |
|---|---|
| [docs/fork-divergences.md](./fork-divergences.md) | The authoritative list of intentional differences from upstream, with the code that owns each one. Read before merging upstream or "fixing" fork behavior. |
| [docs/extensions.md](./extensions.md) | The extension system: source tiers, `piWeb` manifest, server/client split, slots and services, data tiers, shared library, reconcile, dev loop, publishing. |
| [docs/release.md](./release.md) | Version scheme, release artifacts, note policy and the CI-only publish chain with the `next` → `latest` promotion. |
| [docker/README.md](../docker/README.md) | Official `core` / `full` images: quick start, ports, volumes, phases, build and publish. Also in [中文](../docker/README.zh-CN.md), [日本語](../docker/README.ja.md), [Русский](../docker/README.ru.md). |
| [docs/docker.md](./docker.md) | Building the application image from this checkout and running it with Compose. |

## User and contributor guides

| Document | Topic | Status |
|---|---|---|
| [docs/i18n.md](./i18n.md) | UI languages, message packages, adding a locale | Fork-maintained |
| [docs/http2.md](./http2.md) | Serving the UI over HTTP/2 | Upstream |
| [docs/terminal.md](./terminal.md) | Terminal, shells and extra keys | Fork-maintained |
| [docs/worktrees.md](./worktrees.md) · [docs/worktrees.zh-CN.md](./worktrees.zh-CN.md) | Git worktrees in the sidebar | Upstream |
| [docs/integrations.md](./integrations.md) | Integration hooks: context menu, session liveness, web cards, host extensions in a pi package | Fork-maintained |
| [docs/docker.md](./docker.md) | Self-built image and Compose example | Fork-maintained |

## Code-area notes

[AGENTS.md](../AGENTS.md) maps each area of the code to one note. Read the note whose files a
change touches before making it.

| Note | Area |
|---|---|
| [docs/agents/sessions.md](./agents/sessions.md) | AgentSession lifecycle, forks, SSE, caches, queues, debug panel |
| [docs/agents/chat-transcript.md](./agents/chat-transcript.md) | Transcript rendering, Markdown, tool cards, streaming |
| [docs/agents/session-sidebar.md](./agents/session-sidebar.md) | Session sidebar, search, new-session bar, `#` mentions |
| [docs/agents/tools.md](./agents/tools.md) | Tool presets, Chat only, codemode, MCP policy |
| [docs/agents/mcp-runtime.md](./agents/mcp-runtime.md) | Per-session MCP host and `/mcp` |
| [docs/agents/mcp-settings.md](./agents/mcp-settings.md) | Settings › MCP reads, writes and undo |
| [docs/agents/mcp-test-sign-in.md](./agents/mcp-test-sign-in.md) | MCP test and OAuth sign-in |
| [docs/agents/mcp-add.md](./agents/mcp-add.md) | MCP add pane and paste importer |
| [docs/agents/models.md](./agents/models.md) | Models, providers, credentials, `enabledModels` |
| [docs/agents/files-and-access.md](./agents/files-and-access.md) | File access boundary, worktrees, editing, uploads |
| [docs/agents/settings-ui.md](./agents/settings-ui.md) | General settings, Plugins and Skills |
| [docs/agents/side-sessions.md](./agents/side-sessions.md) | Side chats |
| [docs/agents/subagents.md](./agents/subagents.md) | Built-in subagents |
| [docs/agents/web-plugins.md](./agents/web-plugins.md) | Web cards for extension tools and commands |
| [docs/agents/client-platform.md](./agents/client-platform.md) | Shortcuts, motion, mobile, terminal, launcher |
| [docs/agents/extensions.md](./agents/extensions.md) | Extension host (`lib/ext/`), slots, capabilities, routes |
| [docs/agents/pi-plugin-web-tier.md](./agents/pi-plugin-web-tier.md) | The pi-plugin web extension tier (maintainer view) |
| [docs/agents/service-manager-selection.md](./agents/service-manager-selection.md) | Windows service manager selection |

Architecture decisions live in [docs/adr/](./adr/). They are upstream records; this fork adds no
new ADRs — fork-level decisions are recorded in [docs/fork-divergences.md](./fork-divergences.md)
and [docs/extensions.md](./extensions.md).

## Packaging trees

| Path | Content |
|---|---|
| `extensions/` | The bundled extension tier (70+ packages). See [docs/extensions.md](./extensions.md). |
| `packages/` | aiti-devtools injection packages (bridge, core, inject, adapters, agent connector) and shared libraries (secret mask/vault, TTS). Each has its own README. |
| `pi-plugins/` | First-party pi plugins wired through pi's `settings.json` package list. Each has its own README. |
| `integrations/` | Out-of-tree front ends: VS Code, browser, OpenClaw, OpenCode, DSH, desktop widget, pi-web desktop, relay worker. Each has its own README. |
| `docker/` | Image definitions (`core` / `full`), entrypoint, deploy/reconcile scripts, smoke and E2E helpers. Start with [docker/README.md](../docker/README.md). |
| `releases/` | Release notes for the last few versions; older notes live in the GitHub/Gitee releases. |

## Maintenance rules

1. **Add every new document to this index** with its status and audience. A document missing here is
   a document nobody finds.
2. **Fork-owned documents are English with a `zh-CN` counterpart** when they target users or
   contributors. Keep both in sync in the same change. Do not add new languages.
3. **Keep upstream-derived edits small.** Large fork-only material belongs in a fork-owned document
   that this index lists, not inside an upstream note.
4. **Counts are canonical in one place.** [docs/extensions.md](./extensions.md) carries the
   machine-checked marker `<!-- bundled-extensions: N -->`; other documents say "70+" instead of a
   number that rots.
5. **No private workspaces, hosts or credentials.** Documents in this repository must not reference
   internal repositories, private registries, RFC1918 addresses, home-directory paths or security
   incident narratives.
6. **`node scripts/check-docs.mjs` runs in CI** and fails on broken relative links, dead repository
   paths in backticks, private-surface patterns and a stale extension count. Run it locally after
   editing documentation.
