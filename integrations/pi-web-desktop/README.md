# pi-web-desktop

**pi-web as a desktop app.** A thin wrapper around the
[aiti-desktop-widget](../aiti-desktop-widget) shell (Tauri 2): it resolves the pi-web
instance to load (attaching, or starting one in the background with the machine's Bun
or Node), and opens a **normal application window** — title bar, resizable, in the
taskbar, focusable — with the pi-web brand icon.

```bash
node bin/pi-web-desktop.mjs                 # auto: probe dev (127.0.0.1:30142/dev/) then prod (127.0.0.1:20341/)
node bin/pi-web-desktop.mjs --profile dev
node bin/pi-web-desktop.mjs --profile prod
node bin/pi-web-desktop.mjs --url https://pi.example.com:8443/dev/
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
| Instance discovery for the home UI | this wrapper (`--home` scans the machine's own listener table, probes identity on ports owned by pi-web-like processes, picks up base paths from the root redirect, and offers proven instances as one-click suggestions named port@workdir — it never edits `instances.json` on its own) |

## Options

See `--help`. Highlights:

- `--profile dev|prod|auto` (default `auto`) — the dev instance serves under `/dev`, prod
  at the root; overrides via `--dev-url` / `--prod-url` / `--url` (any non-loopback URL
  automatically enables `--allow-remote`).
- `--serve auto|attach|start|stop|restart|status|off` (default `auto`) — `auto`
  attaches to dev/prod when one is up, otherwise starts a local server on
  `--serve-port` (default 30141) and keeps it running after the window closes;
  `attach`/`off` never start anything; `--stop-on-exit` stops the server this run
  started. `stop` exits 1 when there was nothing to stop or it refused.
- Attaching is identity-aware: a port only counts when `api/ping` answers
  `{ ok: true }` (or gives no verdict — cold compile, busy loop, auth); another
  service on the port is refused with an error instead of being loaded into the
  shell (which would hand it the loopback capabilities). The readiness wait for a
  server this launcher started stays TCP-level.
- A desktop-started server gets a filtered environment: the launching shell's
  `PI_WEB_BASE_PATH / PI_WEB_BUILD_BASEPATH / PI_WEB_DEV_DIST / PI_WEB_DIST_DIR /
  TURBOPACK / PORT / PI_WEB_HOSTNAME` are dropped, `NODE_ENV=production`, PATH is
  prefixed with the resolved bun/node, npm/bun global and `~/.local/bin` dirs, and
  under Bun `PI_WEB_NODE_BIN` names a real Node. It always serves the bare root.
- `--runtime auto|bun|node|<binary path>` (default `auto`: Bun when present, else
  Node; a path is what the autostart entry pins) and `--pi-web-cli <path>` /
  `PI_WEB_CLI` choose the server runtime and entry. The entry is searched in
  `PI_WEB_CLI`, the repo checkout, PATH, `~/.local/bin`, npm's and Bun's global dirs.
- **Bun is the preferred runtime whenever it is installed.** The launcher runs the
  package's JS entry (`bun --bun <entry> start`), never the package-manager shim,
  whose `#!/usr/bin/env node` shebang would pin Node — whatever installed pi-web
  (npm or bun). The entry is found behind any shim: a symlink (POSIX npm/bun), or
  the package root the shim was generated from (npm `<prefix>/lib/node_modules` on
  Unix, `<prefix>/node_modules` on Windows; bun `install/global/node_modules`).
  bun and node are looked up in `~/.bun/bin`, `~/.local/bin` and the npm prefix
  even when a desktop/login session's PATH lacks them. Measured on a clean
  container (pi-web 0.22.2-aiti.2, Node 22.23, Bun 1.4.4, warm starts): ready in
  ~3.6 s vs ~6.9 s, ~460 vs ~560 MB resident, equal or better API latency
  (`scripts/docker/piweb-desktop-test/bench-runtime.sh` in the workspace repo).
- `--install auto|never|force` (default `auto`) — when pi-web is missing, install it
  in the background with Bun (`bun install -g --trust @aiti-ai/pi-web@latest`) or
  npm (`npm install -g @aiti-ai/pi-web@latest`, redirected to `--prefix ~/.local`
  when npm's global prefix is not writable); with neither, open
  <https://aiti.pw/guide/install.html>. Failed installs retry with exponential
  backoff (`--install-retry <n|forever>`, default forever); Ctrl-C / SIGTERM
  cancels the loop and the readiness wait. `--install-registry <url>` overrides the
  registry.
- `--close-to-tray` — hide the window on close instead of exiting (forces the shell
  tray; the page tray yields when it sees it). Tray Quit still exits the launcher
  (and with `--stop-on-exit` stops the server it started).
- `--single-instance <bool>` (default `true`) — one window per `--title`: a second
  launch hands its action to the open window (`show`, or `navigate` to a server it
  just started) through a control socket under the state dir and exits 0. The shell
  itself keeps no single-instance policy (widgets run side by side); `false` opens
  another window.
- `--install-autostart` / `--uninstall-autostart` / `--autostart-status` — user-level
  login autostart of the background server (XDG autostart / LaunchAgent / Startup
  script; no admin rights). The entry pins the resolved pi-web entry, runtime binary
  and port and passes `--install never`: a desktop session's PATH is not the
  installing shell's, and a login must never install packages or open a browser tab.
- Launch records are verified before use: a recorded pid counts only while it is
  alive and still runs pi-web/Next; a recycled pid is dropped (start) or left alone
  together with its port (stop), so a stale `servers.json` never blocks a start.
  On Windows the command line comes from `Get-CimInstance Win32_Process` (tasklist
  only knows image names). When `pi-web stop` itself fails or times out (10 s, e.g.
  during a first-start reconcile) the launcher logs why and falls back to a
  verified SIGTERM of the recorded pid.
- Shell requirement: `--close-to-tray` and the single-instance hand-off need
  `aiti-desktop-widget` ≥ 0.3.1 (the `show` / `hide` stdin verbs; `close` keeps the
  control channel open). With an older shell the second launch still exits 0 but
  cannot bring the hidden window back.
- `--wait <sec>` (default 10 attach / 60 start, `0` = probe once) — bounded startup
  readiness wait.
- `--start` — `systemctl start` the matching service first (Linux; needs an explicit
  `--profile`).
- `--tray auto|true|false` — tray ownership (see table above).
- `--persist-geometry false` — opt out; explicit `--x/--y/--display/--center` also skip
  the restore for that run (shell-side rule).
- `--widget-bin <path>` / `AITI_DESKTOP_WIDGET_BIN` — pick the shell binary; default
  order: flag > env > packaged shell (`<package dir>/aiti-desktop-widget`, shipped by
  the deb/rpm/AppImage/tar layouts) > repo-local build (`../aiti-desktop-widget/target/release/`)
  > npm launcher (`@aiti-ai/aiti-desktop-widget`, downloads the release asset).

## Packaging

```bash
cargo build --release --manifest-path ../aiti-desktop-widget/Cargo.toml   # shell binary first
node packaging/build-desktop.mjs                                         # deb (default)
node packaging/build-desktop.mjs --formats deb,rpm,appimage,tar.gz,zip,npm --manifest
node packaging/build-desktop.mjs --platform win32 --formats nsis --shell-bin /path/to/shell.exe
node packaging/build-desktop.mjs --platform darwin --formats dmg --shell-bin /path/to/shell  # dmg needs macOS
```

Every format comes from one staging tree (the installed layout), then
`checksums.txt` and the `desktop.json` update manifest are written next to the
artifacts. Missing tooling (rpmbuild, appimagetool, makensis, hdiutil) skips that
format with an install hint; `--strict` turns the skip into a failure. See
`packaging/README.md` for the artifact contract.

The deb is the thin installer: `/usr/lib/pi-web-desktop/` holds the shell binary,
this launcher (`bin/`, `src/`, `package.json`) and the icon; `/usr/bin/pi-web-desktop`
symlinks to the launcher; the menu entry runs it with `--close-to-tray
--stop-on-exit --single-instance true` (close hides to the tray, tray Quit stops a
server this app started, a second click shows the open window). `Depends:` asks for
`libwebkit2gtk-4.1-0, libgtk-3-0, libayatana-appindicator3-1`; Node/Bun and pi-web
itself are never bundled - the launcher attaches to, starts or first installs pi-web.

## Updates

`--update-check` compares the launcher and shell against the channel manifest
(`https://aiti.pw/desktop.json`, overridable with `--update-manifest` or
`AITI_DESKTOP_MANIFEST_URL`), including the pi-web/desktop compatibility floors.
`--update-stage` downloads the matching asset and verifies its sha256 into
`<state dir>/update/`; `--update-status` / `--update-clear` inspect or drop it;
`--update-apply` runs the package manager for npm/bun global installs and prints
the exact command for deb/rpm/AppImage/NSIS/dmg/repo. Nothing polls or restarts
by itself.

## Tests

```bash
cd integrations/pi-web-desktop
node --test test/*.test.mjs      # also run by gates/check-desktop-launcher.mjs in gate-all
```

No GUI needed (the detached-process test uses a fake pi-web fixture). The shell's own
tests live in `../aiti-desktop-widget` (Xvfb).

## Status

`private: true` was removed: the launcher packs and publishes as
`@aiti-ai/pi-web-desktop` (the widget shell is an optional dependency). Installers
are only a form: the deb carries the shell + this launcher, never Node/Bun or the
pi-web server (the distro's nodejs is a dependency; the machine's pi-web install
is used or installed on first run). See `docs/pi-web-desktop-packaging-plan.md` in
the workspace repo for scope, progress and verification.
