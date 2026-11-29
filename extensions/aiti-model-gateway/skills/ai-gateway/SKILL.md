---
name: ai-gateway
title: Export pi models to an external agent
summary: Issue a gateway token and hand the user an OpenAI-compatible base URL + key for qodercli / codex-like CLIs / openai SDK.
description: Create a gateway token, then point an external OpenAI-compatible agent (qodercli, codex-like CLIs, openai SDK) at the local gateway URL.
---

# Model gateway: export pi-web models to an external agent

The gateway exposes **the models configured in pi-web** (`~/.pi/agent/models.json`)
as an OpenAI-compatible API. External agents authenticate with a gateway token,
never with the real provider credential.

## 1. Check state

The browser panel (pi-web toolbar **Gateway** button) manages tokens, aliases, config
and usage visually — prefer pointing the user there for hands-on management (no token
needed for the panel itself; admin routes trust the pi-web login).

Call `model_gateway_status` (or `GET /api/extensions/aiti-model-gateway/health`).

Fields worth reading:

- `auth`: `open` means no token exists yet (local convenience, logged as a warning).
- `models`: the ids an external agent may request, always `provider/modelId`.
- `aliases`: external names mapped to a real model (e.g. `gpt-4o` → `opencode-go/glm-5.3-flash`).

## 2. Create a token

Call `model_gateway_token_create` with a name (e.g. `qodercli`).
The plaintext (`aigw_your-token-here`) is returned **once** — hand it to the user immediately.
Only `sha256(salt:token)` is stored.

To revoke later: `model_gateway_token_revoke` with the token id.

## 3. Hand the user the wiring

Base URL differs per instance (dev adds `/dev`):

```
http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway/v1
https://pi.example.com:57442/dev/api/extensions/aiti-model-gateway/v1   (dev, behind your auth proxy)
```

Example (OpenAI-compatible CLI):

```
OPENAI_BASE_URL=<base url above>
OPENAI_API_KEY=aigw_your-token-here
model=provider/modelId        # from GET /v1/models, or an alias
```

Supported: `POST /v1/chat/completions` (streaming + tools), `GET /v1/models`,
`POST /v1/images/generations`, `POST /v1/responses` (Codex), `POST /v1/messages`
(Anthropic), `POST /v1beta/models/<model>:generateContent|streamGenerateContent`
(Gemini). `embeddings` / `completions` return 501.

## 4. Add a model alias when an agent hardcodes a model name

`model_gateway_alias` with `{alias: "gpt-4o", target: "opencode-go/glm-5.3-flash"}`.
Remove with the same tool and no `target`.

## Notes

- `n > 1` is rejected (400). `stop`, `response_format`, `logprobs`, `user` are ignored with a warning header.
- Usage flows into the aiti-ai-usage extension (its SQLite ledger drives the usage panel's
  gateway dimension); when that extension is absent, rows fall back to a local
  `usage.jsonl` tail instead of being silently lost.
- No token configured → the endpoint is reachable from the local machine only (host origin gate). Create a token before exposing it through a tunnel.
