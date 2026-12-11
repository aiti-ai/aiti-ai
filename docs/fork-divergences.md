# Fork divergences

This page is the authoritative list of behavior that intentionally differs from upstream
[agegr/pi-web](https://github.com/agegr/pi-web). Read it before merging upstream, before
"fixing" something that looks wrong compared with upstream, and before adding a feature that
touches one of these areas.

If a difference is not listed here, treat it as a bug or as an undocumented change and investigate.
The guard tests in `scripts/check-upstream-merge.mjs` and the pinned component tests
(`AppShell.topbar-dedup`, `ChatInput.composer-shrink-chain`, `ChatInput.mobile-send`) protect the
areas that have regressed after past merges.

## 1. Distribution and packaging

| Divergence | Where |
|---|---|
| The npm package is `@aiti-ai/pi-web`, not upstream's package name. The UI is branded AITI Web; identities are centralized in `package.json` and `app/`. | `package.json`, `app/layout.tsx` |
| A bundled extension tier ships inside the npm package: 70+ packages under `extensions/` load on first start, no per-extension installs. Upstream has web plugins and cards, not this tier. | `extensions/`, [docs/extensions.md](./extensions.md) |
| The frozen in-repo `demo/` is gone. The live demo is a separate repository, and upstream's `demo/` directory must be dropped again on every upstream merge. | `AGENTS.md` (Architecture) |
| Docker images come in `core` and `full` variants built from `docker/Dockerfile.core` / `Dockerfile.full`, with an entrypoint that starts pi-web, the bridge, GUI/VNC, ASR and the terminal in phases. Upstream's root `Dockerfile` remains for a minimal self-built image. | `docker/`, [docker/README.md](../docker/README.md) |

## 2. Versioning and releases

- Versions are `X.Y.Z-aiti.N`: `X.Y.Z` is the upstream core version the build is based on and `N`
  counts fork rebuilds. Ordering is dpkg-style, not strict semver; bare `X.Y.Z` is rejected by
  `scripts/release-tag.mjs`.
- Release notes are written and user-confirmed **before** the version bump, and carry bilingual
  Highlights (`### 中文` + `### English`). `scripts/release-tag.mjs` refuses to tag without the
  confirmation marker.
- Publishing is CI-only and staged: npm goes out under the `next` dist-tag, Docker images are
  pushed without `latest`, GitHub Releases are created with `--latest=false`; a final
  `promote-release.yml` run moves `latest` for npm, Docker and the GitHub Release. Upstream
  publishes straight to `latest`.
- The public release notes never describe security incidents, leaked hosts, withdrawn builds or
  vulnerability details. See [docs/release.md](./release.md).

## 3. Extension runtime

The extension host (`lib/ext/`) is a fork addition; upstream has no equivalent runtime.

| Divergence | Where |
|---|---|
| Extensions load from several tiers — user, extra roots, dev, pi-plugin and bundled — with version-first arbitration and root priority `user > extra > dev > pi-plugin > bundled`. | `lib/ext/registry.ts`, `lib/ext/data-dir.ts` |
| Extensions declare themselves in `package.json` under `piWeb` (`protocol`, `extensions`), which replaces the older `aitiExtProtocol` field (still accepted as a fallback). | `lib/ext/pi-web-manifest.ts`, `lib/ext/protocol.ts` |
| The client side renders host slots declared through `ctx.registerItems(...)`; extensions can replace built-in surfaces through `ui.provides` (`session-delete`, `session-agent-source`, `queue-panel`). | `lib/ext/types.ts`, `components/ExtSlots.tsx` |
| Server extensions get three data tiers — `ctx.configDir`, `ctx.stateDir`, `ctx.cacheDir`. `ctx.dataDir` is removed and throws. | `lib/ext/types.ts`, [docs/extensions.md](./extensions.md) |
| `extensions/_shared/` is the source of the `@aiti-ai/ext-shared` npm package. First boot reconciles the union of extension dependencies into `<webRoot>/node_modules` and links it into `extensions/`. | `extensions/_shared/`, `bin/bundled-extensions-reconcile.js` |
| Web extensions declared by installed pi packages form the pi-plugin tier (`piWeb` manifest, read-only discovery, no installs). | `lib/ext/pi-plugin-tier.ts`, [docs/agents/pi-plugin-web-tier.md](./agents/pi-plugin-web-tier.md) |

## 4. UI surfaces owned by the fork

| Divergence | Owner |
|---|---|
| Custom-drawn top bar and mobile toolbar; the deduplicated topbar and the mobile leading action are fork behavior (guard pins). | `components/AppShell.tsx` |
| Mobile composer v4: shrink chain, WeChat-style send behavior, mobile keyboard handling (guard pins). | `components/ChatInput.tsx` |
| Session management is largely taken over by the `session-manager` extension: kanban, tags, archives, full-text search, fork tooling, and the archive-then-delete flow via `ui.provides: session-delete`. The sidebar hides built-in controls once the capability is declared. | `extensions/session-manager/` |
| Sidebar dock blocks are a shared contract: `SidebarContentDock` plus the `aiti-float` dock-stack service, with collapse state persisted per browser and synced to the server. | `extensions/session-manager/`, `extensions/aiti-float/` |
| Composer drafts, queue editing and prompt history are extensions (`aiti-draft-keeper` owns the composer contract v2, `queue-keeper` the queue panel), not core. | `extensions/aiti-draft-keeper/`, `extensions/aiti-queue-keeper/` |
| Provider display names and ordering are fork data, not upstream labels. | `lib/provider-listing*.ts`, `extensions/aiti-model-wizard/` |
| Dialogs rendered by extensions follow the float contract (`data-ext-float`), and the corner button cluster (`data-ext-corner-group`) is injected by the framework. | `extensions/aiti-float/`, `extensions/aiti-helper/` |
| Tool card roots carry `data-tool-call`, and their header preview text is clickable through aiti-msg-smart: body/header clicks include the call's file/command in file recognition and open the quote popover. | `components/MessageView.tsx`, `extensions/aiti-msg-smart/` |

## 5. Agents, models and sessions

- Multi-agent backends: Claude Code, Codex, Cursor, CodeBuddy, Qoder, ZCode, OpenCode, Kimi,
  Gemini, Copilot, iFlow and others, through CLI and ACP drivers, plus a custom-agent registry
  (`extensions/aiti-*-agent/`, `aiti-acp-agent`, `aiti-custom-agent`).
- Sub-agent fleets and a unified login/credential surface are extensions
  (`extensions/aiti-subagents/`, `aiti-agent-manager/`).
- Restart recovery for interrupted sessions is a fork capability (`extensions/aiti-recovery/`).
- Session usage, provider quota and balance reporting are extensions
  (`aiti-ai-usage`, `aiti-provider-usage`, `aiti-ai-schedule`).
- The `pi-models-combo` plugin adds model aggregation and multi-key rotation; it is provisioned
  by `pi-plugins.manifest.json`, not by upstream.

## 6. Page injection, bridge and IDE integration

- `packages/aiti-devtools-*` provide the page-injected debugging layer: a FAB/HUD, an
  eight-domain CDP-like command set, the Inspector and an MCP bridge. The browser extension,
  VS Code extension, OpenClaw, OpenCode and DSH front ends live in `integrations/`.
- The standalone bridge (`packages/aiti-bridge`) and the pi connector (`packages/aiti-devtools-pi`)
  let any MCP client reach a page. Upstream has neither.

## 7. Operations and platform

| Divergence | Owner |
|---|---|
| Event bus: page/session events go through `aiti-event-bus` topics with server-side filtering and a load-priority guarantee. No fallback SSE is allowed. | `extensions/aiti-event-bus/` |
| Service tunnels: port discovery, virtual-host proxying, tunnels, auth/TOTP and self-exposure. | `extensions/service-tunnels/` |
| Config versioning and crash self-check, backups and updates are extensions. | `aiti-configs`, `aiti-backup`, `aiti-updater` |
| VNC UI environments, mail, IM channels and the document center are extensions. | `aiti-ui-env`, `aiti-mail`, `aiti-channels`, `aiti-doc-center` |

## 8. What stays upstream

- The pi engine, its session JSONL format, configuration files and credentials are shared with
  the pi CLI. Extensions written for the CLI must behave the same here; fix display problems in
  the web client instead of adding pi-web-only fields (the only exception is the web-card
  protocol, [ADR 0008](./adr/0008-web-plugins.md)).
- ADRs `0001`–`0009` are upstream records. Fork-level decisions live in this document and in
  [docs/extensions.md](./extensions.md).
- The `docs/agents/` notes are upstream code-area notes with fork patches. When upstream and a
  note disagree, the code and this page win; update the note rather than preserving stale text.
