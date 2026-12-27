# @aiti-ai/aiti-codehub-joplin

> Joplin notes and todos as work items in [aiti-codehub](../aiti-codehub/) — a standalone
> third-party provider plugin that registers a read-only `joplin` platform at runtime,
> wired through the Joplin Web Clipper API on your loopback

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: R&D collaboration · Tags: `codehub` · `workitem` · `joplin` · `notes` · `todo` · `web-clipper` · `provider-plugin`

## What it does

aiti-codehub ships many platforms as built-ins, and it also exposes a runtime registration
service (`aiti-codehub.provider`) so a platform can ship as **its own extension**. This
plugin is the reference implementation of that path: it adds **Joplin** to the work-items
surface without touching aiti-codehub itself.

| aiti-codehub concept | Joplin |
| --- | --- |
| Work-item scope (project) | Notebook (`GET /folders`), plus a virtual "All notes" scope |
| Work item | Note (`type: note`) / todo (`type: todo`) |
| State | `is_todo && todo_completed > 0` → closed, otherwise open |
| Description | Note body — Markdown (HTML notes render as sanitized rich text) |
| Tags / extra fields | `GET /notes/:id/tags`, source URL, due date |
| Open link | `joplin://x-callback-url/openNote?id=…` deep link |
| Tree badges | Open count + changes since last "seen" (capped at 1000 per scope) |

The work-items panel, filters, AI tools (`aiti_codehub_*`) and the work-item picker all
work with Joplin automatically — they are driven by the provider descriptor, no code
changes anywhere.

## Install

Experimental extension — currently distributed as source, not yet bundled with a release
or published to npm.

1. Place this package at `~/.pi/web/extensions/aiti-codehub-joplin/` (both the dev and
   prod instance roots, if you run two instances) and reload pi-web.
2. Keep [aiti-codehub](../aiti-codehub/) installed — the plugin registers into it and
   stays idle when it is absent (`dependsOn: aiti-codehub`).

## Setup

1. **Joplin desktop**: `Tools > Options > Web Clipper` — enable the service and copy the
   token it shows (default endpoint `http://127.0.0.1:41184`).
2. **aiti-codehub settings**: add a **Joplin** platform, paste the token, test.

The API base URL is loopback-only; remote Joplin Server speaks a different protocol and is
not supported by the Web Clipper API.

## Limitations

- **Read-only by design** — the codehub work-items contract has no write path, so
  completing todos or creating notes happens in Joplin.
- Keyword search on a specific notebook filters page-locally (best-effort); the "All
  notes" scope uses Joplin's search engine.
- Tree badges count up to 1000 items per scope (capped indicator).
- Note resource references (`:/<id>` images) are not proxied in this version.
- Startup order with aiti-codehub is handled through the extension service bus
  (`require` + `onChange`) — no polling, and a reload of either side re-registers the
  provider automatically.

## Security

- The token is stored server-side (`providers/joplin.json`, file mode 0600) and never
  returned by any API.
- Joplin only accepts the token as a URL query parameter, so the HTTP helper injects it
  at a single exit point and redacts it from every error message before it can reach
  logs or the browser.
- Outbound calls are restricted to loopback hosts.

## Development

```bash
node --test tests/*.test.mjs   # unit tests (synthetic fixtures only)
```

Typecheck (sibling checkout providing TypeScript):

```bash
node ../../node_modules/typescript/bin/tsc -p .
```

## License

MIT
