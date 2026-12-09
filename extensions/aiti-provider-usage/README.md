# @aiti-ai/aiti-provider-usage

> Provider balance/quota lookup — 17 adapter ids (DeepSeek/OpenRouter/Z.AI/OpenCode Go/Kimi/Codex/Copilot/QwenAI Token Plan etc.), session info panel "remaining quota" section with the current session pinned on top, 5min TTL overview + manual refresh, event-driven zero polling

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: System tools · Tags: `provider` · `usage` · `quota` · `balance`

## Console-session login (extension point)

Providers whose quota lives behind a browser session (QwenAI Token Plan today) do not use an API key. They
register a login provider and let the panel drive the handshake:

1. At module load, call `registerUsageLogin({ id, providerName, status, start, poll })`.
   `start()` returns `{ verificationUrl, expiresIn, intervalSeconds }`; `poll()` returns
   `{ status: "pending" | "ok" | "none" }`; `status()` reports `ok` / `login-required`.
2. From the usage adapter, throw `loginRequired(id)` when no usable token exists.
3. Nothing else: the panel renders one "log in" row per registered id, and the host exposes
   `POST /logins`, `POST /login/start` and `POST /login/poll`. The UI opens the verification URL in a new
   window and follows the RFC 8628 cadence (server interval, chained timeout, 5-minute cap — no background
   polling). A successful poll persists the token and refreshes the overview.

`registerUsageLogin`, `loginRequired` and the related types are re-exported from
`lib/server/index.ts`, so another extension can register its own console-session provider.


## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-provider-usage/` and reload pi-web.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-provider-usage.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-provider-usage.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
