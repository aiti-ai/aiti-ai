# @aiti-ai/aiti-model-gateway

> Export the models already configured in pi-web as an OpenAI-compatible API (chat completions / Anthropic messages / OpenAI responses / Gemini generateContent — streaming and tools — plus models list and image generation), so an external agent CLI can use them without ever seeing the real provider or its credential.

English · [简体中文](./README.zh-CN.md)

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

## How it works

- Source of truth for models: `~/.pi/agent/models.json` (or `PI_MODELS_JSON`).
- Wire protocols: OpenAI chat completions (streaming, tools), Anthropic messages, OpenAI
  responses, Gemini `v1beta` generateContent, models list, images.
- Auth: gateway-issued tokens (`aigw_*`), stored as `sha256(salt:token)` only.
- Note: both local instances run with `API_ALLOW_ORIGINS=*` (devtools bridge legacy), so the
  host CORS/origin gate does not protect this endpoint — the gateway token is the real line
  of defense once you expose it beyond localhost.

```
external agent ──Bearer aigw_…──▶ pi-web extension ──▶ pi ModelRuntime ──▶ provider
                            (gateway token check)     (reuses configured auth)
```

## Endpoints

Base URL: `http://<host>:<port><basePath>/api/extensions/aiti-model-gateway/v1`
(the gateway also accepts paths without the `v1/` segment).

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | liveness + auth mode; no token needed |
| GET | `/models` | chat models with usable credentials (`id = provider/modelId`) + image models; `?all=1` lists the full catalog |
| POST | `/chat/completions` | streaming (`stream:true`) and non-streaming; `tools` supported |
| POST | `/images/generations` | OpenAI-shaped; `response_format: b64_json` (default) or `url` |
| GET | `/files/images/<name>` | file output of `response_format:"url"` (unguessable capability URL, no token in query) |
| POST | `/messages` | Anthropic Messages (Claude Code and anything on `ANTHROPIC_BASE_URL`) |
| POST | `/responses` | OpenAI Responses (Codex ≥0.5x wire, incl. function_call round-trips) |
| POST | `/v1beta/models/<model>:generateContent` `:streamGenerateContent` | Gemini REST (gemini-cli); the model segment may contain `/` (pi refs) |
| GET | `/v1beta/models` | Gemini-shaped model list |
| GET/POST/DELETE | `/admin/tokens[/<id>]` | create (plaintext once) / list / revoke |
| GET/POST | `/admin/config` | aliases, requireToken, concurrency, timeout |
| GET | `/admin/usage` | gateway traffic (aiti-ai-usage dimension or the jsonl fallback tail) |
| POST | `/embeddings` `/completions` | 501, standard error envelope |

## Quick start

```bash
BASE=http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway

# 1) see what is available (open when no token exists yet)
curl -s $BASE/health
curl -s $BASE/v1/models | head -c 800

# 2) create a token (bootstrap: allowed while no token exists)
curl -s -X POST $BASE/admin/tokens -H 'content-type: application/json' -d '{"name":"my-agent"}'
# → {"ok":true,"id":"tk_...","token":"aigw_…","notice":"..."}

# 3) chat, non-streaming
curl -s -X POST $BASE/v1/chat/completions \
  -H 'authorization: Bearer aigw_YOUR_TOKEN' -H 'content-type: application/json' \
  -d '{"model":"opencode-go/glm-5.3-flash","messages":[{"role":"user","content":"say ok"}],"max_tokens":20}'

# 4) chat, streaming
curl -N -X POST $BASE/v1/chat/completions \
  -H 'authorization: Bearer aigw_YOUR_TOKEN' -H 'content-type: application/json' \
  -d '{"model":"opencode-go/glm-5.3-flash","stream":true,"messages":[{"role":"user","content":"count to three"}]}'
```

## Wiring an external agent

```bash
# qodercli / codex-like CLIs and the openai SDK share these two knobs
export OPENAI_BASE_URL="http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway/v1"
export OPENAI_API_KEY="aigw_YOUR_TOKEN"
# model = provider/modelId from GET /v1/models
```

Python SDK:

```python
from openai import OpenAI
client = OpenAI(base_url=OPENAI_BASE_URL, api_key=OPENAI_API_KEY)
print(client.chat.completions.create(
    model="opencode-go/glm-5.3-flash",
    messages=[{"role": "user", "content": "hello"}],
).choices[0].message.content)
```

Tool calling round trip works through `tools` / `tool_calls` / `role:"tool"`; the gateway
does not execute tools — the external agent does, exactly like any OpenAI endpoint.

## Model names and aliases

`model` accepts:

1. `provider/modelId` — exact (model ids may contain `/`, e.g. `openrouter/z-ai/glm-5.2:free`),
2. a bare model id that is globally unique,
3. an alias defined in `<configDir>/gateway.json`,
4. empty or `"auto"` — the cheapest non-reasoning model.

Alias example (for agents that hardcode `gpt-4o`):

```json
{
  "version": 1,
  "aliases": { "gpt-4o": "opencode-go/glm-5.3-flash" },
  "maxConcurrency": 8,
  "timeoutMs": 300000
}
```

`gateway.json` lives next to the extension config (pi-web `configDir`). The
`model_gateway_alias` agent tool edits it too.

## Behaviour of unsupported parameters

Accepted and ignored (warning header `x-gateway-warnings`): `stop`, `response_format`,
`logprobs`, `logit_bias`, `user`, `metadata`, `parallel_tool_calls`.

Rejected: `n > 1` (400 `unsupported_parameter`). `tool_choice: "required"` or a specific
function degrades to `"auto"` (pi models `auto`/`none` only).

**Reasoning is off by default.** Agents treat `max_tokens` as visible output, and a
reasoning-capable model left at its default thinking level can spend the whole budget
before emitting a single token (observed: empty completion with `max_tokens: 30`). Send
`reasoning_effort` explicitly, or set `AITI_MODEL_GATEWAY_REASONING=auto` to keep the
model default. An empty turn is retried once before anything is sent downstream.

Remote `image_url` values are **not fetched** (SSRF guard); inline
`data:image/...;base64,...` works.

## Auth model (two planes)

**Admin plane** (`/admin/*`, `/health`): no gateway token — it trusts the host-layer auth
(the operator's proxy/tunnel login plus pi-web's `isApiRequestAllowed` gate). This is what
makes the management panel zero-friction.

**Data plane** (`/v1/*` — what external agents call): gateway token required when tokens
exist. The two planes are independent: revoking every token closes the data surface but
never locks the panel out.

| Data-plane state | Behaviour |
|---|---|
| no token file, no env token, no `requireToken` | open (local convenience; warning logged) |
| any token in `tokens.json` | `Authorization: Bearer` / `x-api-key` / `x-goog-api-key` required (headers only; URL query credentials are refused) |
| `AITI_MODEL_GATEWAY_TOKEN` env | treated as one valid token, auth required |
| `gateway.json: {"requireToken": true}` | auth required even with no tokens |
| token file exists but every token is revoked | still requires auth; delete `tokens.json` to return to open mode |

Tokens are created via `POST admin/tokens`, the browser panel, or the
`model_gateway_token_create` agent tool. Plaintext is returned once; only
`sha256(salt:token)` is persisted. Revocation is immediate.

### Usage accounting (token subjects)

Every token carries a **subject** that decides how its traffic is counted in the
**AI Usage panel** (aiti-ai-usage), where the gateway pushes per-request rows:

| subject | Meaning | Totals | Gateway dimension |
|---|---|---|---|
| `external` (default) | Client has no token stats of its own (curl / SDK / token-less CLIs like qodercli) | counted (`agent="gateway"` in the unified caliber) | yes |
| `agent` | Token-journalling CLIs (claude / zcode / codebuddy) — their own session stats already cover the traffic | **not counted** (no double-count) | yes |

Pick the subject at creation (panel dropdown / `subject` field / agent-tool param).
When aiti-ai-usage is unavailable the gateway falls back to a local jsonl tail — a single
accounting surface either way.

## Data layout

| Path | Content |
|---|---|
| `<configDir>/gateway.json` | aliases / requireToken / limits |
| `<configDir>/tokens.json` | token hashes (never plaintext) |
| `<stateDir>/images/` | files for `response_format:"url"` |
| `<stateDir>/usage.jsonl` | fallback accounting when aiti-ai-usage is unavailable |

## Management panel (browser UI)

Toolbar **Gateway** button (also in the right-dock tabs and the ⋯ overflow menu) opens a
floating panel with four tabs — Overview / Tokens / Aliases / Usage. Zero-build vanilla
client (`client/src/` → deployed as `dist/`), `data-ext-float` contract (drag/resize via
aiti-float), server-side APIs unchanged.

Token handling in the panel: fresh install shows an "open mode" banner with a
**Create first token** button; created tokens are shown once (copy for the external
agent) and managed in the Tokens tab. The panel itself never needs a token — admin
routes trust the host-layer login.

## Install

Bundled with **aiti-agent** (`@aiti-ai/pi-web`) — enable it from the in-app extension manager (ExtMan / App Center).

Manual install: place this package at `~/.pi/web/extensions/aiti-model-gateway/` and reload pi-web.

## Development

```bash
node tools/deploy.mjs                                    # build + deploy to both instances + reload
node --experimental-strip-types --test tests/*.test.mjs  # unit tests
```

## Documentation

- 文档（中文）: <https://aiti.pw/extensions/aiti-model-gateway.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-model-gateway.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
