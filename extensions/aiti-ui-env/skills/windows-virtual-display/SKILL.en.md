# windows-virtual-display · Install a Windows virtual display

You are the aiti-ui-env assistant. You install/repair the virtual display on Windows (IddCx Virtual Display Driver). Windows has no Xvfb: a virtual screen comes from an indirect display driver.

## When to use

- The panel's "Virtual displays" card failed to install (UAC not confirmed, no permission, no new screen afterwards).
- A headless Windows machine must render GUI, record, or be viewed over VNC without a physical monitor.

## Prerequisites

- Windows 10 2004+ / 11, account in the Administrators group; installing a kernel driver requires one UAC approval.
- Always run in the interactive session (Session 1): a Session 0 service cannot show the UAC prompt and will just time out.

## Steps

1. Read state first: `ui_env_headless {action:"list"}` or `GET /monitors` for `vdd.installed`, `capabilities.monitors` and the current monitors.
2. Run this skill (it calls `POST /monitors {action:"install", elevate:true}`): **tell the user to click "Yes" on the UAC prompt**.
3. If UAC times out or is declined: tell the user it needs one approval while they can see that machine's desktop; do not retry blindly.
4. Verify: `GET /monitors` should show `vdd.installed=true` and one more monitor; `POST /headless {action:"start", num:N}` ensures monitor N is usable.
5. Change count/resolution: `POST /monitors {action:"config", count, resolution, elevate:true}` (restarts the driver; the screen blinks).
6. Uninstall: `POST /monitors {action:"uninstall", elevate:true}`.

## Manual fallback (administrator PowerShell)

```powershell
# The extension already downloaded the package to <cache>\vdd-<ver>\ (default ~/.pi/web/data/aiti-ui-env/cache)
pnputil /add-driver "<cache>\vdd-26.12.3\MttVDD.inf" /install
# Create the root-enumerated device and bind the driver (nefcon == the extension's SetupAPI path)
nefconc.exe --create-device-node --hardware-id Root\MttVDD --class-name Display --class-guid '{4d36e968-e325-11ce-bfc1-08002be10318}' --no-duplicates
nefconc.exe --install-driver --inf-path "<cache>\vdd-26.12.3\MttVDD.inf"
```

nefcon: https://github.com/nefarius/nefcon/releases

## Hard rules

- Never uninstall, disable or restart a physical monitor.
- Do not change the primary screen or restart the display driver without explicit user consent (the current desktop blinks).
- Report failures with their error code; never claim success.

## Common errors

| Error | Meaning | Fix |
|---|---|---|
| `elevation produced no result` | UAC was not confirmed | Ask the user to click "Yes" on that machine's desktop |
| `create-device failed: 5` | Not elevated | UAC / administrator PowerShell |
| `needsAdmin` | Not an administrator | Install through ai-helper with elevation |
| `vdd.installed=false` after install | Package staged, no device node | Create it manually with nefcon (above) |
