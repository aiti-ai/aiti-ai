# @aiti-ai/aiti-subagents

> Subagent fleet — Fleet observation / run control / agent management / concurrency config — fork engine, tools belong to upstream pi-subagents

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: AI capabilities · Tags: `subagent` · `delegate` · `fleet` · `parallel` · `chain`

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

The `@aiti-ai/pi-subagents` engine is declared here (`piWeb.piPlugins`) and added to pi's package list when the extension is enabled or its shared dependencies reconcile; the pi TUI and Pi Web share that one install.

Manual install: place this package at `~/.pi/web/extensions/aiti-subagents/` and reload pi-web.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-subagents.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-subagents.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
