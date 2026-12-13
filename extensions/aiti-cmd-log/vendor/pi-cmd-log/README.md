# pi-cmd-log

Full command output logging for pi bash tool calls.

When a command pipes into `tail` or `head`, the discarded part of the stream
never reaches the terminal, the session transcript, or pi's truncation temp
file. This extension preserves it:

- **tee capture** — `cat x | tail -10` is rewritten to
  `cat x | tee <log> | tail -10` before execution, so the full stream lands on
  disk while the model still sees exactly the same output.
- **persisted truncation** — when pi itself truncates a long output to a temp
  file under `/tmp`, the file is copied into the persistent store.
- **per-session index** — one JSONL line per finalized bash call (command,
  wrapped command, exit code, duration, tee logs, temp file, preview).
- **live registry** — while a command runs, its tee paths are discoverable at
  `live/<sha1(toolCallId)>.json` (the aiti-cmd viewer reads this to tail a
  running command). Finished entries are reclaimed only by the TTL cleanup.
- **`cmd_log_read` tool** — the agent can read any logged command's full output
  back. `id` accepts a toolCallId (or prefix), `latest` / `latest-N`, or a
  1-based index number; readback order: tee captures → persisted copy → pi's
  temp file → the model-visible preview.

## Install

Three paths — pick one:

1. **Automatic (recommended)** — install the
   [`aiti-cmd-log`](https://aiti.pw/extensions/) pi-web extension: its startup
   declares this plugin in `settings.json` packages, and pi's own package
   manager installs + reconciles it on every session start (opt out via
   `<aiti-cmd-log configDir>/plugin-provision.json` → `{"disabled": true}`,
   or `AITI_CMD_LOG_NO_PLUGIN=1`).
2. **Manual** — `pi install npm:@aiti-ai/pi-cmd-log` (the npm manifest ships it
   with `auto: false`, so pi-web never installs it on its own).
3. **Try it for one run** — `pi -e ./path/to/pi-cmd-log`.

New pi sessions pick the plugin up on their next start; already-running
sessions keep their current set.

## Data

Everything lives under `<pi agent dir>/cmd-logs` (override with
`PI_CMD_LOG_DIR`), directories `0700`, files `0600`:

```
index/<sessionId>.jsonl   one line per bash call
outputs/<id>.log          tee captures and persisted pi temp files
live/<hash>.json          in-flight call: tee paths (TTL-reclaimed)
.last-clean               cleanup marker
```

Retention: index files 7 days, outputs capped at 500 MB (oldest first, always
keeping the newest 50 files), live entries 24 h. Cleanup is lazy — it runs at
most once per 24 h, triggered by an index write. Delete the whole directory
any time; it is regenerable.

## Safety

The rewrite is conservative: commands with heredocs, process substitution,
`|&` pipelines, assignment-prefixed or path-qualified tail/head stages, and
anything unbash reports errors for are left untouched (they are still indexed;
`wrapped === command` marks them). Command substitution and backticks are
supported: unbash reports absolute positions, so the tee lands at the right
offset inside `$(...)` / backticks. Output can contain secrets; the store is
readable by the local user only.

## Viewer

- **aiti-cmd-log** (pi-web extension): sidebar panel for finished commands plus
  a floating follow window opened from aiti-cmd's running list.
- **aiti-cmd**: running rows carry an open button for the follow window (only
  when aiti-cmd-log is installed).

## Tests

```sh
npm install && npm test
```
