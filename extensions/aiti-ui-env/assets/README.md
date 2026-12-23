# Pinned TightVNC build (patched)

> **Status: pending (2026-12-23)** — the binary is not shipped in the package for now.
> It was removed after Socket.dev's supply-chain score dropped to 51 on the release
> that bundled it (a 1.8 MB Windows PE in an npm package). The patched VNC
> multi-monitor endpoints need it back: either via `UI_ENV_TVNSERVER_EXE`, an
> existing `cache/tightvnc-aiti/tvnserver.exe`, or by restoring the asset here.
> Decision on how to redistribute it is pending.

`tvnserver-2.7.10-aiti1.exe` is a TightVNC 2.7.10 server built from a fork with
two small patches, used for the per-monitor VNC endpoints on Windows:

- `PortMappingRect::toString/parse` round-trips **negative screen origins**
  (`1920x1080-1920+1440`): monitors left of or above the primary display have
  negative coordinates.
- an **extra RFB server keeps its fixed view port**: it is no longer cropped by
  the dynamic view port of the main server (the "share only" selection).

sha256: `5f4b88b31cc33fe59bbee22e9e4a4b434b67050ac1b393abaa0c32857eb2f4a4`

## How it is rebuilt

1. Apply the patches to a TightVNC 2.7.10 source tree (`server-config-lib/PortMappingRect.cpp`,
   `tvnserver-app/RfbServer.cpp/.h`, `tvnserver-app/RfbClientManager.cpp/.h`, ...).
2. `build-tvnserver.cmd` with VS2022 BuildTools + Windows SDK 10.0.26100 (v143).
3. Copy `x64/Release/tvnserver.exe` here, bump the file name and
   `PATCHED_TVNSERVER` in `lib/win-display.ts` (version + sha256).

The extension runs this copy from its own cache directory (`cache/tightvnc-aiti/`)
in app mode; it never replaces the system TightVNC install or registers a
service. Unsigned by design: it only runs from that private directory.
