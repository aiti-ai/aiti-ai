# aiti-cmd-log

Browse the **full output** of past bash commands — the part that `| tail` /
`| head` consumed and discarded, output the command redirected into its own
file (`build > log`), and pi's own truncated long output — recorded by the
[pi-cmd-log](https://aiti.pw/extensions/) pi plugin.

Two surfaces:

- **Sidebar panel** (command log dock): pick a session → command list (exit
  code, duration, tee/redirect size, truncated badges) → full output of one command,
  windowed so even GB-sized logs never load whole.
- **Follow window** (`tail -f` for agent commands): aiti-cmd's running rows
  carry a `日志/tail` button (only when this extension is installed) that opens
  an independent floating window following a command's on-disk full output
  while it runs, with **download** for the whole log. The follow stops by
  itself when the command ends; the window never auto-opens. The pump runs in
  this extension's server (fs.watch on the shared log files), so it follows
  detached agent sessions and works from any pi-web instance that can read the
  same `cmd-logs` directory. Lines and selections in the log open
  `aiti-msg-smart`'s popover (copy / quote / fill / new session, link and
  command recognition), and the `@` button mentions the active log file in the
  session's composer.
- **Chat bash-card actions**: `Log`, download and `Est` all render from this
  extension through the host's generic `toolCallActions` slot. `Log` opens the
  follow window; `Est` appears once a running command has lasted 5 seconds (a
  fixed gate, independent of the statistics threshold below) and lists the run
  history for that command in its cwd — run count,
  shortest / longest / average / total for successful runs, failures aggregated
  separately (never in the average) — plus the expected finish time with a live
  remaining count. The estimate is `min(success average × 1.2, longest
  success)`. Statistics only count runs at or above the threshold (20s by default;
  change it in the dock's settings card, `timing.json`, or
  `AITI_CMD_LOG_LONG_MS`), and the recent list keeps 10 runs by default
  (`recentLimit` / `AITI_CMD_LOG_RECENT_LIMIT`, oldest dropped first).

## Install

Not part of the default npm bundle (yet) — install explicitly:

```sh
pi-web extension manager → search @aiti-ai/aiti-cmd-log
# or
npm install @aiti-ai/aiti-cmd-log
```

Installing it **registers the `pi-cmd-log` pi plugin**: this extension declares
`piWeb.piPlugins` in its package.json and aiti-extman writes it into
`<agentDir>/settings.json` packages on a dependency reconcile / extension
enable (the version comes from this extension's own dependency on
`@aiti-ai/pi-cmd-log`, single source): pi's own package manager installs it and
reconciles it on every session start — TUI and pi-web alike start recording
full command output. If the registry is unreachable or the pin is unpublished,
pi warns, skips, and retries later — sessions never break over the plugin. Opt
out with `<agentDir>/pi-plugin-provision.json` → `{"disabled": true}`. Without
this extension nothing is declared; the plugin can also be installed
standalone: `pi install npm:@aiti-ai/pi-cmd-log`.

## Integrations

| With | Effect |
|---|---|
| `pi-cmd-log` plugin | auto-provisioned by this extension (see above); the data source for everything |
| `aiti-cmd` | its running rows grow the `日志/tail` button, opening the follow window via the `aiti-cmd-log.openFullLog` client service; its full-log API serves running-command data |
| `aiti-msg-smart` | log lines / selections open its popover (copy / quote / fill / new session); without it the log stays plain text |
| composer (`pi-web.composer`) | the follow window's `@` button mentions the active log file (with a line range when known) in the current session's input |
| neither | this extension's sidebar panel still works standalone over any existing `cmd-logs` store |

## Data

Read-only over the pi-cmd-log store at `<pi agent dir>/cmd-logs`
(override with `PI_CMD_LOG_DIR`). This extension writes nothing there; delete
the store any time — it is regenerable.

## Local development

```sh
npm run build:client                # refresh dist/
```

The pi-cmd-log plugin is a plain npm dependency (`@aiti-ai/pi-cmd-log` in
`dependencies`): bump that range when `pi-plugins/pi-cmd-log` releases — the
settings declaration derives from it.

## Tests

See `extensions/aiti-cmd-log` sibling `aiti-cmd` for the server-side data
layer tests (`full-log.test.mjs` lives in aiti-cmd); this extension's client
is covered by the container e2e sweep.
