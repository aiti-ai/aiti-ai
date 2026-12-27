# pi-web-desktop packaging

One staging tree (the installed layout), many containers. The package is thin:
the Tauri shell binary + the Node launcher + `app.json` + icons/menu entry -
never Node/Bun or the pi-web server.

## Usage

```bash
# the shell binary first (or pass --shell-bin)
cargo build --release --manifest-path ../aiti-desktop-widget/Cargo.toml

node packaging/build-desktop.mjs                       # deb (default, Linux host)
node packaging/build-desktop.mjs --formats deb,rpm,appimage,tar.gz,zip,npm --manifest
node packaging/build-desktop.mjs --platform win32 --formats nsis --shell-bin path/to/shell.exe
node packaging/build-desktop.mjs --platform darwin --formats dmg --shell-bin path/to/shell   # dmg only on macOS
node packaging/build-desktop.mjs --list                # what this host can build
```

Flags: `--formats <list>` · `--out <dir>` (default `dist-desktop/`) ·
`--shell-bin <path>` · `--arch <x64|arm64>` · `--version <v>` ·
`--channel <name>` · `--manifest[=<file>]` · `--manifest-base-url <url>` ·
`--platform <linux|win32|darwin>` · `--strict` · `--list`.

A missing tool skips its format with an install hint; `--strict` makes that a
failure.

## Formats

| Platform | Format | Tool | Artifact |
|---|---|---|---|
| Linux | deb | dpkg-deb | `pi-web-desktop_<v>_<debarch>.deb` |
| Linux | rpm | rpmbuild (`apt install rpm`) | `pi-web-desktop-<v>-<release>.<rpmarch>.rpm` |
| Linux | AppImage | appimagetool (`APPIMAGETOOL` or PATH) | `pi-web-desktop_<v>_<arch>.AppImage` |
| Linux | tar.gz / zip | tar / zip | `pi-web-desktop_<v>_<arch>.tar.gz` / `.zip` |
| Windows | nsis | makensis (`apt install nsis`) | `pi-web-desktop-<v>-<arch>-setup.exe` |
| macOS | dmg | hdiutil/codesign (macOS only) | `pi-web-desktop-<v>-<arch>.dmg` |
| any | npm | npm | `aiti-ai-pi-web-desktop-<v>.tgz` |

Windows and macOS packages need a shell binary built for that platform; a Linux
host can assemble them for inspection but cannot run them.

## Staging layout (Linux)

```
usr/lib/pi-web-desktop/          shell + launcher (bin/, src/, package.json, app.json, assets/)
usr/bin/pi-web-desktop           symlink to the launcher
usr/share/applications/pi-web-desktop.desktop
usr/share/icons/hicolor/{256x256,512x512}/apps/pi-web-desktop.png
```

The menu entry runs the shell: `aiti-desktop-widget --app app.json --close-to-tray`.
The shell resolves `launcher.entry` relative to `app.json`.

## desktop.json

The update manifest the pi-web host already reads (`lib/desktop-update.ts`):

```json
{
  "channels": {
    "stable": {
      "launcher": "0.1.0",
      "shell": "0.3.1",
      "minPiWeb": "0.22.0",
      "assets": {
        "linux-x64-deb": { "url": "https://.../pi-web-desktop_0.1.0_amd64.deb", "sha256": "..." }
      }
    }
  },
  "notesUrl": "https://aiti.pw/changelogs/"
}
```

Asset key = `<platform>-<arch>-<format>`, with `platform ∈ linux|win32|darwin`
and `arch ∈ x64|arm64`. `--manifest` merges into an existing file, so per-platform
jobs can write their own slice and a release job can merge them.

`checksums.txt` (sha256sum format) covers every artifact next to it.

The launcher consumes the same manifest: `--update-check`, `--update-stage`,
`--update-status`, `--update-clear`, `--update-apply` (see the main README).
