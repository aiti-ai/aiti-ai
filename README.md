# AITI Web

[中文文档](https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.zh-CN.md) | [日本語](https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ja.md) | [Русский](https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ru.md)

**AITI Web** (`@aiti-ai/pi-web`) is a browser workbench for the [pi coding agent](https://github.com/earendil-works/pi) — and the base of the [aiti](https://aiti.pw/) tooling ecosystem: page-injected debugging tools, an MCP bridge for AI agents, and a growing library of bundled extensions.

**Try it without installing anything: [demo.aiti.pw](https://demo.aiti.pw/)** — the real UI and the real extension host, running on recorded mock data (no server, no model calls).

The demo source lives in [aiti-ai/aiti-demos](https://github.com/aiti-ai/aiti-demos). The old in-repo `demo/` directory has been removed and is not built here.

### Why this fork?

Upstream [pi-web](https://github.com/agegr/pi-web) is an excellent local UI for pi — but building a full
AI development workbench needs more than a UI: an extension runtime, session tooling around git and
queues, service tunnels for sharing local ports, page-level debugging injection, and deep
AI ↔ page ↔ IDE collaboration. Upstream's architecture didn't leave room for those layers, so this
fork ships them as **70+ bundled extensions** that come with the package — `npm i -g @aiti-ai/pi-web`
and the whole workbench is there, no per-extension installs. Extensions declare the pi-web version they
need (`piWeb.host`), and the extension manager refuses an install/update that requires a newer host —
a pre-release extension can't silently break an older install.

The engine stays pi (shared JSONL sessions, same local configuration), so everything upstream
documents still applies.

The origin story is worth a read: two 15-year-old projects — [TestAgent](https://aiti.pw/extensions/aiti-testagent.html), a Java runtime debugger, and [JustDB](https://justdb.ai), a database IDE — met the AI era, daily development moved onto pi-web, feature by feature it drifted from upstream, and aiti began as its own distribution. Built for real daily use first (commute-time coding, spare-device development, making every spare token count): full story at [aiti.pw/guide/origin.html](https://aiti.pw/guide/origin.html). Docs, the product map, and the story behind the fork live at
[aiti.pw](https://aiti.pw/) ([source](https://github.com/aiti-ai/aiti-docs)).

[中文文档](https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.zh-CN.md) covers the same in Chinese.

![AITI Web displaying a pi session with structured Markdown, tool calls, and project navigation](https://raw.githubusercontent.com/aiti-ai/aiti-ai/main/docs/assets/screenshot.png)

### What's bundled (highlights)

The upstream UI remains; everything below ships as bundled extensions you get out of the box.

- **Sessions & queues** — `session-manager` (cross-project All Sessions manager: kanban, tags, archives, full-text search, fork tooling), `queue-keeper` (edit/export/import/cut-in-line for queued messages), `aiti-recovery` (restart-recovery wizard for interrupted sessions), `aiti-draft-keeper`, `aiti-session-cards` (approval/permission cards)
- **Git toolchain** — `aiti-git-ops` (commit graph, AI-grouped commit plans with rollback, worktrees, branch panel), `aiti-git-review` (Monaco diff workspace with line annotations and AI pre-review), `aiti-git-trace` (AI change tracking timeline)
- **Page-injected debugging (aiti-devtools)** — AI debugging inside any local web app: FAB/HUD, an 8-domain 42-command CDP-like command set, Inspector, and the MCP bridge that lets AI agents talk to the page
- **Multi-agent backends** — Claude Code, Codex, Cursor, CodeBuddy, Qoder, ZCode, OpenCode, Kimi, Gemini, Copilot, iFlow and more (CLI + ACP drivers), with unified login management, sub-agent fleets, and a custom-agent registry
- **Models & usage** — model wizard (catalog search, multi-key rotation, aggregation), availability probing with 429 detection, provider balance/usage reports
- **Ops infrastructure** — `service-tunnels` (expose local ports over DNS/tunnels with auth), extension manager with an online registry, config versioning + crash self-check, backups, event bus, VNC UI environments, mail, IM channels, docs center
- **Reading & interaction** — message intelligence (click-to-quote, scroll nav, anchors), speech in/out, floating dialogs, context meter, prompt library, plan-first workflow, document viewers (docx/xlsx/pdf/pptx), and ~40 more

Beyond the workbench, the [aiti ecosystem](https://aiti.pw/) adds page-injection SDKs for Vite/Vue/Next/React/Svelte, Chrome & IDE extensions, and MCP bridge/server so any AI agent can reach the IDE window — plus one-command Docker images (core/full).


## Features

- **Session workspace**: browse, resume, rename, export, and delete conversations grouped by project, with running state, context usage, cost, and compaction details.
- **Two ways to branch**: **New session** creates an independent session file from an earlier message; **Edit from here** creates a branch inside the current session.
- **Reference another session**: type `#` in the composer, choose a conversation, and include its bounded transcript as historical context in your message.
- **Project file tools**: browse and upload files, inspect Git diffs, and preview source, Markdown, images, audio, PDFs, and DOCX files with automatic refresh.
- **Git worktrees**: switch checkouts from the sidebar while keeping sessions from the same repository grouped together.
- **Web-based configuration**: manage provider login and API keys, models, model tests, plugin packages, and skills without leaving Pi Web.
- **English, Simplified Chinese, Traditional Chinese, Korean, Russian, and Arabic UI**: Pi Web follows the browser language initially. Change it under Settings → General → Language.

## Quick Start

Want to look around first? A static, backend-free copy of this UI is live at **[demo.aiti.pw](https://demo.aiti.pw/)** — same workbench, same extensions, recorded data.

Pi Web requires Node.js 22.19.0 or newer. Check your version with `node --version`, then run:

Bun 1.4+ works as well — same code, faster startup, a smaller footprint and roughly double the
API throughput. `bun --bun` is what puts the app on the Bun runtime; without it the launcher's
`node` shebang keeps everything on Node.

```bash
bun install -g --registry https://registry.npmjs.org @aiti-ai/pi-web
bun --bun "$(command -v pi-web)" # same flags as `pi-web`
```

`pi-web update` recognises a bun global install and updates it with bun, so it
works on a host without npm.

From a checkout the equivalent is `bun --bun node_modules/next/dist/bin/next build --webpack`
followed by `bun --bun node_modules/next/dist/bin/next start`. Extension client bundles are
build products and not in the source tree: after a fresh checkout (and after a git-channel
upgrade) run `npm run local -- --build-only` once to build every extension's client, or
`npm run local -- --build-only --only aiti-cmd,aiti-float` for a subset. Without it the pages
fall back to the built-in UI and the extension panel reports "Client bundle missing".
Development is the one place we
still recommend Node: `next dev` on Bun only works with `--webpack` (Turbopack stalls page
requests there), and that path compiles several times slower than Node+Turbopack. Details,
measurements and the known differences: [Runtime support](https://aiti.pw/guide/runtime.html).

> **Linux build tools (first start):** Pi Web installs the runtime dependencies of its bundled
extensions into `~/.pi/web/node_modules` on first launch. Some of them are native modules
(notably `node-pty`), so install the toolchain first:
>`sudo apt-get install -y build-essential python3` (Debian/Ubuntu), the equivalent for your
distribution, or `xcode-select --install` on macOS. Without it that install fails and the
dependent extensions stay unavailable; the page shows the npm error plus the retry entry
(`POST /api/extensions/reconcile-deps`) instead of hiding them. The install runs in the
background — if it finishes after the server came up, reload the page or use **Reload all**
in the Extensions panel.

```bash
npx @aiti-ai/pi-web@latest
```

The CLI opens a browser after the server is ready. If it does not, open [http://127.0.0.1:30141](http://127.0.0.1:30141). Pi Web listens only on `127.0.0.1` by default.

If no model provider is configured yet, open the **Models** panel to sign in or add an API key.

To install the `pi-web` command globally:

```bash
npm install -g @aiti-ai/pi-web@latest
pi-web
```

Commands:

```bash
pi-web start [options]  # start the server (same as running pi-web with no command)
pi-web version          # print the installed version
pi-web status           # list running servers
pi-web stop [--port N]  # stop a running server
pi-web open [--port N]  # open a running server in the browser
pi-web update [--check] # update a global npm install
```

To update, run `pi-web stop`, then `pi-web update`, then `pi-web start` (or run the same install command again). To uninstall, run `npm uninstall -g @aiti-ai/pi-web`.

## Configuration

For port and hostname, command-line options override the corresponding environment variables. Either `--no-open` or `PI_WEB_NO_OPEN=1` disables automatic browser opening. Run `pi-web --help` (or `-h`) to print startup options and exit without starting the server. Unknown options exit with an error.

| Option or environment variable | Purpose | Default |
| --- | --- | --- |
| `--help`, `-h` | Print startup options and exit | — |
| `--port <port>`, `-p <port>`, or `PORT` | Server port | `30141` |
| `--hostname <host>`, `-H <host>`, or `PI_WEB_HOSTNAME` | Bind hostname | `127.0.0.1` |
| `--no-open` or `PI_WEB_NO_OPEN=1` | Do not open a browser automatically | Browser opens |
| `PI_WEB_APP_NAME` | PWA manifest `name` and `short_name`; surrounding whitespace is trimmed, empty values use the default | `Pi Web` |
| `PI_WEB_SKIP_VERSION_CHECK=1` | Disable Pi Web update checks | Unset |
| `PI_WEB_ALLOWED_HOSTS` | Additional exact proxy or custom hostnames, comma-separated | Unset |
| `PI_WEB_FRAME_ANCESTORS` | Other origins allowed to embed Pi Web in an iframe, comma-separated CSP sources such as `https://portal.example` or `http://localhost:*` | Same origin only |
| `PI_WEB_WORKTREE_BASE_SUFFIX` | Suffix of the folder new worktrees are created in | `-worktrees` |
| `PI_WEB_PASSWORD` | Enable browser password login; API clients may use Basic Auth with username `pi` | Authentication disabled |
| `PI_WEB_IDLE_TIMEOUT_MS` | Session idle timeout in milliseconds, up to `2147483647`; `0` disables idle shutdown; invalid or out-of-range values use the default | `600000` (10 min) |
| `PI_WEB_SHUTDOWN_DEADLINE_MS` | How long extensions get to handle `session_shutdown` before a closing session is disposed anyway, in milliseconds up to `2147483647`; `0`, invalid or out-of-range values use the default | `5000` (5 s) |
| `PI_CODEMODE_MAX_WORKERS` | pi's limit on codemode scripts running at once, shared by every session and subagent in the server; pi's own default is `2`, and pi-web sets `8` when the variable is unset or empty. Each script may use up to 256 MB | `8` |

Set `PI_WEB_APP_NAME` before starting the server (for example, `PI_WEB_APP_NAME='Work Pi' pi-web`). After changing it, restart the server to serve the new manifest; no rebuild is required. Updates to the name of an already installed PWA are managed by the browser and are not guaranteed to appear immediately. This does not change the page title or icons.

For example:

```bash
pi-web --help
pi-web -p 8080 -H 0.0.0.0 --no-open
```

### Remote Access

Binding to a non-loopback address exposes an agent that can execute high-privilege actions. On a trusted LAN, require a long random password:

```bash
PI_WEB_PASSWORD='a-long-random-password' pi-web --hostname 0.0.0.0
```

Password authentication does not encrypt the connection. Do not expose Pi Web over plain HTTP to the internet; use HTTPS through a trusted reverse proxy or a trusted VPN. If a reverse proxy sends an external hostname, add that exact name to `PI_WEB_ALLOWED_HOSTS`. This allow-list does not change the address Pi Web binds to.

With many chats, terminals or file previews active at once, plain HTTP limits the browser to six connections and requests start to wait; see [Serving Pi Web over HTTP/2](./docs/http2.md).

### Docker

Each release publishes `core` and `full` images to Docker Hub (`aitiai/pi-web`), GHCR and Aliyun ACR, and a thin GHCR image to `ghcr.io/aiti-ai/aiti-ai`. See [docker/README.md](./docker/README.md) for the official images (ports, volumes, phases), and [Running Pi Web in Docker](./docs/docker.md) to build the application image from this checkout and run it with Compose.

### HTTP Proxy

Server-side model and API requests honor the standard `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` environment variables.

On macOS or Linux:

```bash
HTTP_PROXY=http://127.0.0.1:7890 \
HTTPS_PROXY=http://127.0.0.1:7890 \
NO_PROXY=localhost,127.0.0.1 \
npx @aiti-ai/pi-web@latest
```

On Windows PowerShell:

```powershell
$env:HTTP_PROXY = "http://127.0.0.1:7890"
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
$env:NO_PROXY = "localhost,127.0.0.1"
npx @aiti-ai/pi-web@latest
```

## Notes

- **Versions**: releases carry a Debian-style build suffix — `X.Y.Z-aiti.N`, where `X.Y.Z` is the upstream core version the build is based on and `N` counts fork rebuilds. Ordering follows dpkg semantics, not strict semver (`0.22.1-aiti.2 > 0.22.1-aiti.1 > 0.22.1`; `0.22.2 > 0.22.1-aiti.3`).
- **Agent data**: Pi Web reads pi data from `~/.pi/agent` by default, including session files under `sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`. Set `PI_CODING_AGENT_DIR` to use another pi agent directory.
- **Filesystem access**: Pi Web must be able to read the agent data directory and the working directories recorded by its sessions. Run Pi Web in the same filesystem environment as pi when sharing existing sessions.
- **Shared configuration**: the Models panel uses pi's model, settings, and credential storage, so changes are visible to both interfaces. An open session applies a saved edit of its model when you select the model again.
- **File access boundary**: the file browser is limited to working directories selected in Pi Web and project or session roots it already knows about; it is not a general filesystem browser.
- **Git worktrees**: see [Worktrees in Pi Web](https://github.com/aiti-ai/aiti-ai/blob/main/docs/worktrees.md) for switcher visibility, worktree creation, and removal behavior.
- **Web cards for extensions**: a pi extension can draw its tool calls and commands as cards in the chat or a side tab, and keeps its TUI in the pi CLI. Try the two examples, then start a new session; it tells you what to run:

  ```bash
  pi install npm:@aiti-ai/pi-ask-user
  pi install npm:@agegr/pi-tic-tac-toe
  ```

  `/ask-user-demo` has the agent ask you multiple-choice questions in a card; `/tic-tac-toe` opens a board you play against the agent. Writing your own: [Integration Hooks](./docs/integrations.md#web-cards-for-extension-tools-and-commands).
- **pi plugins**: plugins written for the pi CLI work as they are. How to install them, where they show up, and what differs from the terminal: [Using pi Plugins in Pi Web](./docs/pi-plugins.md).
- **Integration hooks**: apps that embed Pi Web can replace the session row's context menu, and server-side pi extensions can keep a session from idle shutdown; see [Integration Hooks](./docs/integrations.md).

### Bundled pi plugins

Pi Web declares first-party pi plugins in your pi settings (`~/.pi/agent/settings.json` →
`packages`) and pi's own package manager installs them into its managed npm directory
(`~/.pi/agent/npm`). On first startup it registers these three, with pinned versions from
`pi-plugins.manifest.json`:

- `@aiti-ai/pi-models-combo` — model aggregation and multi-key rotation
- `@aiti-ai/pi-git-trace` — AI change tracing in git
- `@aiti-ai/pi-web-bridge` — pi ↔ aiti-bridge connectivity

Three more are declared by the extension that needs them (its package.json
`piWeb.piPlugins`), written into the same settings when that extension is enabled or its
shared dependencies reconcile:

- `@aiti-ai/pi-cmd-log` — full bash output logging (aiti-cmd-log)
- `@aiti-ai/pi-secret-vault` — encrypted secret vault (aiti-secret-vault)
- `@aiti-ai/pi-subagents` — sub-agent delegation engine (aiti-subagents)

Because the declarations live in your pi settings, the same install is loaded by the pi
TUI, Pi Web sessions and spawned pi CLI sessions alike — one install, every surface.
Subsequent startups skip npm entirely (a fingerprint ledger makes it a no-op); npm runs
again only when a Pi Web upgrade changes the pinned versions. The install streams progress
to the terminal and never blocks startup: if it fails (offline, registry unreachable) the
declarations persist and pi retries the install on its next start.

The provisioner never touches package entries it did not add (an entry resolving to the
same package name is left alone, in any version or local-path form), and an entry you
removed via `pi remove` is not re-added until the next Pi Web upgrade. To opt out
entirely, set `AITI_SKIP_PI_PLUGINS=1`; `AITI_PI_PLUGINS_REGISTRY` overrides the npm
registry for the installs. `@aiti-ai/pi-plan-sandbox` is in development and ships in the
manifest with `auto: false` — install it manually with
`pi install npm:@aiti-ai/pi-plan-sandbox@0.1.7` if you want to try it. `@aiti-ai/pi-secret-vault`
is the optional encrypted persistent edition: the `aiti-secret-vault` extension declares it
(`auto: false` in the manifest), so it installs when that extension is enabled. Install it
or `pi-secret-mask`, not both (the same-session handshake makes mask yield when both are present).

### Downstream Session Context Menu

Electron wrappers and other downstream integrations can provide a session-row
context menu without patching `SessionSidebar`. Listen for the cancelable
`pi-web:session-row-contextmenu` browser event and call `preventDefault()`
synchronously when the integration will handle it:

```js
window.addEventListener("pi-web:session-row-contextmenu", (event) => {
  event.preventDefault();
  const { id, path, cwd, name, clientX, clientY, refresh } = event.detail;

  void openSessionMenu({ id, path, cwd, name, clientX, clientY }).then((changed) => {
    if (changed) refresh();
  });
});
```

The detail object contains `id`, `path`, `cwd`, optional `name`, pointer
coordinates, and a `refresh()` callback for actions that change the session
list. If no listener cancels the extension event, Pi Web opens its built-in
session menu (pin, rename, fork, mark read or unread, archive, open in new
tab, delete) at the pointer instead of the browser's native context menu.
The row's `⋯` button always opens the built-in menu and does not dispatch the
event. Sessions not yet saved to disk get no built-in menu, so the native one
still appears for them. This hook is browser-side and independent of Pi agent
extensions.

### Extension Session Liveness

Server-side Pi extensions with detached work can prevent automatic idle
session eviction through the versioned global registry:

```js
const liveness = globalThis[Symbol.for("@aiti-ai/pi-web/session-liveness/v1")];
const release = liveness?.version === 1
  ? liveness.register({
      name: "my-extension",
      sessionId,
      sessionFile: sessionFile || undefined,
      isActive: () => detachedJobs.size > 0,
    })
  : () => {};
```

Register once per active extension session and call the returned idempotent
`release` function on session shutdown, replacement, or reload. `isActive`
must be synchronous, cheap, and scoped to the supplied exact session id or
file. Provider errors fail safe by preserving that session. This lease only
affects automatic idle eviction; explicit shutdown and Stop fallback cleanup
still take precedence.

## Development

```bash
npm install
npm run setup   # apply patches/ and link the in-repo @aiti-ai/ext-shared
npm run dev
```

Re-run `npm run setup` any time `node_modules` is rebuilt (a fresh `npm install`, a wipe, or a checkout where it was never linked). The `node_modules/@aiti-ai/ext-shared -> extensions/_shared` link is a git-ignored machine-local artifact: npm recreates `node_modules/@aiti-ai/` empty on reinstall, and without the link every `@aiti-ai/ext-shared/*` import fails at build time with `Module not found` even though the subpath export exists in `extensions/_shared/package.json`.

The development server runs at [http://127.0.0.1:30141](http://127.0.0.1:30141). Run the common checks with:

```bash
npm test
node_modules/.bin/tsc --noEmit
npm run lint
```

Do not run `next build` or `npm run build` during normal development. It writes to `.next/` and can interfere with the development server; leave builds for release work.

The bundled extension tier is this fork's main addition: read [docs/extensions.md](https://github.com/aiti-ai/aiti-ai/blob/main/docs/extensions.md) for the package contract (source tiers, `piWeb` manifest, slots, services, data tiers, build and deploy), and [docs/fork-divergences.md](https://github.com/aiti-ai/aiti-ai/blob/main/docs/fork-divergences.md) for the intentional differences from upstream.

Before starting on a feature, read [Contributing](https://github.com/aiti-ai/aiti-ai/blob/main/CONTRIBUTING.md) for what is in scope and the pull request checklist.

Contributor guides: [Documentation index](https://github.com/aiti-ai/aiti-ai/blob/main/docs/index.md), [Extensions](https://github.com/aiti-ai/aiti-ai/blob/main/docs/extensions.md), [Fork divergences](https://github.com/aiti-ai/aiti-ai/blob/main/docs/fork-divergences.md), [Internationalization](https://github.com/aiti-ai/aiti-ai/blob/main/docs/i18n.md).

## Repository Layout

```text
app/             Next.js UI and API routes
components/      React UI components
hooks/           Client state and interaction hooks
lib/             Session, agent, model, file, Git, and security logic
public/          Static assets and PWA files
bin/             npm CLI entrypoint and launch option parsing
extensions/      Bundled extension tier (70+ packages)
packages/        aiti-devtools injection packages and shared libraries
pi-plugins/      First-party pi plugins
integrations/    VS Code, browser, OpenClaw, OpenCode, DSH, desktop front ends
docker/          core/full images, entrypoint, smoke and E2E helpers
docs/            Documentation: start at docs/index.md
```

See **[ARCHITECTURE.md](https://github.com/aiti-ai/aiti-ai/blob/main/ARCHITECTURE.md)** ([中文](https://github.com/aiti-ai/aiti-ai/blob/main/ARCHITECTURE.zh-CN.md)) for the full architecture map — including the bundled extension structure (anatomy, kinds, registration slots, loading & priority, runtime-dependency reconcile) — and [AGENTS.md](https://github.com/aiti-ai/aiti-ai/blob/main/AGENTS.md) for development notes.

## Acknowledgements

Built on [pi](https://github.com/earendil-works/pi) and upstream [pi-web](https://github.com/agegr/pi-web). Sub-agent delegation comes from [pi-subagents](https://github.com/nicobailon/pi-subagents), shipped as the `@aiti-ai/pi-subagents` fork; IM channel access comes from [cc-connect](https://github.com/chenhg5/cc-connect), hosted by the `aiti-channels` extension.

## License

[MIT](https://github.com/aiti-ai/aiti-ai/blob/main/LICENSE)
