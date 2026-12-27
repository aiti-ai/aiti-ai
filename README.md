<h1 align="center">
  <a href="https://aiti.pw"><img src="https://aiti.pw/logo.svg" alt="aiti" width="64" valign="middle" /></a> AITI Web
</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@aiti-ai/pi-web"><img src="https://img.shields.io/npm/v/@aiti-ai/pi-web?style=flat&amp;color=08C" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@aiti-ai/pi-web"><img src="https://img.shields.io/npm/dm/@aiti-ai/pi-web?style=flat&amp;color=08C" alt="npm downloads" /></a>
  <a href="https://github.com/aiti-ai/aiti-ai"><img src="https://img.shields.io/github/stars/aiti-ai/aiti-ai?style=flat&amp;color=08C&amp;label=%E2%98%85" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/license-MIT-08C?style=flat" alt="License: MIT" />
  <img src="https://img.shields.io/badge/Linux%20%7C%20macOS%20%7C%20Windows-4493F8?style=flat-square" alt="Supported platforms: Linux, macOS, Windows" />
  <a href="https://aiti.pw"><img src="https://img.shields.io/badge/docs-aiti.pw-08C?style=flat" alt="Documentation" /></a>
</p>

<p align="center">
  <sub><a href="https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.zh-CN.md">中文</a> · <a href="https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ja.md">日本語</a> · <a href="https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ru.md">Русский</a></sub>
</p>

<h2 align="center">Your self-hosted AI dev workbench.</h2>

<p align="center">
  Run pi, Claude Code, Codex, Qoder and any ACP agent side by side in one browser panel.
  70+ extensions are built in: model management, secret masking, terminal / VNC / RDP,
  IM remote control, service tunnels, sub-agents and a page-debugging toolchain.
  One command to install, browser-first, your data stays on your machine.
</p>

<h3 align="center"><a href="#install"><ins>Install</ins></a> &nbsp;·&nbsp; <a href="https://demo.aiti.pw"><ins>Live demo →</ins></a> &nbsp;·&nbsp; <a href="https://aiti.pw"><ins>Docs →</ins></a></h3>

<p align="center">
  <img src="https://aiti.pw/images/en/home/hero.png" alt="AITI Web showing a pi session with Markdown, tool calls, and project navigation" width="960" />
</p>

## Features

<table>
<tr>
<td width="50%" valign="top">

### Multi-agent, one panel

pi, Claude Code, Codex, Qoder, Cursor, CodeBuddy, ZCode, OpenCode, Kimi, Gemini, Copilot, iFlow or any ACP agent in one session list. History is not a fossil: click and it comes back alive.

[Session manager →](https://aiti.pw/extensions/session-manager.html)

</td>
<td width="50%" valign="top">

### Model management, end to end

Add wizard with catalog search and paste-a-URL reverse matching, multi-key sticky rotation, model aggregation, availability probing with 429 detection and recovery prediction, provider balance reports.

[Models docs →](https://aiti.pw/extensions/aiti-model-wizard.html)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Paste-safe by default

Tokens and keys pasted into a prompt become placeholders before they reach the model, and are restored to real values when a tool runs. Paste freely, leak nothing. Chinese keywords included.

[Install →](https://aiti.pw/guide/install.html)

</td>
<td width="50%" valign="top">

### 70+ extensions, zero setup

Sessions, git, terminal, VNC, RDP, IM channels, tunnels, speech, document viewers, prompts, usage dashboards… all bundled: `npm i -g` and the workbench is there, no per-extension installs.

[Extension registry →](https://aiti.pw/extensions/)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Terminal · VNC · RDP

A real PTY command terminal, a headless virtual display with browser VNC, and RDP remote desktop right in the browser. No monitor, still a stage.

[aiti-cmd →](https://aiti.pw/extensions/aiti-cmd.html)

</td>
<td width="50%" valign="top">

### Remote-control from IM

DingTalk, Feishu and WeChat plug into the workbench. Step away from the desk and the agent keeps working and reporting in the group chat.

[aiti-channels →](https://aiti.pw/extensions/aiti-channels.html)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Service tunnels

Local ports are discovered automatically and exposed over authenticated HTTP/HTTPS/TCP tunnels (TOTP), with one-click remote-debugger injection.

[service-tunnels →](https://aiti.pw/extensions/service-tunnels.html)

</td>
<td width="50%" valign="top">

### Sub-agent fleets

Dispatch a task in one sentence: scout, worker, reviewer and oracle agents run in parallel or as a pipeline, with a Fleet panel tracking progress.

[aiti-subagents →](https://aiti.pw/extensions/aiti-subagents.html)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Dev lineage

Git records *what* changed; lineage records *why*: every line is attributable to a session, prompt, plan and action. Reviewable, rollback-able, searchable.

[aiti-git-review →](https://aiti.pw/extensions/aiti-git-review.html)

</td>
<td width="50%" valign="top">

### Config safety net

When AI or a human breaks a config: see the diff, roll back in one click. If the system itself crashes, a command-line watchdog recovers it without depending on the broken system.

[aiti-configs →](https://aiti.pw/extensions/aiti-configs.html)

</td>
</tr>
</table>

**Also in the box:**

- **Page-injected debugging (aiti-devtools)**: AI debugging inside any local web app, with Vite / webpack / Nuxt / Astro plugins, an inspector, a CDP-like command set, and an MCP bridge between agents and pages.
- **Session manager**: cross-project All Sessions, kanban, tags, archives, full-text search and fork tooling.
- **Queue and drafts**: edit, export, import or cut in line for queued messages; draft protection.
- **Speech in and out**: sentence-by-sentence read-aloud with highlight tracking, plus polyphone-aware Chinese TTS.
- **Document viewers**: docx, xlsx, pdf, pptx previews next to the agent that made them.
- **Pair, share and file drop**: send messages and files between pages, phone and agents; share a snippet to public hosts with automatic masking.
- **Video studio**: write `scene.json` once and let AI produce replayable demo videos with TTS narration and subtitles.
- **Usage and context meters**: token dashboards, provider balance, context ratio bar.
- **Worktrees, git review and trace**: parallel checkouts, Monaco diff review with line annotations, AI change timeline.
- **Config versioning, backups, event bus, VNC environments, mail, IM channels, docs center** and ~40 more.

## Works with your agents

Works with the agents you already use, and **any ACP agent**.

<p>
  <a href="https://pi.dev"><kbd>Pi</kbd></a> &nbsp;
  <a href="https://docs.anthropic.com/claude/docs/claude-code"><kbd>Claude Code</kbd></a> &nbsp;
  <a href="https://github.com/openai/codex"><kbd>Codex</kbd></a> &nbsp;
  <a href="https://cursor.com/cli"><kbd>Cursor</kbd></a> &nbsp;
  <a href="https://www.codebuddy.ai/cli"><kbd>CodeBuddy</kbd></a> &nbsp;
  <a href="https://qoder.com"><kbd>Qoder</kbd></a> &nbsp;
  <a href="https://zcode.z.ai/en/docs"><kbd>ZCode</kbd></a> &nbsp;
  <a href="https://opencode.ai/docs/cli/"><kbd>OpenCode</kbd></a> &nbsp;
  <a href="https://www.kimi.com/code/docs/en/kimi-code-cli/getting-started.html"><kbd>Kimi</kbd></a> &nbsp;
  <a href="https://github.com/google-gemini/gemini-cli"><kbd>Gemini</kbd></a> &nbsp;
  <a href="https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli"><kbd>GitHub Copilot</kbd></a> &nbsp;
  <a href="https://iflow.cn"><kbd>iFlow</kbd></a> &nbsp;
  <kbd>+ any ACP agent</kbd>
</p>

## Agent skills

The repo ships agent skills for the [skills.sh](https://skills.sh) ecosystem, usable by Claude Code, Cursor, Codex, pi and other agents:

```bash
# Install from the GitHub repository (interactive picker)
npx skills add aiti-ai/aiti-ai

# Pick skills and agents explicitly
npx skills add aiti-ai/aiti-ai --skill ppt-deck -a claude-code
```

| Skill | Purpose |
|---|---|
| [`ppt-deck`](./skills/ppt-deck) | Author a 16:9 HTML slide deck and export it to editable or image PPTX |
| [`chinese-tts-spoken-text`](./skills/chinese-tts-spoken-text) | Rewrite Chinese copy into TTS-friendly spoken text (polyphone disambiguation) |
| `video-authoring` | Author `scene.json` demo scripts and record deterministic demo videos |
| `extension-ui` | Operate the aiti-video-studio panel in the browser |
| `media-transcribe` | Transcribe audio/video into timestamped text and `srt`/`vtt` sidecars |
| `containers-ops` | Container troubleshooting with aiti-containers (docker / podman / nerdctl) |
| `pre-review` | AI pre-review of git changes with aiti-git-review |
| `model-wizard` | Search providers, fill tokens, test connectivity and write `models.json` |
| `model-params-fill` | Look up authoritative model parameters and fill them back into the model wizard |
| `ui-env-setup` | Pick the display mode (desktop / headless / virtual display) for UI work |
| `windows-virtual-display` | Install or repair the IddCx virtual display on Windows |

Full catalog (locations, examples, docs links): [`skills/README.md`](./skills/README.md).

The npm package ships the standalone skills under `skills/`, so after `npm install @aiti-ai/pi-web` you can also run `npx skills sync`. Requires Node.js 22.20+ for the `skills` CLI.

## Install

**npm / npx** (Node.js ≥ 22.19.0)

```bash
npm install -g @aiti-ai/pi-web@latest
pi-web                      # opens the browser when the server is ready
npx @aiti-ai/pi-web@latest   # no global install
```

**Bun** (1.4+)

```bash
bun install -g --registry https://registry.npmjs.org @aiti-ai/pi-web
bun --bun "$(command -v pi-web)"
```

**Docker** (`core` and `full` images, published as `aitiai/pi-web`)

```bash
docker run -d --name aiti --init -p 30144:30141 \
  -v aiti_data:/opt/aiti/data -v aiti_agent:/opt/aiti/agent \
  -v ~/my-project:/workspace aitiai/pi-web:core
# open http://localhost:30144
```

**One-line scripts**

```bash
curl -fsSL https://aiti.pw/install.sh | sh                  # macOS / Linux
irm https://aiti.pw/install.ps1 | iex                        # Windows PowerShell
```

**From source**: see [Development](#development). Full options and requirements: [Install guide](https://aiti.pw/guide/install.html).

If no model provider is configured yet, open the **Models** panel to sign in or add an API key. Pi Web listens on `127.0.0.1` by default.

## Documentation

- **[aiti.pw](https://aiti.pw/)** — product docs, guides and the [features tour](https://aiti.pw/guide/features.html)
- **[Extension registry](https://aiti.pw/extensions/)** — every bundled extension, browsable by category
- **[aiti-devtools](https://aiti.pw/devtools/)** — page-injected AI debugging: injection SDKs, MCP bridge, IDE plugins
- **[Product matrix](https://aiti.pw/products/)** and **[roadmap](https://aiti.pw/roadmaps/master-plan.html)**
- **[ARCHITECTURE.md](./ARCHITECTURE.md)** ([中文](./ARCHITECTURE.zh-CN.md)) and **[docs/index.md](./docs/index.md)**
- **[Releases](https://github.com/aiti-ai/aiti-ai/releases)** and [changelog](https://aiti.pw/changelogs/)

## Why aiti?

Upstream [pi-web](https://github.com/agegr/pi-web) is an excellent local UI for pi. Building a full AI development workbench needs more than a UI, though: an extension runtime, session tooling around git and queues, service tunnels, page-level debugging injection, and deep AI ↔ page ↔ IDE collaboration. Upstream's architecture didn't leave room for those layers, so this fork ships them as **70+ bundled extensions** that come with the package.

- **Same engine, same sessions** — the engine stays pi, with shared JSONL sessions and the same local configuration, so everything upstream documents still applies. pi CLI and pi IDE extensions operate the same sessions.
- **Batteries included** — one install brings the whole workbench; extensions declare the host version they need (`piWeb.host`), and the extension manager refuses an install that requires a newer host, so a pre-release extension can't silently break an older install.
- **Beyond the browser tab** — devtools injection into Vite/Vue/Next/Svelte apps, an MCP bridge, Chrome and IDE extensions, and Docker images mean any AI agent can reach the workbench window.

The origin story is worth a read: two 15-year-old projects, [TestAgent](https://aiti.pw/extensions/aiti-testagent.html) (a Java runtime debugger) and [JustDB](https://justdb.ai) (a database IDE), met the AI era, daily development moved onto pi-web, and aiti began as its own distribution. Full story: [aiti.pw/guide/origin.html](https://aiti.pw/guide/origin.html).

## Configuration

Command-line options override the corresponding environment variables.

| Option or environment variable | Purpose | Default |
| --- | --- | --- |
| `--port <port>`, `-p <port>`, or `PORT` | Server port | `30141` |
| `--hostname <host>`, `-H <host>`, or `PI_WEB_HOSTNAME` | Bind hostname | `127.0.0.1` |
| `--no-open` or `PI_WEB_NO_OPEN=1` | Do not open a browser automatically | Browser opens |
| `PI_WEB_PASSWORD` | Enable browser password login; API clients may use Basic Auth with username `pi` | Authentication disabled |
| `PI_WEB_ALLOWED_HOSTS` | Additional exact proxy or custom hostnames, comma-separated | Unset |
| `PI_WEB_IDLE_TIMEOUT_MS` | Session idle timeout in milliseconds; `0` disables idle shutdown | `600000` (10 min) |

> **Remote access:** binding to a non-loopback address exposes an agent that can execute high-privilege actions. On a trusted LAN, require a long random password. Password auth does not encrypt the connection: use HTTPS through a trusted reverse proxy or a VPN, never plain HTTP to the internet. If a proxy sends an external hostname, add that exact name to `PI_WEB_ALLOWED_HOSTS`.

<details>
<summary><b>Full option reference</b></summary>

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

The same reference lives at [aiti.pw/guide/env-vars.html](https://aiti.pw/guide/env-vars.html).

</details>

## Bundled pi plugins

Pi Web declares first-party pi plugins in your pi settings (`~/.pi/agent/settings.json` → `packages`), and pi's own package manager installs them into its managed npm directory (`~/.pi/agent/npm`). On first startup it registers these three, with pinned versions from `pi-plugins.manifest.json`:

- `@aiti-ai/pi-models-combo` — model aggregation and multi-key rotation
- `@aiti-ai/pi-git-trace` — AI change tracing in git
- `@aiti-ai/pi-web-bridge` — pi ↔ aiti-bridge connectivity

Three more are declared by the extension that needs them (its package.json `piWeb.piPlugins`), written into the same settings when that extension is enabled or its shared dependencies reconcile:

- `@aiti-ai/pi-cmd-log` — full bash output logging (aiti-cmd-log)
- `@aiti-ai/pi-secret-vault` — encrypted secret vault (aiti-secret-vault)
- `@aiti-ai/pi-subagents` — sub-agent delegation engine (aiti-subagents)

Because the declarations live in your pi settings, the same install is loaded by the pi TUI, Pi Web sessions and spawned pi CLI sessions alike: one install, every surface. Subsequent startups skip npm entirely (a fingerprint ledger makes it a no-op); npm runs again only when a Pi Web upgrade changes the pinned versions. The install streams progress to the terminal and never blocks startup: if it fails (offline, registry unreachable), the declarations persist and pi retries on its next start.

The provisioner never touches package entries it did not add (an entry resolving to the same package name is left alone, in any version or local-path form), and an entry you removed via `pi remove` is not re-added until the next Pi Web upgrade. To opt out entirely, set `AITI_SKIP_PI_PLUGINS=1`; `AITI_PI_PLUGINS_REGISTRY` overrides the npm registry for the installs. `@aiti-ai/pi-plan-sandbox` is in development and ships in the manifest with `auto: false` — install it manually with `pi install npm:@aiti-ai/pi-plan-sandbox@0.1.7` if you want to try it. `@aiti-ai/pi-secret-vault` is the optional encrypted persistent edition: the `aiti-secret-vault` extension declares it (`auto: false` in the manifest), so it installs when that extension is enabled. Install it or `pi-secret-mask`, not both (the same-session handshake makes mask yield when both are present).

## Notes

- **Versions**: releases carry a Debian-style build suffix — `X.Y.Z-aiti.N`, where `X.Y.Z` is the upstream core version and `N` counts fork rebuilds. Ordering follows dpkg semantics, not strict semver (`0.22.1-aiti.2 > 0.22.1-aiti.1 > 0.22.1`; `0.22.2 > 0.22.1-aiti.3`).
- **Agent data**: Pi Web reads pi data from `~/.pi/agent` by default, including session files under `sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`. Set `PI_CODING_AGENT_DIR` to use another pi agent directory.
- **Filesystem access**: Pi Web must read the agent data directory and the working directories recorded by its sessions. Run it in the same filesystem environment as pi when sharing existing sessions.
- **Shared configuration**: the Models panel uses pi's model, settings and credential storage, so changes are visible to both interfaces. An open session applies a saved model edit when you select the model again.
- **File access boundary**: the file browser is limited to working directories selected in Pi Web and project or session roots it already knows; it is not a general filesystem browser.
- **Git worktrees**: see [Worktrees in Pi Web](./docs/worktrees.md) for switcher visibility, creation and removal behavior.
- **HTTP/2**: with many chats, terminals or previews active, plain HTTP hits the browser's six-connection limit; see [Serving Pi Web over HTTP/2](./docs/http2.md).
- **Proxy**: server-side model and API requests honor `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`.
- **Integration hooks**: downstream apps and extension authors can hook the session-row context menu, keep detached work alive across idle eviction, draw extension tool calls as web cards, and use pi CLI plugins as they are. See [Integration Hooks](./docs/integrations.md) and [Using pi Plugins in Pi Web](./docs/pi-plugins.md).

## Development

```bash
npm install
npm run setup   # apply patches/ and link the in-repo @aiti-ai/ext-shared
npm run dev
```

The development server runs at [http://127.0.0.1:30141](http://127.0.0.1:30141).

Re-run `npm run setup` any time `node_modules` is rebuilt (a fresh `npm install`, a wipe, or a checkout where it was never linked). The `node_modules/@aiti-ai/ext-shared -> extensions/_shared` link is a git-ignored machine-local artifact: npm recreates `node_modules/@aiti-ai/` empty on reinstall, and without the link every `@aiti-ai/ext-shared/*` import fails at build time with `Module not found`, even though the subpath export exists in `extensions/_shared/package.json`.

Run the common checks with:

```bash
npm test
node_modules/.bin/tsc --noEmit
npm run lint
```

Do not run `next build` or `npm run build` during normal development. It writes to `.next/` and can interfere with the development server; leave builds for release work.

The bundled extension tier is this fork's main addition: read [docs/extensions.md](./docs/extensions.md) for the package contract (source tiers, `piWeb` manifest, slots, services, data tiers, build and deploy) and [docs/fork-divergences.md](./docs/fork-divergences.md) for intentional differences from upstream. Before starting a feature, read [CONTRIBUTING.md](./CONTRIBUTING.md) for scope and the pull request checklist. More: [Documentation index](./docs/index.md), [Internationalization](./docs/i18n.md).

## Repository layout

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

See [ARCHITECTURE.md](./ARCHITECTURE.md) ([中文](./ARCHITECTURE.zh-CN.md)) for the full architecture map, and [AGENTS.md](./AGENTS.md) for development notes.

## Acknowledgements

Built on [pi](https://github.com/earendil-works/pi) and upstream [pi-web](https://github.com/agegr/pi-web). Sub-agent delegation comes from [pi-subagents](https://github.com/nicobailon/pi-subagents), shipped as the `@aiti-ai/pi-subagents` fork; IM channel access comes from [cc-connect](https://github.com/chenhg5/cc-connect), hosted by the `aiti-channels` extension.

## License

[MIT](./LICENSE)
