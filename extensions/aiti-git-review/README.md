# @aiti-ai/aiti-git-review

> Dedicated to reviewing uncommitted changes — Monaco diff workspace (side-by-side/merged/new-only/outline) + line-level annotations (must/suggest/question) + anchor flag-line re-mapping (stays valid while editing mid-review) + summary final-review checklist + AI pre-review (aiti_review_* tools injected only into review sessions, zero tools day-to-day)

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Developer tools · Tags: `git` · `review` · `diff` · `monaco` · `annotation` · `pre-review`

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-git-review/` and reload pi-web.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-git-review.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-git-review.html>
- Extension registry: <https://aiti.pw/extensions.html> · machine-readable <https://aiti.pw/extensions.json>

## Agent skill

The `pre-review` agent skill (pre-review code before the final verdict) is installable individually from the skills.sh ecosystem:

```sh
npx skills add aiti-ai/aiti-ai --skill pre-review -a claude-code
```

Also usable without installing: `npx skills use aiti-ai/aiti-ai@pre-review`.

## License

MIT
