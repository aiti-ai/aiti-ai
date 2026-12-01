# @aiti-ai/aiti-toolbox

> One composer button that browses and invokes every capability a session can use — built-in/extension tools, MCP tools, skills, AI-helper help points, the skills registry and app-center actions — with a global search tree over all of them and per-case prompt prefills into the input box (never auto-sent)

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Chat enhancements · Tags: `toolbox` · `tools` · `mcp` · `skills` · `help-points` · `registry` · `app-center` · `composer`

## What it does

One 🧰 button in the composer toolbar (mobile: the bottom action area of the `＋`
sheet) opens a floating panel with six tabs:

| Tab | Contents |
|---|---|
| Tools | Built-in tools (bash/read/edit…) + extension-injected `aiti_*` tools, with status dots (active / inactive / scripts-only) |
| MCP | MCP tools grouped per server; config-known-but-not-connected servers show as off |
| Skills | pi skills (global / project / npm-installed) with "model invocation disabled" marks and install sources |
| Help | Declarative skills aggregated by `aiti-helper`, grouped by owning extension |
| Registry | Two registry sources behind one search box: skills.sh (search + install from any source: GitHub repos, `owner/repo@skill`, npm packages, any URL; per-package manual preview) and the official MCP registry (`registry.modelcontextprotocol.io`, one-click connect for remote servers) |
| Actions | The app center embedded as-is (category chips, icon card grid, toggles view) |

**Global search**: the top search box searches all six tabs at once and renders
one tree (tab → group → entry) where every level carries a matched/total badge.
Hit branches auto-expand; empty branches grey out and collapse but stay visible.

**Invoke actions** compose a prompt and prefill the composer — appended to the
existing draft, never cleared, never sent:

- active tool → `Call bash: `
- inactive tool → `Enable the … tool first, then use it for: `
- skill with model invocation disabled → `Read <SKILL.md path> and do the task it describes: `
- help point → opens the AI Helper dialog with that help point preselected
- registry entry (not installed) → use without installing (`npx -y skills use`),
  install & use, or install directly (global / project scope)
- registry entry (installed) → `Use the <name> skill: `

"Copy name" copies the registered name for reuse elsewhere. The detail pane
shows descriptions, parameter schema tables, SKILL.md bodies (loaded on demand)
and install sources.

## Soft dependencies

Missing `aiti-helper` / `aiti-app-center` only degrades their tabs (an empty
state explains what is missing). Without a live session the Tools/MCP tabs fall
back to the configured built-ins. The floating panel follows the aiti-float
contract (drag / resize / persistence / mobile full-screen) with a centered
fallback when aiti-float is absent. All data comes from existing host APIs and
cross-extension services — this extension has zero server-side logic.

## Enable / disable

Extension manager → Toolbox → "Show the toolbox button" (`toolbox.show`).

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app
extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-toolbox/` and
reload pi-web.

## Build / deploy

```bash
npm install
node tools/build-client.mjs
node tools/deploy.mjs
```

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-toolbox.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-toolbox.html>
- Extension registry: <https://aiti.pw/extensions.html> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
