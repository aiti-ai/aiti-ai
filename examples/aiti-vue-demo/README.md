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
AITI_AI_URL=http://127.0.0.1:20341 npm run dev   # workbench on another port
```

The dev server registers this page's MCP endpoint with installed agent CLIs (`~/.pi/agent/mcp.json` and friends) at startup, so start the dev server before opening a new workbench session.

## Expose it in one command (with sign-in)

`service-tunnels` is a dev dependency (`sts` resolves from `node_modules/.bin` inside the npm
scripts). It launches the dev server **and** publishes the port it binds, with the auth gateway
in front by default — and tears the whole child tree down again on Ctrl-C.

**1. Create a user first** — the panel itself asks you to sign in:

```bash
npm run sts:ui       # web admin UI → http://127.0.0.1:4181
```

The admin panel is behind a sign-in gate by default (it can create users and change passwords), so the
first visit redirects to the portal login page. On a fresh install the gateway prints a **break-glass**
account at startup (also in `~/.config/service-tunnels/initial-user.txt`) — use it for this first
sign-in, then open **Users** → add a real user. CLI equivalent:

```bash
npx sts auth user add demo --password 'DemoPass123!' --site default
```

The break-glass account stops working as soon as a real user exists. The panel and the exposed app
share the same user store, but cookies are per-host, so each asks for a sign-in once. Pass
`--auth none` (`npm run sts:ui -- --auth none`) only on a single-user machine.

**2. Expose it:**

| Script | Exposure | URL you get |
|---|---|---|
| `npm run sts` | local vhost **+ sign-in** (`--mode proxy --auth auto`) | <http://5173-auth.st.localhost:4180> |
| `npm run sts:open` | local vhost, **no auth** (`--mode proxy --auth none`) | <http://5173.st.localhost:4180> |
| `npm run sts:public` | public tunnel **+ sign-in** (`--tunnel localtunnel --auth auto`) | `https://<random>.loca.lt`, no account needed |

`sts:ui` itself has **no login** — it binds `127.0.0.1`, rejects foreign `Host` headers (DNS
rebinding) and requires a per-session CSRF token on every POST; the local loopback is the trust
boundary. Never expose that port as-is: put auth in front of it if you need remote access.

Unauthenticated requests are redirected to the portal login (`302 → /portal-<realm>/login`);
the dev server itself stays unreachable without a session. On a brand-new install the portal
also arms a break-glass user (printed at startup, saved to
`~/.config/service-tunnels/initial-user.txt`) that works until the first real user exists.

The port is detected, not hardcoded: if 5173 is taken and Vite moves to 5174, the vhost follows.
Extra flags belong after `--`, e.g. `npm run sts -- --tunnel frpc --auth auto` or
`npm run sts -- --site services` (a separate auth realm with its own user store).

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
