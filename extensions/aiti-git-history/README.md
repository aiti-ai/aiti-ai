# @aiti-ai/aiti-git-history

> Git history browser — commit list with filters (message/author/path/pickaxe), file history
> with rename following (`--follow`), per-viewport blame, two-ref compare, reflog with safe
> exits (revert / reset-soft; `--hard` is deliberately not offered). All reads/writes go
> through the shared aiti-git-ops engine — this extension is client-only UI.

English · [简体中文](./README.zh-CN.md)

## About aiti

Part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev):
**aiti-agent** (a self-hosted web workbench built on [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: System tools · Tags: `git` · `history` · `blame` · `reflog`

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center). Requires the **aiti-git-ops** engine extension (soft dependency; the page shows a guided empty state without it).

Manual install: place this package at `~/.pi/web/extensions/aiti-git-history/` and reload pi-web.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-git-history.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-git-history.html>
- Extension registry: <https://aiti.pw/extensions.html> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
