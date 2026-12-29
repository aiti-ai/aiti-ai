# @aiti-ai/aiti-mcp-install-source

> Install source selection for MCP servers — probes npmmirror/npmjs, picks the faster registry, and injects npm and Playwright CDN env into server entries

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Server-side engine · Tags: `mcp` · `install-source` · `npm` · `playwright` · `china`

## What it does

- Probes `registry.npmmirror.com` and `registry.npmjs.org` with a 2.5 s timeout and caches the faster choice for 10 minutes.
- Respects explicit configuration: `AITI_MCP_MIRROR=cn|official`, `AITI_MCP_NPM_REGISTRY`, `NPM_CONFIG_REGISTRY` / `npm_config_registry`, and `AITI_PLAYWRIGHT_DOWNLOAD_HOST` / `PLAYWRIGHT_DOWNLOAD_HOST`.
- Declares capability `mcp.install-source` (`provides`) and registers the implementation as service `aiti-mcp-install-source.mcp.install-source`: `resolve()` returns the profile; `apply(server, install)` injects `npm_config_registry` for npm-installed MCP servers and `PLAYWRIGHT_DOWNLOAD_HOST` (plus download timeout) for Playwright entries. Host consumers resolve the effective provider by capability name.
- HTTP API: `GET /api/extensions/aiti-mcp-install-source/profile[?refresh=1]`, `POST /api/extensions/aiti-mcp-install-source/apply` body `{ server, install? }`.

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-mcp-install-source/` and reload pi-web.

## Test / deploy

```bash
npm test
node tools/deploy.mjs
```

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-mcp-install-source.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-mcp-install-source.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
