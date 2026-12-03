# @aiti-ai/aiti-ai-speek

> Voice reading of AI output — switchable voice/pause/skip/stop; browser Web Speech by default, plus optional edge-tts and a **local TTS engine** (Hojo-TTS-Light 40M/80M, ONNX CPU, OpenAI-compatible service with voice cloning)

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Chat enhancements · Tags: `tts` · `speech` · `audio`

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-ai-speek/` and reload pi-web.

## Engines

| Engine | Requirement | Notes |
|---|---|---|
| Browser Web Speech | none | default fallback, zero backend |
| edge-tts | `pip install edge-tts` | server-side quality tier |
| Local (Hojo-TTS-Light) | Python 3.10-3.12 (`uv` recommended) | 100% local, CPU-friendly; selecting it bootstraps venv + deps + model (~240MB) automatically, no manual download. 40M = 17 built-in voices; 80M = voice cloning from 3-30s reference audio. Idle-exits after 30 min. |

The local service listens on `127.0.0.1:8768` (auto 8769-8778 when busy) and speaks the OpenAI
`/v1/audio/speech` subset, so any OpenAI-compatible client can reuse it. The service is
multi-model: `model` selects the provider per request (`hojo-40m`, `hojo-80m`, …), so one
recording can use different models/voices per step without restarting or switching a global
provider. Models are loaded lazily and kept resident. Status/start/stop/
progress/log/voice management live in the extension settings panel; `skills/tts-local-install`
documents the one-command workflow (`bash server/tts-service/start-tts.sh start`).

## Pronunciation disambiguation

Chinese polyphones (行 = háng "row" / xíng "walk") have no pronunciation-markup channel in any
supported engine, so narration text is pre-processed with
[@aiti-ai/tts-polyphone](https://www.npmjs.com/package/@aiti-ai/tts-polyphone): error-prone words
are rewritten to same-sound, same-tone stand-ins (`一行代码` → reads `一航代码`) while the message
on screen keeps the original text (highlight/follow tracking is unaffected). A settings toggle
("Polyphone fix", on by default) turns it off to compare the raw pronunciation.

## Cross-extension API

Other extensions can speak a one-off message or reuse the local engine without bootstrapping it
themselves:

```js
// browser side (one-shot announcement; opens the settings panel if the service fails to start)
await ctx.getExtService("aiti-ai-speek.speak").speak("Build finished", { engine: "local" });
// backend side (synthesize into the cache, then read the bytes)
const tts = ctx.services.get("aiti-ai-speek.tts");
await tts.ensure({});
const { items } = await tts.synthesize({ texts: ["Hello"], model: "hojo-40m", voice: "hojo_zh_f_01" });
const audio = await tts.readCached(items[0].key); // { buffer, ext, contentType }
```

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-ai-speek.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-ai-speek.html>
- Extension registry: <https://aiti.pw/extensions.html> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
