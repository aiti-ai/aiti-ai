# @aiti-ai/aiti-session-draft

> Floating, dockable pad for the next new session: keep collecting text and screenshots while reading an old session, then send in the background or hand the whole draft to the full new-session page.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Chat enhancements · Tags: `draft` · `new-session` · `composer` · `pad` · `dock`

## What it does

When a fresh composer has content and you open any old session, the draft is parked instead of disappearing. This extension shows that parked draft as a pad you can keep writing in:

- **Paste or drop text and screenshots** (Ctrl+V, the paste button, or drag/drop), or pick images and attachments with the toolbar buttons, while the old session stays open (up to 10 images, 10 MB each). Attachments upload into the project's `.pi-attachments` and come back as @file mentions, like the composer's.
- **Float, dock right, dock left (DockStack) or minimize** to a corner bar; reattach after a refresh. ✕ closes the window (the draft stays parked), – minimizes to the bar.
- **Open pad on New** (on by default, also a feature in ExtMan): the New-session action opens this pad on large screens (small screens always go straight to the normal new-session page); turn it off and New goes to the normal new-session page. Explicit pad opens and every other action are unchanged.
- **Create & stay** (`Ctrl/Cmd+Enter`): the host runs the normal new-session pipeline (preparers, composer gate and hooks, model/tool options, server checks) in the background and clears the draft on success; the pad stays open and empty for the next one.
- **Create & switch** (`Ctrl/Cmd+Shift+Enter`): open the real new-session page and auto-submit the draft there, so the reply is immediately visible.
- **Home**: hand every character and image back to the fresh composer, where every option is editable.
- **Selected content**: sending a selection to "New session" (aiti-msg-smart) also lands in this pad.
- **Workspace + option bar**: the top row is the welcome page's workspace dropdown (dropdown only — no upload-workspace footer and no branch/worktree picker); the bar below embeds the welcome page's own controls for model, reasoning, backend and "survive restarts". Picks persist with the draft and are resolved by the same host rules when the new session is created (an untouched draft still inherits the chat on screen).

The draft is not a copy: it is the host's parked new-session slot (`parked-new:<cwd>`), so crash recovery, the next fresh composer and this pad all read and write the same object.

## Contracts

- Host client service `pi-web.newSessionDraft`: `get / write / add / openAt / clear / subscribe / openFullPage / sendAndSwitch / sendInBackground / getOptions / subscribeOptions / getWorkspaces / subscribeWorkspaces / capabilities`.
- Extension client service `aiti-session-draft.pad`: `add / open / openFor / getState / subscribe` — other extensions (e.g. aiti-msg-smart's "new session" action) route their collected content here.
- Composer surface marker `data-composer-surface="aiti-session-draft"`: aiti-ai-input anchors its suggestion bar and ghost text to the focused pad input.
- Pure client extension: no server hook; sending goes through host services, never around preparers or checks.

## Requirements

- pi-web with the `pi-web.newSessionDraft` client service (this repository's host).
- Optional enhancers: `aiti-float` (drag/resize/dock), `aiti-draft-keeper` (draft slots), `session-manager` (sidebar DockStack), `aiti-ai-input` (inline suggestions).

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-session-draft/` and reload pi-web.

## Development

```bash
npm run build:client   # vite build -> dist/aiti-session-draft.mjs
node tools/deploy.mjs --dev
```

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-session-draft.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-session-draft.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
