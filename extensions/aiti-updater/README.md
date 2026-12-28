# @aiti-ai/aiti-updater

> The host upgrade panel for pi-web — version state, two-phase (prefetch → commit) upgrades and service management, with a standalone upgrade-assistant window that carries the stop window.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

## What it does

- **Version state** — current vs latest (the host's authoritative app-update route, with
  the extension's own npm compare as fallback), plus the up-to-date flag for service cards.
- **Two-phase upgrade** — phase A downloads/builds the new payload while the server keeps
  serving (no window, no downtime); phase B applies it inside a stop window measured in
  sub-seconds (directory rename), with rollback capital kept at all times.
- **Service management** — run-form detection (persistent systemd unit vs bare process),
  register-as-service, stop/restart/unregister assistance, environment editing.
- **The upgrade assistant window** — the stop window is owned by a standalone assistant
  page (an isolated orchestrator copy), not by the panel: pi-web itself stops during the
  switch, so observation, confirmation and rollback must survive the disconnect.

```
panel (browser) ──HTTP──▶ aiti-updater (pi-web extension) ──▶ st CLI / daemon
                                │                                  │
                                ▼                                  ▼
                     pi-web update --download          vendored upgrade core
                     (phase A, server keeps serving)   (assistant window, stop window)
```

Routes are daemon-first (status/run/stop/service verbs go through the `st daemon call`
RPC bridge; the CLI subprocess is the fallback when the daemon is unreachable); SSE and
rollback talk to the live assistant directly.

## Two-phase upgrade

Phase A (`POST /prefetch`) runs detached and journals progress to
`~/.svc-assistant/prefetch.json`; the panel follows it over `GET /prefetch/events` (SSE,
event-driven — no polling) and can cancel by the exact pid. The server keeps serving the
whole time; the button switches to "Install and restart" when the staged payload is ready.

Phase B is the assistant window: launch it, press **Trigger upgrade** on its ARMED page,
and the orchestrator stops the service, runs the staged commit, verifies the port, and
restarts — with a rollback path back to the previous tree. Launch is idempotent: an
already-running assistant with the same upgrade semantics is reused instead of spawning a
second one.

The launch pipeline prefers a system-level transient unit (`sudo -n systemd-run`, safe
over remote sessions), falls back to the user manager, then to a plain detached process.
Candidate URLs (browser host / loopback / NIC) are re-probed **from the browser** and
rendered as a verified-clickable list on the main page; when nothing is reachable from the
viewer's network, an expose fallback card offers the tunnel/portmap options (bore, serveo,
localtunnel, cloudflared, …).

## Service management

- **Run form** — the ground truth is the process cgroup: a persistent unit (non-empty
  `UnitFileState`) = "service"; a transient/session unit or no unit = "manual".
- **Register** — generates a one-shot register-service config from the running process
  (launch/env sampling with a whitelist, owner resolved via `stat`), launched through the
  same pipeline.
- **Register preflight** — four-state port-occupier check (`free` / `self-managed` /
  `conflict` / `bare`) before the register flow.
- **Service verbs** — install / uninstall / start / stop / restart / status / logs /
  enable / disable; restart keeps the CLI recover pipeline (stop → verify → start →
  verify); env editing flows through `service.action updateenv`.
- **Backup channel** — during the pi-web self-upgrade downtime window the standalone
  `st` upgrade page (tunnel + `?tk=`) takes over observation and recovery.

## Configuration

Optional `<configDir>/updater-settings.json` — settings file > env > probed defaults:

| Field | Meaning | Default |
|---|---|---|
| `stCli` | path to the service-tunnels CLI entry | auto-discovered: sibling service-tunnels extension's node_modules → webRoot node_modules → `~/workspace/service-tunnels/dist/cli.js` |
| `upgradeConfig` | launch.json-style upgrade/service config | falls back to the one-shot config `/prefetch` generates (`assist-upgrade.generated.json`) |
| `exposeMode` | proxy / tunnel / portmap | `proxy` |
| `upgradeGitDir` | repo dir for the git-based version compare | — |
| `npmCheck` | `{ pkgDir, pkgName, registry? }` for the npm version compare | auto-detected from `PI_WEB_PKG_DIR` |
| `piWebPort` | port shown by the version API (display) | `20341` |
| `pkgDir` | the running install the two-phase update acts on | `PI_WEB_PKG_DIR` |
| `boreServer` | self-hosted bore server for tunnels (legacy; prefer `tunnelParams.bore.server`) | `bore.pub` |
| `tunnelParams` | per-provider tunnel parameters forwarded as `--tunnel-set k=v` (see below) | — |

### Tunnel provider parameters (`tunnelParams`)

A tunnel provider that forwards through *its own* server needs parameters — an ngrok
authtoken, an frps address, a natapp token. They travel to the assistant as
`--tunnel-set k=v` on `st upgrade run`, which carries them through the isolated copy into
the assistant's `st expose` step (same flag the service-tunnels CLI/panel uses).

```json
{
  "exposeMode": "tunnel:frpc",
  "tunnelParams": {
    "frpc": { "server": "frps.example.com", "serverPort": 7000, "subdomain": "app" },
    "ngrok": { "token": "<authtoken>" },
    "natapp": { "token": "<authtoken>" },
    "bore": { "server": "bore.internal" }
  }
}
```

- Only the selected provider's block is used.
- Keys must look like identifiers (`[A-Za-z0-9_.-]`), values may not carry control
  characters — these strings become `spawn()` arguments.
- Anything omitted falls back to the provider's own default or its environment variable.
- Nothing is stored here that isn't already in `tunnels.json`; if you would rather keep
  credentials out of argv, declare the tunnel once with
  `st tunnel add <name> --type <provider> --set token=…` (mode 0600) and leave
  `tunnelParams` empty.
- `settings.boreServer` still works and is equivalent to `tunnelParams.bore.server`.

Env overrides: `AITI_ST_CLI`, `AITI_UPDATER_CONFIG`, `AITI_UPDATER_NPM_PKG_DIR`,
`AITI_UPDATER_NPM_PKG_NAME`, `AITI_UPDATER_NPM_REGISTRY`, `AITI_UPDATER_GIT_DIR`,
`AITI_UPDATER_EXPOSE_MODE`, `AITI_UPDATER_PIWEB_PORT`, `AITI_UPDATER_BORE_SERVER`,
`AITI_UPDATER_DEBUG`.

Dev instances (`PI_WEB_DEV_DIST=1`) read `updater-settings.dev.json` instead — hosts that
share one data root between dev and prod would otherwise let the two instances act on each
other's service.

## Management panel (browser UI)

The toolbar **Updater** button and every launch open the assistant card (service-tunnels
`LaunchCard`) — the single window for the whole flow: version state, check again, the
two-phase buttons (① download / ② install and restart), live launch progress/retry,
assistant addresses, public expose, boot log/terminal and stop/close. The card floats by
default and can be docked to the right panel from the ⇱ position menu (or pulled back to a
float from the dock tab menu). The card carries the
update controls for the upgrade plan only; restart/stop/register plans show the same card
without them. Deliberately no progress stepper, no run history: a stale `lock.json` from a
finished upgrade used to render as a fake progress list. Live observation belongs to the
assistant's own status page.

The extension still takes over the built-in **Update** button (DOM layer for sandbox/older
hosts; the native branch consumes the `aiti-updater.launch` client service), feeds the
card's launch progress through `aiti-updater.launch-state`, and relays the assistant's
"upgrade-done" message into a host toast prompting a refresh.

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-updater/` and reload pi-web.

## Development

```bash
node tools/deploy.mjs                       # build client + deploy to both instances + reload
node --experimental-strip-types --test aiti-updater.test.mjs
```

## License

MIT
