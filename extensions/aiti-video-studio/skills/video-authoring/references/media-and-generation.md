# 多段字幕与 AI 素材生成

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

## Multi-segment subtitles (P0–P3)

`media` / `ai-gen-video` subtitle model:

```jsonc
"subtitle": {
  "mode": "explicit | asr | tts | off",
  "asrEngine": "local | mock | cloud",
  "segments": [{ "text": "…", "startMs": 0, "endMs": 1200 }]
}
```

- `tts`: narration is split on `。！？;|` — one mp3 + one cue per part (`narration-XX-01.mp3`…).
- `asr`: fsmn-vad timestamps + SenseVoiceSmall text (local venv) at materialization; mock is the test default; no audio track → clear error. `alignAi: true` runs one strict JSON correction pass — cues must anchor ASR spans via `from`, invalid output falls back.
- `explicit`: hand-written `segments`; validateScene enforces order/non-overlap.
- `segments[].textI18n` localizes cue text per scene language.
- `position: "top" | "bottom"`: generated videos default to `top` (free tiers watermark the bottom-right).
- capture/live media overlays cycle cues on the media clock.
- CLI: `gen-transcribe <project> <id>`.

## Generation provider registry

Image/video generation models live in a Video Studio registry (pi's `models.json`
has no generation model type yet):

```
<configDir>/generation-providers.json
```

```jsonc
{ "version": 1, "providers": { "zhipu": {
    "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
    "apiKeyVault": "zhipu-key",
    "models": [
      { "id": "cogview-3-flash", "kind": "image" },
      { "id": "cogvideox-flash", "kind": "video" } ] } } }
```

Scene refers to one entry only:

```jsonc
"generation": { "model": "zhipu/cogview-3-flash" }
```

- `generation.model` overrides the legacy `generation.provider/baseUrl/apiKey*` block.
- The host's own image models work without a registry row:
  `generation.model: "openrouter/openai/gpt-image-1"` routes through pi-web's
  `ctx.core.generateImages` (host credentials). Image only — video needs the registry.
- Unresolvable ref with no legacy `provider` → mock + warning (never a surprise live call).
- Keys stay aliases: `apiKeyVault` (preferred) or `apiKeyEnv`.
- HTTP: `GET /ai/models`, `POST /ai/images/generations` (stateless, base64, all `n` candidates),
  `POST /ai/videos/generations`, `POST /ai/videos/status`, `GET|POST /ai/providers`.
- CLI: `gen-providers list | path | check | use-vault <provider> <alias> | set <file.json>`.
  `check` reports credential readiness as booleans (never values); `use-vault` swaps a provider to
  a vault alias and drops its env fallback. `set` rewrites the host generation-provider config —
  only run it after the user confirms; credentials are vault aliases or env names, never literal keys.

## Generation dependencies, parallelism and freshness

- `dependsOn` works on **any** step: a step whose dependency did not complete is skipped
  (`skipReason: "dependency"`, listed in `status.json`); in live mode it only warns.
  Dependencies must point at an **earlier** step id/name.
- For `ai-gen-*` steps, a `dependsOn` entry that points at another `ai-gen-*` step is upgraded to a
  reference image automatically — no need to repeat it in `refs`.
- `generation.concurrency` (1..4, default 1) parallelizes **independent** generation steps only;
  layers with dependencies wait for their upstream. Recording and compose are always serial.
  `POST /gen/run {concurrency}` and `POST /record {genConcurrency}` override it per run.
- `generation.maxNewCandidates` (default 8) caps newly generated candidates per request;
  exceeding it returns an actionable error instead of silently overspending.
- Freshness: `GET /gen/preflight?project=` reports `stale` (prompt changed) and `refsStale`
  (upstream candidate changed) per generated step. Neither blocks recording; only a missing
  upstream file is a hard error. `POST /gen/contact-sheet` renders one comparison image.
- Pending cloud video tasks can be re-checked once after a restart with `POST /gen/recover`
  (no polling).
