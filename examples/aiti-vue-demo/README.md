# Gomoku · aiti-devtools demo

English · [简体中文](./README.zh-CN.md)

A 15×15 gomoku board built with Vue 3 + Vite. **aiti-devtools** is injected into the page, so besides playing yourself you can hand the brief on the right to an AI and let it play this page on your behalf.

- Play black and move first, or white and move second (switch at the bottom); the page computer takes the other color and answers automatically.
- Click a cell to move; the last move is marked and a winning line is highlighted; undo and restart sit at the top right.
- **Level 1–9** (top right) sets the computer's strength: 6 is the original heuristic, 7–9 add forced-win/threat rules plus an alpha-beta search, 1–5 are more casual.
- The debugger crosshair (Inspect) in the page corner is the aiti-devtools entry point.

## Languages

The interface ships in English, 简体中文, 繁體中文 and 한국어. The active locale is stored in `pi-locale` (same key and browser-detection rules as the workbench), falls back to the browser language and then to English. Copy lives in `src/i18n/messages/`; every pack must carry the same keys and the same `{placeholder}` names, and `test/i18n.test.mjs` enforces both.

## Run

Requires **Node.js 20+** and a running aiti agent workbench (default `http://127.0.0.1:30141`).

```bash
npm install
npm run dev
```

Open the address printed in the terminal (default <http://localhost:5173>). Point it at another workbench with:

```bash
AITI_AI_URL=http://127.0.0.1:30142 npm run dev   # dev instance
AITI_AI_URL=http://127.0.0.1:20341 npm run dev   # another local instance
```

The dev server registers this page's MCP endpoint with installed agent CLIs (`~/.pi/agent/mcp.json` and friends) at startup, so start the dev server before opening a new workbench session.

## Let an AI play for you

1. Click the **crosshair (Inspect)** in the page corner.
2. Click the brief on the right and confirm sending it (the element payload carries the text and the `pageId`).
3. The AI reads the board and moves; the page computer answers automatically until the game is decided.

Keep the brief short: the Inspect payload caps element text at 512 characters. It states the rules, the layout, who plays which color and who moves first — it never teaches page internals; the AI reads the page itself.

## Layout

- `src/game.js` — pure rules (moves, win detection, undo, computer strength levels), no Vue dependency.
- `src/brief.js` — the AI brief, rendered in the active locale.
- `src/i18n/` — locale registry, translation helper and message packs; mirrors the host app's `lib/i18n/` (locale ids, browser-detection rules, storage key).
- `src/App.vue` — board and interaction; `window.__gomoku` is a minimal internal operation surface and is never mentioned in the brief.
- `test/` — rule, brief and i18n tests (`npm test`).

## Injection details (why `inject: false`)

`@aiti-ai/aiti-devtools-vite` 0.1.x injects the launcher twice in a plain Vite project (SSR fallback middleware + `transformIndexHtml`); the first tag points the AI window at a same-origin cockpit. This demo disables the automatic injection and adds one launcher tag in `vite.config.js`, so the AI window points at `AITI_AI_URL` (default 30141). The plugin still mounts the bridge, MCP endpoints and assets.
