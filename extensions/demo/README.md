# @aiti-ai/demo

> The extension showcase: full-slot self-check, capability matrix, feature flags, plus a lazy-loading sample — two extensions in one package.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench / monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

## What it is

One package, two extension entries (the platform's `piWeb.extensions` multi-entry support):

- **demo** — full-slot self-check panel + **capability matrix** (37/40 extension points, resolved against the live manifest) + feature-flag examples (boolean and text) + agent hooks / skills / config files;
- **demo-lazy** — on-demand loading sample (`clientImmediately: false`; the bundle is fetched on first click).

The self-check panel is the source of truth for what is covered: slot rows are resolved from the manifest at request time, and takeover slots (modelSelector / pathPicker / fileViewer …) stay listed but are intentionally not demoed (they would replace host UI).

It is also the canonical reference for the extension contract: two client styles side by side (plain hyperscript in `client/demo-client.mjs`, and JSX with npm dependencies built by vite into `dist/demo-jsx.mjs`).

Tags: `demo` · `framework` · `lazy` · `capability-matrix`

## Install

```bash
# Manual: copy the whole directory under <pi-web>/extensions/ (the folder name does not matter —
# identity comes from the piWeb manifest in package.json)
cp -r demo ~/.pi/web/extensions/aiti-demo
curl -X POST http://127.0.0.1:30141/api/extensions/reload

# Or install @aiti-ai/demo from the extension manager (both entries appear together)
```

## Feature flags

| id | type | default | effect |
|---|---|---|---|
| `sessionRowMark` | boolean | on | demo chip on session rows |
| `statsChip` | boolean | off | chip inside the session stats row |
| `greeting` | string | `hello from the demo extension` | text shown in the session-info panel |

Toggle them in the extension manager; changes apply immediately (the client reads `getFeatures` and subscribes with `onFeatureChange`, no polling).

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/demo.html>
- 中文文档: <https://aiti.pw/extensions/demo.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
