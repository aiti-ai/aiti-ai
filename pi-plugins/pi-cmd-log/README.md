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
- **`cmd_log_read` tool** — the agent can read any logged command's full output
  back by toolCallId (or prefix), `latest` / `latest-N`, or index number.

## Install

```sh
pi install npm:@aiti-ai/pi-cmd-log
# or try it for one run
pi -e ./path/to/pi-cmd-log
```

## Data

Everything lives under `<pi agent dir>/cmd-logs` (override with
`PI_CMD_LOG_DIR`), directories `0700`, files `0600`:

```
index/<sessionId>.jsonl   one line per bash call
outputs/<id>.log          tee captures and persisted pi temp files
.last-clean               cleanup marker
```

Retention: index files 7 days, outputs capped at 500 MB (oldest first, always
keeping the newest 50 files). Cleanup is lazy — it runs at most once per 24 h,
triggered by an index write. Delete the whole directory any time; it is
regenerable.

## Safety

The rewrite is conservative: commands with heredocs, command substitution,
backticks, process substitution, `|&` pipelines, or assignment-prefixed
tail/head stages are left untouched (they are still indexed). Output can
contain secrets; the store is readable by the local user only.

## Tests

```sh
npm test
```
