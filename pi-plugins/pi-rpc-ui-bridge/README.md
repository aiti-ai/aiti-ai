# @aiti-ai/pi-rpc-ui-bridge

Browser-answerable `ctx.ui.custom` for terminal-less pi hosts. Installed as a pi
plugin; engages **only** when the host injects `PI_RPC_UI_SOCKET`.

`pi --mode rpc` subprocesses hard-code `ctx.ui.custom()` to `undefined` and never
bind mode `"tui"`, so every documented guard (pi-ask-user's *"Questions need an
interactive session"*) declines and component UIs — `ask_user` questionnaires,
tic-tac-toe boards, anything built on `ctx.ui.custom` — are dead. This layer
patches `AgentSession.bindExtensions` (a public typed API whose class pi shares
with the process via its jiti alias) to report mode `"tui"` and replace only
`custom()` with a delegate that renders the component headlessly and hands it to
the host over a dedicated socket. `select`/`confirm`/`input`/`editor` keep the
upstream rpc frames.

## Install

```bash
pi install @aiti-ai/pi-rpc-ui-bridge
```

or add it as a dependency of your host package. There is no configuration, no
settings entry, and no effect on sessions that do not carry the env marker — a
plain terminal TUI, or any unrelated pi program, is never patched at all.

## Usage (host side)

Spawn pi with the `-e` entry and one env var, then serve the socket:

```js
import { createServer } from "node:net";
import { createRequire } from "node:module";

const require_ = createRequire(import.meta.url);
const entry = require_.resolve("@aiti-ai/pi-rpc-ui-bridge/entry");
const socketPath = "/tmp/aiti-ui-<session>.sock";

const server = createServer((client) => {
  // JSONL both ways; frame shapes below
});
server.listen(socketPath, () => {
  const child = spawn("pi", ["--mode", "rpc", "-e", entry, "--session", sessionFile], {
    env: { ...process.env, PI_RPC_UI_SOCKET: socketPath },
    stdio: ["pipe", "pipe", "pipe"],
  });
});
```

That is the whole contract: **start with the env var, and the layer engages.**
Disable per-spawn with `PI_RPC_UI_BRIDGE_ENTRY` unset plus `AITI_PI_SUBPROCESS_UI_BRIDGE=0`
(the latter is the aiti spawn backend's own switch).

## Frames (JSONL, one object per line)

Host → layer (answers):

```jsonc
{ "id": "<request id>", "kind": "accepted" }                             // transport took the frame
{ "id": "<request id>", "kind": "declined" }                             // no page right now → terminal fallback
{ "id": "<request id>", "kind": "declined" }                             // id-less = decline ALL (transport died)
{ "id": "<request id>", "kind": "input",   "data": "…" }                 // ANSI-panel keystrokes → handleInput
{ "id": "<request id>", "kind": "result",  "value": … }                  // claimed card's done(value)
{ "id": "<request id>", "kind": "message", "message": … }                // card send → onMessage
```

Layer → host (frames, same shapes as pi-web's session event stream — a page can
consume both worlds with one code path):

```jsonc
// open / re-render (same id re-sent = update; the page upserts by id)
{ "type": "extension_ui_request", "id": "<uuid>", "method": "custom",
  "lines": ["…ansi…"],                                   // always present: headless render(width)
  "webCard": { "source": "<module text ≤2MB>", "props": … }, // optional upgrade: claimed card
  "placement": "float" | "panel", "toolCallId": "…", "toolName": "…" }
// close (component done, overflow, or session shutdown)
{ "type": "extension_ui_request", "id": "<uuid>", "method": "custom", "lines": [], "closed": true }
```

`answer ack` protocol: after the first frame for a request the layer expects an
`accepted` (or `declined`) within 250 ms — a one-shot guard, not polling. No ack
means no taker, and the delegate falls back to the original `custom()`
(terminal rendering in a real TUI; the upstream no-op in rpc mode).

## Programmatic API

For hosts that run sessions in-process (SDK-based) the package also exports
`installRpcUiBridge(pi)` / `activate()` / `deactivate()` / `isInstalled()` and
the channel constants (`REQ_CHANNEL`, `RES_CHANNEL`, `CLOSED_CHANNEL`) — same
semantics, pi.events instead of a socket. `installRpcUiBridge` engages
immediately only under `PI_RPC_UI_SOCKET`; `activate()`/`deactivate()` are for
hosts with their own lifecycle (e.g. a bridge that comes up and goes down).

## Known limits

- the fallback path (original custom) does not emit `ui_prompt_start/end`;
- `setWidget` component factories stay ignored in rpc subprocesses (string
  arrays work as upstream);
- a command card's `entry` resolves by unique match against the loaded
  extensions' roots, not against a precise "command is running" scope.

License MIT.
