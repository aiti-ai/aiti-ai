# Patched TightVNC build

The extension uses a TightVNC 2.7.10 server built from the fork
`aiti-ai/tightvnc-server`, with patches for the Windows per-monitor VNC
endpoints:

- `PortMappingRect::toString/parse` round-trips **negative screen origins**
  (`1920x1080-1920+1440`): monitors left of or above the primary display have
  negative coordinates.
- an **extra RFB server keeps its fixed view port**: it is no longer cropped by
  the dynamic view port of the main server (the "share only" selection).
- absolute mouse coordinates are normalized across the virtual desktop, so
  clicks on a secondary monitor land there.

## Distribution

The binary is **not bundled** with this npm package (a 1.8 MB Windows PE in an
npm package hurts supply-chain scoring). The extension downloads it on demand
with justget:

- primary: `https://github.com/aiti-ai/tightvnc-server/releases/download/v<ver>/tvnserver-v<ver>-win64.exe`
- mirror: `https://gitee.com/aiti-ai/tightvnc-server/releases/download/v<ver>/...`

The tag and file name are pinned in `PATCHED_TVNSERVER` (`lib/win-display.ts`).
`UI_ENV_TVNSERVER_EXE` points at an existing binary; `UI_ENV_TVNSERVER_URL`,
`UI_ENV_TVNSERVER_MIRRORS` and `UI_ENV_TVNSERVER_SHA256` override the download.

Downloads land in `cache/tightvnc-aiti/tvnserver.exe`. The server runs in app
mode from that private directory: it never replaces the system TightVNC install
or registers a service, and the system service on 5900 is only probed.

## How it is rebuilt

In the fork: `build.cmd x64 Release` (VS2022 BuildTools + a Windows 10/11 SDK,
v143). Pushing a `v*` tag runs the release workflow, which packages the exe with
`LICENSE.txt` and `PATCHES.md`, writes `SHA256SUMS.txt`, publishes the GitHub
release and mirrors it to Gitee. TightVNC is GPLv2: the fork source is public and
every release ships the license.
