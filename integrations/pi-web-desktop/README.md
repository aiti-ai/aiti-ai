# pi-web-desktop

**pi-web as a desktop app.** A thin wrapper around the
[aiti-desktop-widget](../aiti-desktop-widget) shell (Tauri 2): it resolves the pi-web
instance to load (attaching, or starting one in the background with the machine's Bun
or Node), and opens a **normal application window** — title bar, resizable, in the
taskbar, focusable — with the pi-web brand icon.

```bash
node bin/pi-web-desktop.mjs                 # home window: instances discovered at runtime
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

## Home UI

The home window lists **detected** instances (already running — one click to add
them as entries named `port@workdir`) and the user's own entries, each with
Enter / Stop / Edit / Remove. Adding an instance takes just a **name (optional)
and an address**: a bare port, a loopback URL or a remote URL is resolved
through the identity probe, the root redirect (base path) and the listener
table (work directory); the inferred values fill the form and stay editable.
When the list is empty, a **Start default instance** button brings up the
launcher's own default (port 30141, installing pi-web first when missing), and
a local entry that is not running shows **Start** instead of Enter. The UI is
bilingual (zh/en by browser locale); the runtime-install fallback screen links
to [aiti.pw/guide/install.html](https://aiti.pw/guide/install.html), which
also covers installing pi-web itself. A **Start at login** checkbox in the
header writes or removes the per-user login entry (XDG autostart, macOS
LaunchAgent, Windows Startup script) that starts the local pi-web server in
the background without a window; the CLI exposes the same switch as
`--install-autostart`, `--uninstall-autostart` and `--autostart-status`.

## Command line = the app icon

`/usr/bin/pi-web-desktop` symlinks to the shell binary, and a shell started
with no entry automatically picks up the `app.json` next to its own executable
— so the terminal command runs the same app-launch flow as the menu entry:
window, tray, back button. A bare `--home` launcher run outside a shell (no
`PI_WEB_DESKTOP_UNDER_SHELL` marker) detaches the same shell and ends instead
of serving a headless home; runs spawned by a shell keep serving it. The shell
also accepts stdin control: `{"cmd":"quit"}` exits the way the tray Quit does,
and `--launcher-url` re-injects the back-to-launcher button on stdin
navigations. Whatever way the shell goes down, its launcher child is stopped
with it; a launcher that was orphaned anyway releases the single-instance slot
on the next hand-off, so a stale holder never blanks the app.

## Options

See `--help` for the full list. Everything above is reachable from flags too
(`--profile`, `--serve`, `--install`, `--home`, `--widget-bin`, …).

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
symlinks to the **shell** (see above); the menu entry runs it with `--close-to-tray`
(close hides to the tray, tray Quit stops a server this app started, a second click
shows the open window). `Depends:` asks for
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
by itself. On the pi-web side, the update center shows the desktop row even for
servers the launcher did not start: it probes these same install layouts and
keeps reporting versions and upgrades.

## Tests

```bash
cd integrations/pi-web-desktop
node --test test/*.test.mjs      # also run by gates/check-desktop-launcher.mjs in gate-all
```

No GUI needed (the detached-process test uses a fake pi-web fixture), and the
suite is platform-portable — the same tests pass on linux, windows and macOS
(host-specific cases skip themselves). The shell's own tests live in
`../aiti-desktop-widget` (Xvfb).

## Status

`private: true` was removed: the launcher packs and publishes as
`@aiti-ai/pi-web-desktop` (the widget shell is an optional dependency). Installers
are only a form: the deb carries the shell + this launcher, never Node/Bun or the
pi-web server (the distro's nodejs is a dependency; the machine's pi-web install
is used or installed on first run). See `docs/pi-web-desktop-packaging-plan.md` in
the workspace repo for scope, progress and verification.
