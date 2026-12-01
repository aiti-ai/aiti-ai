# pi-web-desktop

**pi-web as a desktop app.** A thin wrapper around the
[aiti-desktop-widget](../aiti-desktop-widget) shell (Tauri 2): it resolves the pi-web
instance to load, waits for it, and opens a **normal application window** — title bar,
resizable, in the taskbar, focusable — with the pi-web brand icon.

```bash
node bin/pi-web-desktop.mjs                 # auto: probe dev (127.0.0.1:30142/dev/) then prod (127.0.0.1:20341/)
node bin/pi-web-desktop.mjs --profile dev
node bin/pi-web-desktop.mjs --profile prod
node bin/pi-web-desktop.mjs --url https://pi.example.com:57442/dev/
```

The wrapper owns **assembly only**; everything else lives in the right layer:

| Concern | Owner |
|---|---|
| Window frame/size/focus/taskbar | shell (`--decorations true …` app preset) |
| Window/taskbar/tray icon | shell `--icon` (bundled `assets/icon-512.png`) |
| Geometry persistence | shell `--persist-geometry true` (state keyed by window title) |
| Tray on **loopback** targets | **pi-web page** (`lib/widget-tray.ts` detects `window.__TAURI__`, builds TrayIcon + Show/Hide/Quit) |
| Tray on **remote** targets | shell `--tray true` (generic Show/Hide/Quit) |
| Profile probing / waiting / systemd start | this wrapper |

## Options

See `--help`. Highlights:

- `--profile dev|prod|auto` (default `auto`) — the dev instance serves under `/dev`, prod
  at the root; overrides via `--dev-url` / `--prod-url` / `--url` (any non-loopback URL
  automatically enables `--allow-remote`).
- `--wait <sec>` (default 10, `0` = probe once) — bounded startup readiness wait (TCP
  probe: a listening port counts as up even while a cold dev compile is still building
  the first page).
- `--start` — `systemctl start` the matching service first (Linux; needs an explicit
  `--profile`).
- `--tray auto|true|false` — tray ownership (see table above).
- `--persist-geometry false` — opt out; explicit `--x/--y/--display/--center` also skip
  the restore for that run (shell-side rule).
- `--widget-bin <path>` / `AITI_DESKTOP_WIDGET_BIN` — pick the shell binary; default
  order: flag > env > repo-local build (`../aiti-desktop-widget/target/release/`) >
  npm launcher (`@aiti-ai/aiti-desktop-widget`, downloads the release asset).

## Tests

```bash
cd integrations/pi-web-desktop
node --test test/profiles.test.mjs test/args.test.mjs test/cli.test.mjs test/widget-bin.test.mjs
```

No GUI needed. The shell's own tests live in `../aiti-desktop-widget`.

## Status

`private: true` for now — not part of the npm release train. See the plan doc
(`aiti-dev/docs/pi-web-desktop-widget-shell-plan.md`) for scope and packaging status.
