# @aiti-ai/aiti-drawio-selfhost

> Self-hosted `.drawio` support for `aiti-editor`: read-only preview + visual editing with the official draw.io static web app (Apache-2.0), fully offline, no Docker / Java / desktop app required.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Developer tools · Tags: `editor` · `drawio` · `diagram` · `self-hosted` · `file-viewer`

## Features

- Opens `.drawio` files in aiti-editor as a **read-only preview** by default (draw.io viewer, pages / zoom / layers / lightbox).
- Switch to **Edit** for the full draw.io editor UI inside the file panel (embed mode over `postMessage`).
- Save back to the file through aiti-editor's existing save endpoint (optimistic mtime lock, 409 conflict bar with overwrite / reload / cancel).
- Live refresh on external file changes through aiti-editor's `onFileChanged` watch stream (no polling).
- **Fully self-hosted**: the draw.io static runtime (pinned version + SHA-256) is served by this extension's own API route; `offline=1` disables cloud storage and plugins; no runtime request leaves the instance.
- "Open with" keeps the built-in Text Editor available for raw XML editing (with XML highlighting).
- Requires `aiti-editor` (multi-editor provider host).

## Install

**Not bundled** with **aiti-agent** (`@aiti-ai/pi-web`): this extension is published independently as `@aiti-ai/aiti-drawio-selfhost` and stays out of the pi-web npm package, the Docker images and the release archives. Install it on demand from the in-app extension manager (ExtMan / App Center), or manually: place this package at `~/.pi/web/extensions/aiti-drawio-selfhost/` and reload pi-web.

- Requires `aiti-editor` (the multi-editor arbitration host).
- The npm tarball ships `vendor/drawio/`; in a source checkout run `node tools/vendor-drawio.mjs` once (downloads the pinned official tag archive, verifies SHA-256, extracts the runtime subset).

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-drawio-selfhost.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-drawio-selfhost.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT (this extension). The vendored draw.io runtime is Apache-2.0 (`jgraph/drawio`, see `vendor/drawio/LICENSE` in the installed package; source metadata in `vendor/drawio.lock.json`).
