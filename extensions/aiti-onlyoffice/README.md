# @aiti-ai/aiti-onlyoffice

> Full-fidelity preview + editing for .docx/.xlsx/.pptx (OnlyOffice DocumentServer Docker backend). AGPL community edition, feature off by default

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Developer tools · Tags: `word` · `excel` · `powerpoint` · `onlyoffice` · `editor` · `docker`

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-onlyoffice/` and reload pi-web.

1. Enable DocumentServer — two equivalent ways:
   - **In the app (recommended):** open any `.docx` with **Word (OnlyOffice)**. Until the backend runs, the view shows a setup panel with a **one-click start** button: it fills in the container run form with the exact `docker run` argv (image, `127.0.0.1:8802:80`, data/log volumes, `--env-file` with the JWT secret, `--restart unless-stopped`), every field stays editable, and the editor appears in place once DocumentServer is ready.
   - **From a shell:** `scripts/onlyoffice-up.sh` (same parameters; Docker, ~2 GB RAM steady-state).
   A stopped container named `aiti-onlyoffice` is detected and started as-is instead of re-created; the JWT secret lives in `<data dir>/aiti-onlyoffice/config/{jwt-secret,container.env}` (0600) and never reaches the browser.
2. Extension manager → aiti-onlyoffice → Features → check **Enable OnlyOffice**, refresh the page (the one-click panel above works with the feature enabled).

Requires `aiti-editor` (the multi-editor arbitration host) + Docker + `aiti-containers` (for the one-click start).

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-onlyoffice.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-onlyoffice.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT (this extension). OnlyOffice DocumentServer itself is AGPL-3.0 and runs as a separate container that you pull and host — it is not distributed with this package.
