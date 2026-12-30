# @aiti-ai/aiti-ui-env

> Environment allocator for UI debugging on headless background servers — a 4-state mode arbiter decides whether newly launched MCP/apps land on a real desktop or an Xvfb headless virtual display (Xvfb+openbox+picom+AT-SPI virtual display + VNC-on-web + RDP-on-web), service-ized on Linux/Windows/macOS; the VNC password is authenticated by the VNC server itself (the bridge is pure passthrough)

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Debugging · Tags: `headless` · `xvfb` · `vnc` · `rdp` · `atspi` · `audio` · `pipewire` · `pulseaudio` · `display` · `virtual-desktop` · `noVNC` · `vnc-password`

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-ui-env/` and reload pi-web.

Service-ize for persistent headless displays (Linux):

```bash
cd scripts/linux && ./setup-linux.sh && ./install-service.sh
```

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-ui-env.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-ui-env.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## Audio session (Linux, default on)

GUI apps started through `resolve` / `run` / the headless virtual display inherit the user's
PipeWire/Pulse session even when pi-web itself was launched by systemd or SSH:

- `PULSE_SERVER=unix:/run/user/<uid>/pulse/native`
- `PIPEWIRE_RUNTIME_DIR=/run/user/<uid>`

The values are discovered from the current uid and only added when the sockets exist;
an explicit parent value wins. Agent bash sessions also get the hydrated process env at
extension startup. Toggle **音频输出（Linux PipeWire/Pulse）** in ExtMan → aiti-ui-env →
Features; it is **on by default**. Turning it off leaves audio environment variables untouched.

## ARGB compositor (2026-11-21)

The Linux virtual display starts **picom** after the WM (falls back to compton/xcompmgr). This is required for transparent Tauri/GTK caption windows.

- Bare startup (`ensureHeadless` / `setup-linux.sh --bare`) starts it idempotently per `DISPLAY=:N`.
- systemd installs `ui-env-compositor.service` and pulls it into the target; ExecStart picks picom → compton → xcompmgr.
- The dependency checker/installer includes `picom`.
- `stopHeadless` also kills the compositor on that display.

## Multiple virtual displays (Linux)

Linux can run several independent Xvfb screens at once. The default screen keeps the existing
behavior; extra screens come from a pool (`UI_ENV_DISPLAY_POOL`, default `200-207`, at most
`UI_ENV_MAX_DISPLAYS` = 4) and each gets its own VNC instance on random ports.

- **Panel**: the “Virtual displays” tree lists every screen (default first), its VNC ports,
  and can start, open VNC or stop each child; no separate pool card.
- **CLI**: `ui-env displays`, `eval "$(ui-env env --display 200)"`, `ui-env run --display 200 -- <cmd>`.
- **One process, one screen** (MCP / tests): `~/.pi/bin/ui-env-wrap --display auto -- <cmd>`.
  It prefers a fresh display for the child, starts VNC and forwards stdio. Displays are not
  exclusive; when the pool is full it shares a running screen. Without `--keep`, a screen the
  wrapper created stops on exit. Use `--keep` to leave it running for inspection.
- **Per-session picker**: on a Linux pi-web instance, the composer toolbar gets a screen button.
  On desktop and in the mobile sheet grid it is icon-only (the host renders the
  "Session display" label under it).
  Its color means auto (slate), the real system desktop (green) or a virtual display (indigo).
  Choices are Follow default, System desktop (the real `:1`/Wayland session) and each virtual screen.
  The choice is stored per session; the host injects `DISPLAY`/`XAUTHORITY`/`DBUS_SESSION_BUS_ADDRESS`/
  `XDG_RUNTIME_DIR` into that session's future bash commands and stdio MCP servers. Pi
  subprocess/detached sessions read the binding when they are (re)spawned, so a change there
  takes effect after a session restart. Windows and macOS hide the desktop section (no pool;
  their single system desktop stays in use), while the browser section below remains available.

Example MCP entry (generate it with `ui-env mcp-json --name chrome-devtools --display auto`):

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "node",
      "args": ["/home/<user>/.pi/bin/ui-env-wrap", "--display", "auto", "--label", "chrome-devtools",
               "--", "npx", "-y", "chrome-devtools-mcp@latest", "--isolated"]
    }
  }
}
```

Multi-display is Linux/X11 only. On Windows/macOS the pool APIs return `supported: false` and the
desktop section of the session picker is not rendered (the browser section works on every platform).

## Session environment: desktop + browser

- The composer toolbar's **Session environment** button combines desktop selection and browser
  selection: the desktop section keeps the multi-display picker (Linux), the browser section works
  on every platform.
- Browser resolution priority: per-session choice > global default > startup environment
  (`AITI_BROWSER` / `AITI_BROWSER_EXECUTABLE`) > auto detection (system Edge → Chrome → Chromium →
  Playwright's bundled Chromium).
- **Custom / download browsers** dialog: set the global default; lists installed system browsers
  (Edge, Chrome, Chromium, Brave, Vivaldi, Opera, Firefox) with detected versions and the Playwright
  cache Chromium/Firefox; shows each required version and compatibility warnings (system
  Chromium-family must be ≥ 120; Playwright MCP pins patched Firefox builds); user-triggered
  downloads/upgrades of Chromium/Firefox (installed into the Playwright cache, adaptive official
  CDN ↔ npmmirror source, progress over the event bus, cancelable); add or edit custom browsers with
  a directory/file picker (`browsers/browse-fs`), automatic type/version detection
  (`browsers/inspect`, up to 5s probe), and editable label/family/version fields (`PUT
  /api/browser-settings/custom`); Edge/Chrome are only detected from the system with official
  download/upgrade links when missing or too old.
- **Browser window toggle (headed / debug)**: global default + per-session override in the
  browser dialog (default headless). Emits `AITI_BROWSER_HEADLESS=1|0` and
  `PLAYWRIGHT_MCP_HEADLESS=true|false` to bash / stdio MCP / external agent CLIs / `ppt-deck` /
  `video-studio`; video scenes with an explicit `target.headless` keep their own value, and a VNC
  display always forces headed. Without a saved global preference, startup
  `AITI_BROWSER_HEADLESS=0` or `PLAYWRIGHT_MCP_HEADLESS=false` also enables headed mode (requires
  a desktop or the aiti-ui-env virtual display / VNC on Linux).
- Applies to: local pi sessions' bash / stdio MCP (`PLAYWRIGHT_MCP_BROWSER` /
  `PLAYWRIGHT_MCP_EXECUTABLE_PATH`, `PLAYWRIGHT_MCP_HEADLESS`), external agent CLIs' global default, `aiti-video-studio`
  (job-level browser), `aiti-ppt` / `ppt-deck`. Already-connected MCP servers and running browsers
  are not migrated; changes apply to the next session / reconnect.
- No startup probing or pre-download: a missing browser fails with guidance, and the user picks or
  downloads one explicitly in the dialog.

## License

MIT

