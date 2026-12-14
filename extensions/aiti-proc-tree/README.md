# aiti-proc-tree — child-process tree manager

A pi-web extension that shows every process the pi-web ecosystem spawns as a
tree — terminals, tunnels, subagents, external agents and host descendants —
with CPU / memory / age, and lets you stop a single process or a whole subtree.

The panel samples **only while it is open** (dock expanded or floating panel
visible); collapsing the dock or hiding the tab stops the client loop. The
server holds no timers.

## What it shows

| Source | Discovery |
|---|---|
| Host tree | `process.pid` + `bin/pi-web.js` / `next dev` ancestor chain, `/proc` ppid graph |
| aiti-cmd terminals | `aiti-cmd.procs` service (in-process + detached) and `~/.pi/agent/aiti-cmd-host/registry/*.json` |
| service-tunnels | `service-tunnels.procs` service plus `registered-pids-<ppid>.json` files and `SERVICE_TUNNELS_*` markers |
| Subagents | `aiti-subagents.procs` service for attached runs; `/tmp/pi-subagents-*/async-subagent-runs/*/status.json` for detached runners |
| External agents | `~/.pi/agent/agent-starter/registry/*.json`, `~/.pi/agent/bridge-registry.json`, `aiti-acp-agent.procs` service |

Unrelated processes are not collected: the sampler reads `stat` for the pid
graph only, then reads `status`/`cmdline`/`cwd` (and env markers for seed pids)
only for the visible set. Toggle `showUnknown` for a read-only stat-level list.

## Controls

- Six sortable columns (name / PID / CPU / memory / subtree memory / age;
  click a header to sort, click again to flip). Subtree memory sums a process
  and every descendant below it (RSS; shared pages count once per process, so
  the hover tooltip warns the total can overstate). Click any row for the
  detail drawer: full
  command line, cwd, whitelisted env vars, TCP listen ports, parent/children,
  plus End process / End subtree actions for killable nodes and Open terminal
  (terminals) / Open session (external agents). Listen ports are fetched on
  demand (one `/listen/<pid>` request per drawer row, never in the sampling
  loop): Linux reads `/proc/net/tcp{,6}` + fd socket-inode matching (spawn-free),
  macOS `lsof`, Windows `netstat -ano` (async spawn, TTL-cached; missing tools
  or timeouts degrade to a visible note, never a hang). When service-tunnels is
  installed, each port also carries an identity tag: tunnel alignment (name /
  type / protocol / url) plus a loopback probe (http/https/tcp + page title).
- `✕` ends the process; `⋯` opens details. Terminal rows can open the matching
  aiti-cmd terminal (double-click), tunnel rows open the services panel.
- Kill is guarded: same uid, protected pids (init, the extension host, the
  pi-web CLI, other instances), owned pids only, danger confirmation, and a
  `kill-audit.jsonl` trail under the extension state dir.
- Sidebar dock block: the same tree in a compact read-only form (groups with
  counts, depth indentation, CPU column, stats line on top). The block header
  carries a process-count badge and an "open full panel" button; clicking a
  row opens the floating panel (detail/kill live there). Closing a float that
  was opened from the dock restores the docked block; closing the block via
  its header menu stays fully closed.

## Small screens

Layout follows the panel's own width (ResizeObserver), not the window: the
floating panel is resizable, and on phones it runs edge-to-edge.

- Narrow panel (≤760px, i.e. a docked drawer would leave fewer than ~440px of
  rows): the detail view becomes a full-cover sheet with a back arrow. On
  phones (≤640px viewport) the system back gesture closes the sheet first,
  then the panel.
- ≤480px of row width: compact columns, always-visible row actions, no ⋯
  (tapping the row already opens the detail view).
- ≤380px: the age column drops; name / PID / CPU / memory / subtree memory
  keep single-line values instead of wrapping.
- A docked detail drawer (wide panels) reserves its 320px and the table
  reflows, so no column ever hides underneath it.

## Features

| id | default | meaning |
|---|---|---|
| `interval` | `2` | sampling interval while the panel is open (seconds) |
| `limit` | `200` | max rows returned (CPU-sorted); `0` = unlimited |
| `showUnknown` | `false` | read-only stat-level list of unowned pids |
| `showOtherInstances` | `false` | include other pi-web instances (read-only) |

## Develop

```bash
cd extensions/aiti-proc-tree
npm install          # vite only (devDependency)
node tools/build-client.mjs
node --test test/core.test.mjs
node tools/deploy.mjs   # copies to ~/.pi/web[-dev]/extensions + reloads
```

Zero runtime dependencies. Server code lives in `index.ts` + `server/`; shared
pure logic is `core.ts` (jiti-transpiled on the server so extension reloads pick it
up — a shared .cjs would be pinned by Node's process-level require/import caches; the
client bundles the same module for formatters).
