# pi-cmd-log

Full command output logging for pi bash tool calls.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package comes from [aiti](https://aiti.pw/) (GitHub org [aiti-ai](https://github.com/aiti-ai)) — a personal AI development workbench ecosystem powered by [pi](https://pi.dev): the **aiti-agent** web workbench (built on open-source [pi-web](https://github.com/aiti-ai/aiti-ai)), debug injection into dev tools (aiti-devtools), and a library of extensions.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

**Works standalone**: any pi (coding agent) user can `pi install npm:@aiti-ai/pi-cmd-log` to get every capability on its own — tee capture, redirect capture, `/dev/null` capture, persisted truncation, the per-session index, the `cmd_log_list` AI tool and the `/cmd-log` TUI command — with no dependency on any other aiti component.

**Also works with aiti-agent** (self-hosted web workbench, browser-first): the
[aiti-cmd-log](https://aiti.pw/extensions/aiti-cmd-log.html) pi-web extension
auto-provisions this plugin and adds a visual viewer (sidebar panel + live
follow window) on top of the captured logs.

When a command pipes into a filtering command (`tail`, `head`, `grep`, …),
the discarded part of the stream never reaches the terminal, the session
transcript, or pi's truncation temp file; when it redirects its own output
into a file (`build > log`) or into `/dev/null`, that output never reaches the
tool at all. This extension preserves all of it:

- **tee capture** — `cat x | tail -10` is rewritten to
  `cat x | tee <log> | tail -10` before execution, so the full stream lands on
  disk while the model still sees exactly the same output. Only the **first
  filter of each pipeline** gets a tee: a later filter's input is already a
  subset of that capture. The tee stage is a bounded writer: it passes
  everything through but keeps at most `PI_CMD_LOG_MAX_TEE_BYTES` (default
  100 MiB) per log file.
  The model still sees only the narrowed output (context-efficient); the full
  stream stays on disk, so every detail can be inspected later without
  re-running the command.
- **redirect capture** — when the command writes its own output into a file
  (`build > log 2>&1`, `2>> err.log`, `&> all.log`), the target is recorded in
  the live registry (followable while running) and a copy is persisted into the
  store at the end. fd duplications (`2>&1`), input redirects and device sinks
  other than `/dev/null` (`/dev/stdout`, …) are ignored; a target with an
  unresolved expansion (`$OUT/x`) is skipped. A literal `cd` in the same
  command moves relative targets (`cd build && make > out.log` keeps
  `build/out.log`); subshells and `$(...)` keep their `cd` to themselves, and
  after an unresolvable `cd` (`cd $DIR`) relative targets are skipped rather
  than guessed.
- **/dev/null capture** — output redirects to `/dev/null` (any fd: `> /dev/null`,
  `2>/dev/null`, `&> /dev/null`) are rerouted through one shared fd drained by
  the same bounded tee, so the discarded output stays on disk under the usual
  per-file cap. The fd is opened once per bash call (a loop body only
  duplicates it), the command's exit status is untouched, and input redirects
  (`< /dev/null`) are left alone.
- **persisted truncation** — when pi itself truncates a long output to a temp
  file under `/tmp`, the file is copied into the persistent store.
- **per-session index** — one JSONL line per finalized bash call (command,
  exit code, duration, tee logs, redirect logs, temp file, a bounded preview).
- **live registry** — while a command runs, its tee paths and redirect paths
  are discoverable at `live/<sha1(toolCallId)>.json` (the aiti-cmd viewer reads
  this to tail a running command, redirected output included). Finished entries
  are reclaimed only by the TTL cleanup.
- **`cmd_log_list` tool** — the agent can list this session's captured bash
  outputs (finished and running) with their on-disk log paths, then read a path
  with its own file tool. Each log starts with a `#` comment header and a
  separator line starting with `---- full output from:`: everything after it is
  the raw output, so the AI knows how to parse it without another tool.

## TUI command

`/cmd-log` is the human counterpart of the `cmd_log_list` tool — browse the
captured logs without leaving the session:

- `/cmd-log` — pick an entry, then tail (follow), open in `$EDITOR`, or show paths
- `/cmd-log list [n]` — newest entries as plain text
- `/cmd-log tail [n]` — full-screen follow view: reloads on file change events
  (fs.watch — no polling timers), `up`/`down` scroll back, `r` reload, `q` close
- `/cmd-log open [n]` — opens the log in `$EDITOR` (last 2 MiB when larger)
- `/cmd-log path [n]` — on-disk log paths

`<n>` is the `#index` shown by the list (omitted = newest entry). In pi-web
sessions the same data feeds the aiti-cmd-log viewer; the TUI command works
anywhere pi runs, including plain SSH sessions.

## Install

Three paths — pick one:

1. **Automatic (recommended)** — install the
   [`aiti-cmd-log`](https://aiti.pw/extensions/aiti-cmd-log.html) pi-web
   extension: its startup declares this plugin in `settings.json` packages, and
   pi's own package manager installs + reconciles it on every session start
   (opt out via `<aiti-cmd-log configDir>/plugin-provision.json` →
   `{"disabled": true}`, or `AITI_CMD_LOG_NO_PLUGIN=1`).
2. **Manual** — `pi install npm:@aiti-ai/pi-cmd-log` (the npm manifest ships it
   with `auto: false`, so pi-web never installs it on its own).
3. **Try it for one run** — `pi -e ./path/to/pi-cmd-log`.

New pi sessions pick the plugin up on their next start; already-running
sessions keep their current set.

If more than one copy is configured (an npm pin plus a local checkout, or the
same package listed twice), only the copy named by the first matching
`settings.json` `packages` entry registers; without such an entry the first
loaded copy wins. The skipped copy logs one line and registers no hooks or
tools, so `cmd_log_list` never collides. `AITI_PLUGIN_DUP_FORCE=1` loads every
copy (debugging).

## Data

Everything lives under `<pi agent dir>/cmd-logs` (override with
`PI_CMD_LOG_DIR`), directories `0700`, files `0600`:

```
index/<sessionId>.jsonl   one line per bash call
outputs/<id>.log          tee captures, persisted pi temp files and copies of
                          the command's own redirect files (redirect-*.log)
live/<hash>.json          in-flight call: tee paths + redirect paths
                          (TTL-reclaimed)
.last-clean               cleanup marker
```

Redirect copies keep the path the command wrote to (`source` in the index
line), so a viewer can show where a log came from even after the original
(e.g. a `/tmp` build log) is gone.

Retention: index files 7 days, outputs capped at 500 MB (oldest first, always
keeping the newest 50 files), live entries 24 h. Cleanup is lazy — it runs at
most once per 24 h, triggered by an index write. Delete the whole directory
any time; it is regenerable.

## Log file header

Every tee capture starts with a short comment header, then a `---` separator:

```
# pi-cmd-log · tee #0 · 2026-12-13T09:49:22.282Z · session <id>
# command: seq 100|grep 1|tail -5
# content after --- is the raw output of: seq 100|
---
<raw stream>
```

Everything after the separator line's newline is the byte-exact captured
stream, so a binary capture is recovered by cutting there. The command text in
the comments is line-prefixed with `#`, so it cannot fake the separator: the
first `---` line is always the real one.

Redirect copies are raw: they are byte-for-byte copies of the file the command
wrote, with no header and no separator.

## Configuration

The set of commands treated as filters is configurable in
`<pi agent dir>/pi-cmd-log.json` (override with `PI_CMD_LOG_CONFIG`):

```json
{
  "extraCommands": ["my-filter"],
  "disabledCommands": ["awk", "sed"]
}
```

Builtins: `tail head grep egrep fgrep rg awk sed cut sort uniq jq wc`.
Effective set = (builtin ∪ extra) − disabled. The file is read **once per
process** on the first bash call and never watched: a running session keeps
its set, the next pi session picks up edits. A missing or malformed file
yields the builtin defaults. The aiti-cmd-log viewer has a settings card for
this file (gear in the dock toolbar).

## Safety

The rewrite is conservative: commands with process substitution,
`|&` pipelines, a filter as the pipeline head, assignment-prefixed or
path-qualified filter stages, and anything unbash reports errors for are left
untouched (they are still indexed; the live registry keeps the wrapped command
while the call runs). Heredocs
are supported: a tee is inserted only when its position is outside the heredoc
stream (before the first body or after the last closing delimiter), so a filter
running after `EOF` is captured while an insertion that would land in the
heredoc content is skipped. Command substitution and backticks are supported:
unbash reports absolute positions, so the tee lands at the right offset inside
`$(...)` / backticks. Output can contain secrets; the store is readable by the
local user only.

## Known capture gaps

Only what reaches a capture point is kept: the stream upstream of a
pipeline's first filter stage, a file the command redirects its own output
into, or a managed log replacing an output redirect to `/dev/null`. What is
still not captured:

- **Input** redirects from `/dev/null` (`cmd < /dev/null`) — nothing is
  written, so there is nothing to keep.
- **Other device sinks** (`cmd > /dev/stdout`, `2> /dev/stderr`,
  `> /dev/tty`, `> /dev/full`) are left alone: only `/dev/null` is rewritten.
- **`/dev/null` behind a variable** (`$NULL`, `"$DEV_NULL"`) or produced by a
  construct the parser cannot resolve is not recognized (no guessing).
- **Commands that do not parse cleanly** are never rewritten (conservative
  policy); their `/dev/null` output is lost as before.

A managed `/dev/null` log is written by the same bounded tee as a pipe capture
(`PI_CMD_LOG_MAX_TEE_BYTES`, default 100 MiB, header included), so a runaway
loop cannot fill the disk: the tee stops writing at the cap but keeps
draining, and the command never sees SIGPIPE.

## Viewer

- **aiti-cmd-log** (pi-web extension): sidebar panel for finished commands plus
  a floating follow window opened from aiti-cmd's running list (or the chat's
  Log button). The window names the file the command wrote: a persisted
  redirect copy is shown under its original path.
- **aiti-cmd**: running rows carry an open button for the follow window (only
  when aiti-cmd-log is installed).

## Tests

```sh
npm install && npm test
```

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/pi-cmd-log.html>
- 文档（中文）: <https://aiti.pw/extensions/pi-cmd-log.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
