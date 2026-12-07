# @aiti-ai/aiti-model-wizard

> Guided AI provider/model onboarding — catalog search (models.dev + domestic AI catalog, Chinese/English, paste an API URL to reverse-search) → enter token → test (both 2xx/429 count as pass) → pick/type a model → write models.json; on miss, baseUrl reverse matching (auto-extracts URLs from any doc/code snippet) or auto detection (fills missing v1/v2, pulls the model list with a key + OpenAPI/model-prefix brand signals); tokens are masked on every read and never returned to the frontend

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: AI capabilities · Tags: `model` · `provider` · `wizard` · `onboarding` · `models.dev` · `catalog`

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-model-wizard/` and reload pi-web.

## Model enable / disable and free auto combos

- **Everything is enabled by default**: the top-level `disabledModels` list in `models.json` only names models you explicitly disabled (explicit `provider/model` refs, no globs). Models from newly installed plugins appear automatically.
- The model-list card toggles that list: unchecking disables a model (it leaves the selector and session lists), checking it restores it; disabling a whole provider expands to one explicit entry per current model.
- The combo member pool ignores enable/disable: editing a combo can pick every model, and saving writes an explicit member list. Disabled members carry a badge in the pool but stay selectable.
- Combo groups and virtual models support a free-form **note**, shown on the model selector row (auto-generated free combos come with a default note).
- Free-model plugins (Freeflow/Bansos/opencode-free, …) get an automatic `<provider>-combo/free` with a creation-time member snapshot; the Free tab can sync members. To opt out, simply disable that combo virtual model — the provider still exists, so it is not recreated.
- A legacy `enabledModels` allowlist in `settings.json` is migrated once into `disabledModels` on the first model-list load (settings.json backup + migration report). No such setting → no action.

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-model-wizard.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-model-wizard.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## Agent skill

The `model-wizard` agent skill (add an AI provider/model with the catalog + multi-key wizard) is installable individually from the skills.sh ecosystem:

```sh
npx skills add aiti-ai/aiti-ai --skill model-wizard -a claude-code
```

Also usable without installing: `npx skills use aiti-ai/aiti-ai@model-wizard`.

## License

MIT
