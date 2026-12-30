# aiti-video-studio

**Video Studio** — Demo-video production pipeline as a pi-web extension: AI-authored `scene.json` scripts →
deterministic Playwright replay → CDP paint-time capture (jpeg-stitch) → edge-tts (or any
OpenAI-compatible / vendor TTS) narration → ffmpeg composite with cursor/overlays/
effects/camera/transitions/speed ramp/frame polish → `final.mp4` (embedded soft-subtitle
tracks + MP4 metadata) + SRT/VTT sidecars + chapters + report + waveform + optional 9:16 /
1:1 / GIF formats. Also a live presentation mode with
a separate caption-bar window and on-the-spot voice playback.

English · [简体中文](./README.zh-CN.md)

Write the script, get the film in one click. AI authors the script; runtime is zero-AI — deterministic replay, frame-exact pacing, finished video.

## About aiti

This extension is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai), browser-first) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

## Demos and finished videos

Every demo on [video.aiti.pw](https://video.aiti.pw/) ([English](https://video.aiti.pw/en/)) is produced with
Video Studio and keeps its full `scene.json` and source assets — catalog:
<https://video.aiti.pw/videos.json>; sources:
[aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos) ([Gitee](https://gitee.com/aiti-ai/aiti-videos));
skill collection: [skills/README.md](skills/README.md).

## How it works

```
Authoring (AI-assisted, offline):
  AI reads the video-authoring skill → explores the target site (dry-run probes) →
  writes scene.json (steps + narration nodes + presentation layer) → validates via /dryrun
  (humans can use the panel's structured editor instead of writing JSON)

Runtime (deterministic, zero AI by design):
  TTS first (content-hash cache, durations known) → the runner replays scene.json in
  chromium: CDP screencast frames are written with paint timestamps while every step
  stays on screen exactly as long as its narration; cursor ring, typed overlays, DOM
  effects and camera marks are recorded into the same timeline
  → frames are stitched into a VFR→CFR video → ffmpeg composite pass (camera zoompan,
  transitions, frame, audio mix/loudnorm) → final pass (speed ramp, subtitle burn,
  sharpen, chapters, BT.709 encode with hardware encoder auto-detect) → extra formats,
  waveform strip, scene report; regenerable intermediates are deleted

Two explicit AI trigger points (everything else is pure replay):
  1. ai-decide  — a step where the AI picks a value from the live page (DOM evidence),
     writes it into a script var; ask-human fallback via the panel / agentTools
  2. onError: "ai-fix" — a failed step is repaired by the AI (JSON patch), the patch
     is written back to scene.json for future runs (circuit-breaker: heal.maxFixes)
```

## Feature map

| Area | What we support |
|---|---|
| Capture | `capture.mode: jpeg-stitch` (CDP paint-time JPEG frames + concat stitching; no white lead-in, crisp text) or `video` (recordVideo fallback); `fps`, `quality`, supersampling via `deviceScaleFactor`; multi-page capture (`capture.followPopup` + `switch-page`: opener/popup/last or url/title/index matching); near-black navigation frames are dropped at stitch (previous frame holds through the flash); `capture.readySelector` (+ `settleMs`, `readyTimeoutMs`) opens `target.url` and waits for the app before the screencast starts, so the recording opens on real content instead of the white loading paint |
| Film scenes | `surface: "film"` renders a project-local seek-driven HTML movie (`film.src`, `film.durationMs`, `film.fps`, `window.__seek(t, frame)` + injected `window.__FILM_META`) frame by frame in headless Chromium (local loopback server so ES modules/fetch/fonts/WebGL work) → `raw.mp4` → normal compose pipeline (TTS narration cues from `film.cues`, subtitles, music/duck/loudnorm, formats, chapters, verify/pace). `pi-web vs still` renders look-dev stills + `sheet.jpg` at chosen times without encoding. Deterministic, frame-addressable motion graphics with no real page to record; see [skills/video-authoring/references/film-scenes.md](skills/video-authoring/references/film-scenes.md) and [code2video.md](skills/video-authoring/references/code2video.md) |
| Cursor | pseudo-cursor ring + click ripple (`continuous`) or click-only locator circles (`click`); survives navigation; white/colored double ring |
| Overlays | `lower-third`, `headline-card`, `callout`, `badge`, `arrow`, `image-card`, plus **13 built-in blocks** (`x-post`, `macos-notification`, `yt-lower-third`, `data-chart`, `spotify-card`, `logo-outro`, `instagram-follow`, `tiktok-follow`, `reddit-post`, `flowchart`, `app-showcase`, `ui-3d-reveal`, `custom` local HTML); 6 placements, 3 motions, auto light/dark theme by background sampling |
| Annotation | step-level `annotate`: up to 12 numbered marks anchored to elements (`selector`), regions (`rect`) or points (`at`), 4-level colors, labels, auto-flipping chips, legend + summary card, `ms` can span steps; injected in the browser, burned onto desktop recordings, or rendered live through an `aiti-desktop-widget` window (`surface: widget`); `annotate.from` consumes an `ai-decide` variable so the AI can pick what to mark |
| Effects | `spotlight`, `focus-ring`, `dim-around`, `confetti` (burst/rain, emoji), auto-timed to the narration |
| Camera | post-export `zoompan` camera moves (frame-exact, overlay-safe) with focus box, scale, in/hold/out; optional motion blur (`output.motionBlur`) during move windows |
| Transitions | `fade-through-black`, `dissolve`, `wipe-left`, `wipe-right` + ffmpeg-native **shader-lite** pack `flash-white`, `chromatic`, `glitch` at narration scene boundaries (duration preserving) |
| Pacing | **scene-level `pacing`** (pre-step, settle, min step, narration hold scale, post-step, typing delay) with natural/relaxed/compact presets at creation + panel quick switch; strategy-A narration-duration pacing; per-step `pace.preMs/postMs`; `speedRamp.gapSpeed` gap compression; per-step `playbackSpeed` slow-mo/fast-forward (video + audio, subtitles/chapters remapped) |
| Multilingual narration | `scene.baseLanguage` + `step.narrationI18n` translations; language selector in the panel; per-language TTS voice mapping, subtitle lang and user-confirm/overlay translations; one deterministic run per language (same script, separate recordings) |
| Pronunciation | **Polyphone disambiguation** (`pronounce`): narration text is rewritten to same-sound stand-ins before TTS (resolving Chinese polyphone readings such as háng vs xíng, zhòng vs zhōng) via `@aiti-ai/tts-polyphone`; built-in defaults + scene/step-level rules; subtitles/SRT/timeline keep the original text |
| Audio | narration mix + looped background music (volume, 2s fade-out, optional ducking under narration via `output.audio.duck`) + two-pass linear EBU R128 `loudnorm`; 48 kHz AAC; optional `musicCredit`/`musicTerms` rendered in the report `## Credits` section |
| Subtitles | `subtitle.mode`: `post` (default, burn into frames during compose) / `overlay` (desktop caption window recorded on screen) / `off` (do not burn); `output.embedSubtitles` (default true) muxes the SRT as mov_text soft tracks independently; sidecar `final.srt` / `final.vtt` are always written |
| Beat sync | `pi-web vs beat` (TypeScript port of Cinetic Studio rhythm.py): BPM candidates, beat phase estimate, per-beat frame table with attack/rise/RMS/bass for the project's `output.audio.music` or any audio/video (`beats.json` + `timing.csv`); `--fx` finds one-shot attack/peak candidates and placement seconds (`--frame`) for sound-effect placement; `--bpm`/`--zero` manual overrides |
| Export polish | Screen Studio-style frame (padding, rounded corners, drop shadow, auto/solid/gradient background), CAS sharpen, BT.709 tags, x264 `aq-mode=3`, hardware encoder probe (nvenc/qsv/vaapi/videotoolbox with real test encode) |
| Export QA | Every compose runs decoded **export verification** (`verify.json` + `delta.csv`: frame count/fps, PTS regularity, doubled frames, local flashes, isolated spikes, low-motion runs, EBU R128 LUFS + true peak, audio/picture offset) and an editorial **pace review** (`pace.json`: sustained low-activity windows and review windows, labelled with overlapping narration cues); `report.md` gains `## Export verification` and `## Pace review`; subtitle/narration reading-speed warnings (CJK chars/s, Latin words/s). CLI `pi-web vs verify` / `pi-web vs pace` also work on any mp4 — `--web` enforces the H.264/yuv420p/limited bt709 + AAC 48 kHz master spec with Rec.709 codec-header checks, `pi-web vs verify` writes an `overview.png` contact sheet |
| Deliverables | `final.mp4` (H.264/AAC, mov_text soft-subtitle tracks + metadata atoms embedded), `final.srt`, `final.vtt`, `chapters.txt` (mp4 chapter markers), `report.md`, `verify.json`, `pace.json`, `delta.csv`, `waveform.png`, `timeline.json`, `meta.json`, per-step screenshots; `formats: ["9:16","1:1","gif"]`; **clip extraction** (`clip-<from>-<to>.mp4/.gif`) |
| TTS engines | `edge` (local CLI), `openai` (any OpenAI-compatible `/v1/audio/speech`), `elevenlabs`, `gemini`, `sarvam` (HTTP APIs, keys from env), `kokoro` (optional local `kokoro-js`, lazily imported) |
| Mobile | `target.isMobile` / `target.hasTouch` (touch viewport demos) |
| Management | project sidebar (search/filter/status/pin), templates, rename (display name + directory id with run migration), duplicate, export/import `scene.json`, delete → **system trash** (freedesktop), run cleanup, temp cleanup, batch dry-run/record with a concurrency queue, resynth compose (re-generate narration, keep the recording), viewport override per run |
| Human interaction | `user-confirm` step: floating confirm/choose/input card in the pi-web page, waits for a click before continuing; **cut or keep the wait** (`pauseCapture`), optional in-page instruction banner (`showInPage`); timeout/cancel policies; API + agentTool fallback |
| AI integration | Three-tier **“@ AI” ask bars** — top action bar (whole project), step inspector (single step), `scene.json` editor selection (exact lines with an excerpt) — send a quoted context to a **per-project pinned chat session**: first use pins one via a searchable session picker (pick existing or create a new session in the current workspace), pins persist across reloads, stale pins self-heal, same-workspace pins are offered for one-click reuse. Messages carry disk line ranges, a live-run marker (`run <id> · live · playing` + `mode: live · edits apply on the next run`) and a fixed related-skills footer. **Scene watch** streams external `scene.json` edits (agent tools, ai-fix write-back, CLI, hand editors) into the open editor event-driven — minimal diff keeps cursor/scroll/selection, unsaved local edits win behind a non-blocking banner. `ai.sceneAsk.steer` (default off) interrupts the pinned session's running turn instead of queueing |
| Playback navigation | Runs panel player controls: play/pause, ±3s, previous/next **scene/chapter**, and a scene selector built from `timeline.json` (lead-corrected); native video controls remain available; click any scene to seek and play |
| Live presentation control | While a live run is active: pause/resume, skip current step, jump to any scene/step, stop; runner stdin control channel with queued commands while it is still launching. Record mode stays deterministic and rejects these controls. |
| Privacy masks | Scene-level `redact` rules use a CSS selector + `mosaic` / `blur` / `cover`; omit `steps` for global rules, or list step names/ids for step-scoped rules. A step can also define `redact` locally, active only while that step runs/holds/is captured. Rules apply to the main page and same-origin iframes; the runtime switches plans at step boundaries and after navigation (including iframe navigations). Mosaic uses a low-resolution canvas overlay for img/video (CSS blur fallback), so camera/selfie video is masked in the recording. |
| UI localization | Follows the host `pi-locale` (en / zh-CN). UI strings are translated at render time (text, title, placeholder, aria-label); scene/project user content is not translated. Window dialogs and the global interaction card are handled too. |
| Static image segments (P1a) | `media kind:image` displays an `assets/` image or remote URL for an explicit `durationMs`; original is preserved, a `program.mp4` prepass splices the image segment into the recording; `freeze` last frame; optional single static subtitle |
| External Playwright scripts (P0/P1) | `script` action references project-local `scripts/*.mjs`; one module can export many functions (`entry`). Project-level trust is bound to the scripts tree hash; writes/imports reset trust. `ctx` exposes page/context/args/vars/log/sleep/signal/screenshot. **CodeMirror JS editor** edits scripts in the step inspector; saving invalidates trust. |
| Environment setup & verification | `scene.setup` (VS Code launch.json-style, **both surfaces** — browser and desktop): pre-launch services (`npx` / `docker` / `node` / `command`) with readiness probes (tcp port / http url / stdout pattern), **reuse of already-running services**, pre-flight Playwright assertions (`setup.verify`), `verify` step action, cleanup phase = `postComplete` script → stop processes → delete junk files (`cleanPaths` / `setup.clean`), three-tier cleanup policy (`default`/`always`/`never` + per-run `setupCleanup` override) |
| Editor | structured step forms + overlay/FX/camera editors + block gallery + action/component templates; CodeMirror 6 JSON pane with syntax highlight, folding, search, lint, selected-step highlight, fullscreen |

### Borrowed from Argo

This extension started from the same problem Argo (`@argo-video/cli`, MIT) solves. The
following are deliberately borrowed (design studied from its source/README), with the
adaptations noted:

| Borrowed | Argo mechanism | Our implementation / adaptation |
|---|---|---|
| TTS-first pacing | generate clips, inject `narration.durationFor()` into step holds | strategy-A: all narration synthesized before replay, durations drive per-step holds |
| Content-addressed TTS cache | hash of text/voice/params | SHA-256 cache + TTL/LRU, keyed by engine/base/model/voice/rate/pitch |
| Pseudo cursor + click ripple | `cursorHighlight` continuous/click modes, nav re-injection | same UX; white+color double ring; generation guard + `skipIfPresent` |
| Overlay templates + zones | lower-third/headline/callout/image-card/arrow, 6 zones, 3 motions, `autoBackground` | same catalog + `badge` + block type; theme sampled from background luminance |
| Overlay blocks + registry | 12 bundled blocks + `argo add` registry | all 12 bundled (HTML/CSS, escaped) + **custom local HTML** (`block: "custom"`); the remote registry is not adopted (supply-chain policy) |
| Effects | `spotlight`, `focusRing`, `dimAround`, `confetti` | same four, auto-timed to narration |
| Camera moves | capture marks, apply `zoompan` at export (overlay-safe) | same: runner records focus box + timing, ffmpeg `zoompan` at 2x upscale; optional `tblend` motion blur |
| Scene transitions | fade/dissolve/wipe + WebGL shader pack | fade/dissolve/wipe ported; WebGL pre-render not adopted — equivalent duration-preserving `flash-white` / `chromatic` / `glitch` filters instead |
| Speed ramp + per-scene speed | gap compression, `playbackSpeed` | same segment math (trim/setpts/atempo/concat) with subtitle/chapter/camera remap |
| Chapters + SRT/VTT + scene report | ffmetadata chapters, subtitle files, report | same, plus `waveform.png` and `meta.json` |
| Frame / sharpen / GPU encode | Screen Studio frame PNG, CAS, encoder auto-detect | same approach (pre-rendered transparent-hole PNG, `cas`, real test-encode probe) |
| Multi-format export | 9:16 / 1:1 blur-fill, palette GIF | same; formats are derived from the composite pass so burned captions don't appear in the blurred backdrop |
| jpeg-stitch capture | CDP `Page.startScreencast` + paint timestamps + concat | same core; tail-frame padding to the timeline, 2x supersampling via `--force-device-scale-factor` |
| TTS engine abstraction | OpenAI-compatible baseUrl + optional engines | OpenAI-compatible HTTP + ElevenLabs/Gemini/Sarvam HTTP adapters + lazy Kokoro; no vendor SDK dependency added |
| `argo clip` | extract scene clip / GIF | `POST /clip` (mp4/gif) + panel buttons |
| Scene report / dashboard | report + multi-demo dashboard | per-run report + project sidebar with status/last run; no separate web dashboard |
| scenes manifest format | `.scenes.json` array + config keys | **import/export the same manifest and overlay vocabulary**, config keys mapped (see "Argo scene JSON compatibility") |
| `argo pipeline --all` | batch pipeline | `POST /record-all` with a concurrency queue |

### Not adopted (and why)

| Argo feature | Why not |
|---|---|
| hyperframes / `argo add` registry | remote third-party HTML/JS executed in the recorded page is a supply-chain risk; we ship vetted blocks and support project-local custom HTML (scripts do not execute) instead |
| WebGL shader transitions (16) | requires a headless WebGL pre-render pass + PNG splice; we substitute ffmpeg-native shader-lite effects with the same duration-preserving behavior |
| Playwright trace post-processing | a different data model (record-first trace editing); we already support record-once via `record {compose:false}` + `compose` and narration re-generation via `compose {resynth:true}` |
| Waveform editor / drag timeline | the waveform strip + click-to-seek is shipped; full timeline editing needs an editor-first model and is deferred |
| Video import (`argo import`) | our source of truth is the deterministic scene script; importing arbitrary footage requires a timeline editor (same deferred item) |
| Viewport-native variant re-recording | one-off viewport override per recording is shipped; a first-class multi-variant pipeline multiplies record time and is deferred |
| Word-level transcription / voice cloning | requires extra model runtimes (transformers/mlx-audio); the OpenAI-compatible engine channel can point at any local server that provides them |
| GSAP raw motion / hyperframes cues | our overlay vocabulary is the same, but raw GSAP code and hf-* components are not executed; GSAP objects are mapped to a preset with a warning |
| `argo init --from` (convert Playwright test) | our authoring surface is `scene.json`; a converter would add a fragile TS parsing path |


## Argo scene JSON compatibility

Argo's **scenes manifest** (`.scenes.json`) is accepted directly; the overlay vocabulary
is already the same (lower-third / headline-card / callout / image-card / arrow / block +
the 12 block names, 6 placement zones, 3 motion presets), so imported cues work unchanged.

```jsonc
// my-demo.scenes.json (Argo format) — import as-is
[
  {
    "scene": "intro",
    "text": "Welcome to the product demo",
    "voice": "en-US-AriaNeural",              // optional per-scene voice
    "playbackSpeed": 1.0,
    "overlay": {
      "type": "headline-card",
      "title": "Argo compatible",
      "placement": "top-right",
      "motion": "slide-in",                    // or a GSAP object (mapped, see below)
      "autoBackground": true
    }
  },
  {
    "scene": "proof",
    "text": "Overlays match Argo exactly",
    "overlay": { "type": "block", "block": "x-post", "props": { "name": "Jane", "body": "works" } }
  }
]
```

Three ways to get it in:

1. **Panel** → Scene → `Import ▾` → `Argo scenes.json (merge into current scene)`; `Export ▾` → `Argo scenes.json` writes the same format.
2. **API** `POST /projects/import {name, scene: <bare array>}` — a bare Argo array (or
   `{scenes:[...]}`) is normalized into a runnable scene (narration + overlay become paced
   `wait` steps; add your real actions afterwards).
3. **API** `POST /scene/import-argo {project, manifest, config?, mode?: "merge"|"append"|"replace"}`
   — merges by `scene` → step `id`, then by matching narration; unmatched cues are appended
   as `wait` steps. `config` accepts a JSON snapshot of Argo's `argo.config.mjs` keys
   (`video`, `tts`, `export`, `overlays`).

Field-level compatibility:

| Argo | Us | Notes |
|---|---|---|
| `scene`, `text`, `voice`, `playbackSpeed` | step `id`, `narration`, `voice`, `playbackSpeed` | per-step voice added for Argo compatibility |
| `overlay.type` / `placement` / `motion` / `autoBackground` | same fields | `motion` may be `none`/`fade-in`/`slide-in` |
| `motion: { type: "gsap", in/out/loop }` | mapped to `slide-in` (if an offset is declared) or `fade-in`, with a warning | raw GSAP is **not executed** |
| `type: "hf-component"` / `"hf-block"` | dropped with a warning | hyperframes components are not adopted |
| `block` (12 names) | same 12 blocks | props escaped; `custom` is our extension (local HTML) |
| `image-card`, `arrow`, `badge` | same (+`badge` extension) | badge is exported back as `callout` |
| `export.transition: {type:"shader"}` | mapped to `flash-white` | shader pre-render is substituted |
| `video.width/height/fps/deviceScaleFactor/captureMode/cursorHighlight` | `target.viewport`, `capture`, `cursor` | `captureMode: webm → video`, jpeg-stitch kept |
| `tts.defaultVoice/defaultSpeed/engine/baseUrl/model` | `tts.voice/rate/engine/baseUrl/model` | `defaultSpeed 1.2 → rate "+20%"` |
| `export.speedRamp/audio/frame/sharpen/formats/crf/preset` | `output.*` | `formats` keeps 9:16 / 1:1 / gif |
| `export.audio.music` | `output.audio.music` | path stays project-relative |

Export (`GET /scene/export-argo?project=…` or panel `Export Argo`) produces a bare Argo
manifest: one cue per step that has narration or an overlay, with `scene` from the step id
and the overlay fields above. Extensions degrade with warnings (`badge → callout`, custom
HTML dropped).

> An Argo manifest has no actions — imported scenes are narration/overlay tracks. Add the
> real `click/type/scroll` steps (or match existing steps by `id`) to get a recording.

## Import / export formats

The scene panel's `Import ▾ / Export ▾` buttons default to **our own format**: the project
bundle zip (scene.json + scripts/ + assets/ + blocks, `GET projects/bundle` /
`POST projects/bundle-import`). The dropdown switches between:

| Format | Import | Export | Notes |
|---|---|---|---|
| Project bundle zip (default) | `POST projects/bundle-import` | `GET projects/bundle` | portable project with assets; creates and switches to a new project |
| Argo scenes.json | `POST scene/import-argo` | `GET scene/export-argo` | narration/overlay manifest, see above |
| Excel / CSV step sheet | `POST scene/import-sheet` | `GET scene/export-sheet` | human-editable flow description; import runs through the host AI channel |

The **step sheet** is a spreadsheet view of the scene (one row per step; the exported sheet
uses Chinese column headers for step / action / label / narration / target / overlay / camera /
effects / duration ms / notes). Editing it in Excel/WPS is often easier for non-technical
authors than editing scene.json directly. On import the parsed table is converted into
**real scene steps by AI**: closest real action per row, required fields filled from the
target / notes columns, narration kept verbatim, narration/overlay-only rows become
`wait` steps — then the result goes through `validateScene` before it is written
(`mode=merge|append|replace`, ≤400 rows). Needs the host `invokeAI` channel (same as
script patch / subtitle translation); CSV is served with a UTF-8 BOM so Excel opens it
correctly.

## AI tools in `ai-decide` / `ai-fix`

Both runtime AI points can call tools before answering: they read the live page, optionally
drive it, and only then return a decision value or a repair patch.

```text
ai-decide ──► {"tool":"page.snapshot"} ──► tool-result ──► {"tool":"page.click",...} ──► tool-result ──► {"value":"..."}
ai-fix    ──► {"tool":"page.snapshot"} ──► tool-result ──► {"patch":{"selector":"#real"}}
```

- Protocol is JSON-in-text on top of the existing `ctx.invokeAI` text channel, so the same loop
  works through pi-web, the exported `/ai/chat/completions` endpoint, and the CLI `--ai-url`.
- Tools run in the runner (it owns the live Playwright page); the server drives the loop with a
  90s total budget, 8 rounds, 10s per tool and a 2-consecutive-error circuit breaker.
- Browser tools: `page.info`, `page.snapshot`, `page.screenshot`, `page.assert`, `page.console`,
  `page.network`, `page.click`, `page.dblclick`, `page.hover`, `page.type`, `page.press`,
  `page.scroll`, `page.waitFor`, `cdp.snapshot`, `cdp.send`.
- Desktop tools (desktop surface): `desktop.windows`, `desktop.screenshot`, `desktop.assert`,
  `desktop.click`, `desktop.dblclick`, `desktop.type`, `desktop.key`, `desktop.scroll`,
  `desktop.focus`, `desktop.window`.
- CDP is allowlisted by default (`DOM.*`, `Page.getLayoutMetrics`, `Page.captureScreenshot`,
  `Runtime.getProperties`); Browser/Target/Network/Storage/Fetch/Debugger/Profiler/Security/
  Emulation domains and `Page.navigate` / `Runtime.evaluate` are always blocked.
- Scene privacy masks are honoured: redacted element text is masked before any DOM snapshot reaches
  the model (initial evidence and `page.snapshot` alike).
- Diagnostics are captured while the page runs (console/pageerror ring, failed-request ring) and are
  part of the initial evidence, so a repair does not have to ask for them.
- ai-fix verifies a proposed patch **before** applying it (`page.assert` on the patched selector and on
  each `fx[].selector`); a bad selector is fed back inside the same fix loop instead of burning a heal slot.
- Tool calls are audited twice: `status.json` → `toolCalls` (digest, across every AI step, plus a
  collapsible list in the panel) and `<runDir>/ai-tools.jsonl` (args/result payloads, for replay).
- `step.until` closes the loop: after the AI answers, the runner asserts the target state; a failed
  assertion feeds the reason plus a fresh snapshot back into the loop instead of accepting the answer.
  `retries` defaults to 3; `0` fails fast.
  - browser: `{selector, state: visible|hidden|attached|detached|text, text?, timeoutMs?, retries?}`
  - desktop: `{window: "<title>", state: exists|absent|focused|title, text?, timeoutMs?, retries?}`
    (no DOM — asserts windows via `desktop.assert`)
  - `until` may also be a **list** — every assertion must hold, and a failure names which one
    (`#2/3 …`) so the model knows what to fix.
- Host-channel note: tool history is composed of `user` messages only — the pi-web text channel
  returns empty completions when the message list contains `assistant` turns.
- Sample: `video-studio-samples/ai-tools-demo/` — one `ai-decide` drives `page.type` → `page.click`
  → `page.assert` and is guarded by `until: {selector:"#created", state:"visible"}`.
- **Vision** (`ai.tools.vision`, default off): the decision/repair screenshot is attached as an image
  part, and any `page.screenshot` the model takes is attached on the next turn. Needs a vision-capable
  model (verified with `zai-coding-cn/glm-5.3-flash` and `opencode-go/hy4-flash-free`). The host
  `invokeAI` channel accepts `content` as either a string or a `{type:"text"|"image"}` part list.
- Feature switches: `ai.tools.enabled`, `ai.tools.mutations` (default on), `ai.tools.vision` (default
  off), `ai.tools.maxCalls`, `ai.tools.allowAnyCdp` (default off), `ai.diagnostics` (default on —
  set false for pages that spam the console). The CLI reads them from `AITI_VS_FEATURES`
  (`AITI_VS_FEATURES='{"ai.tools.mutations":false}' pi-web vs record ./demo`).
- **The tool vocabulary is an allowlist, not a blocklist**: `shell`/`fs`/`page.evaluate` are not
  rejected by name matching — they simply do not exist in the catalog, so `aiToolAllowed()` returns
  false and the runner has no branch for them. Need to run commands or complex Playwright flows?
  Use the `script` action (project-trusted `scripts/*.mjs`, hash-verified) — that path is human
  reviewed, the AI tool loop is not a general execution environment.

## @ AI asks (pinned session, layered entries, scene watch)

Ask the AI about the scene from inside the panel. Every ask quotes a machine-usable context
(project, absolute `scene.json` path, disk line ranges, playback position) plus your note, and
sends it to a **pinned chat session** — a per-project binding to one pi-web conversation, so
asks never land in whatever session happens to be open.

Three layered entries:

| Entry | Quote |
|---|---|
| Top action bar `@ AI` (all tabs) | whole project (file-level) |
| Step inspector header `@ AI` | the selected step (`@ scene.json:42-58 → step #05`) |
| Editor header `@ AI` + `@ L42` chip | the editor text selection (`@ scene.json:42-58 (selection) → "excerpt"`) |

Message shape (the skills footer is a fixed trailing section):

```text
[Video Studio] signup-demo · 12 steps · https://example.com
scene.json: /abs/path/signup-demo/scene.json
@ scene.json:42-58 → step #05 click · Click to start   ← step reference
@ scene.json:42-58 (selection) → "excerpt…"          ← editor selection reference
run 2026… · live · playing                           ← live runs only
mode: live · edits apply on the next run             ← live hint
mode: editor has unsaved edits — match the excerpt by content   ← dirty selection
---
<your note>
---
Related skills (read on demand):
- @ <extDir>/skills/video-authoring/SKILL.md — action primitives, scene.json schema v2, …
- @ <extDir>/skills/extension-ui/SKILL.md — operate the panel in the browser
- @ <extDir>/skills/media-transcribe/SKILL.md — transcribe audio/video files
```

Pin lifecycle: the first send opens a **session picker** — searchable by name / first message
/ host full-text content hits; pick an existing session or **create a new one in the current
workspace** (the ask is attached as the first message). The pin persists per project
(`<configDir>/session-pins.json`) across panel close / page reload / host restart; switch,
unpin and open-in-host live on the pin chip; a deleted session 404s, marks the pin stale and
reopens the picker. Pins from other projects in the same workspace are offered as a one-click
**reuse** card.

Sending goes through the host's `POST /api/agent/<sessionId>` prompt channel: a cold session is
attached automatically; while busy the ask queues (`followUp`) — `ai.sceneAsk.steer` (default
off) interrupts the running turn instead.

**Scene watch**: while the panel has the project open, external `scene.json` edits
(`video_scene_save`, ai-fix write-back, CLI, hand editors) are watched (fs.watch, debounced,
content-hashed) and stream into the open editor as a minimal diff — cursor, scroll and the
selected step survive; unsaved local edits are never overwritten (non-blocking banner: load
new / keep mine). Every save echoes back harmlessly.

Feature switches: `ai.sceneAsk.pinned` (default on; off = legacy "send to the currently open
session"), `ai.sceneAsk.mode` (`send` / `draft` — draft fills the composer instead of
sending), `ai.sceneAsk.steer` (default off).

## Human interaction (`user-confirm`)

Some demos need a human in the loop (finish a login, switch a device, pick a data set).
A `user-confirm` step pauses the runner and shows a **floating card in the pi-web page**
(not in the recorded target page):

```jsonc
{ "action": "user-confirm", "id": "login", "kind": "confirm",
  "prompt": "Complete the login in the browser, then click Continue", "detail": "After login the page opens the dashboard",
  "timeout": 300, "onTimeout": "abort", "onCancel": "abort", "pauseCapture": true }
```

- `kind`: `confirm` (default) · `choose` (`options: ["A","B"]`) · `input` (`output: "var:name"`).
- `interaction` at scene level sets defaults (`pauseCapture` / `showInPage`).
- `timeout`: seconds (`0` = no timeout); `onTimeout`/`onCancel`: `abort` | `continue`.
- **Cut or keep the wait**:
  - `pauseCapture: true` (default, jpeg-stitch): stop the screencast while waiting and
    resume on answer, so the wait is **cut out of the video** (paint timestamps shifted,
    step clock excludes the pause).
  - `pauseCapture: false`: keep the wait in the video. Use it for **manual operations that
    are hard to automate** or **teaching/guide mode**. `capture.mode: "video"` cannot pause
    either way (the cut path warns and records a static frame). For manual page operations
    in record mode set `target.headless: false` so the user can actually operate the
    browser (a headless + keep combination emits a warning).
  - `showInPage`: show a prompt banner **inside the recorded page** while waiting. Defaults
    to `true` when keeping, `false` when cutting.
  - Scene defaults: `"interaction": { "pauseCapture": false, "showInPage": true }`; a step's
    own `pauseCapture` / `showInPage` overrides it.
  - Project template `guide` (teaching guide) ships this configuration.
- The card is a plain top-level overlay (project · run, prompt, detail, optional input/
  options, countdown) rendered even when the panel is closed; it also recovers pending
  interactions after a page refresh via `GET /interactions/pending`.
- Fallbacks: panel card (`pendingInteraction` in `GET status`) · API
  `POST /interaction-answer {project, approved?, value?}` · agentTool
  `video_answer_interaction`.
- **Optional external widget mirror**: `AITI_VS_WIDGET_INTERACTION=1` also opens the same
  question in an `aiti-desktop-widget` window (via `@aiti-ai/widget-interaction`, loaded
  lazily). Whoever answers first wins; the panel card stays available, the runner keeps the
  timeout, and a missing package/binary only logs a warning. Useful when the panel is
  minimized or the confirmation must stay outside a desktop recording region.
  - For desktop recordings the card is placed **outside `system.capture.region`** (gap 24 px)
    and its size is pinned, so the layout cannot grow back into the recorded area; when the
    screen has no room the log says so and the card is recorded.
  - Place it on a second monitor or enlarge the screen if the capture covers everything —
    otherwise combine with `interaction.pauseCapture`.
- Dry-run (`check` mode) skips `user-confirm` so selector probes never block.


## Pronunciation disambiguation (pronounce)

Chinese polyphones have no pronunciation-markup channel in the supported TTS engines, so narration
is rewritten to **same-sound, same-tone stand-ins** before synthesis (screen text, subtitles,
SRT/VTT and timeline all keep the original wording):

```jsonc
{
  "pronounce": {
    "useDefaults": true,                  // built-in table from @aiti-ai/tts-polyphone (on by default)
    "rules": [
      { "from": "original phrase", "to": "same-sound stand-in", "note": "pinyin + tone" },
      { "from": "phrase(?!exception)", "to": "same-sound stand-in", "regex": true }
    ]
  }
}
```

- Built-in defaults from `@aiti-ai/tts-polyphone` cover common Chinese polyphone readings (for
  example the readings háng vs xíng and zhòng vs zhōng); per-project rules are only needed for
  proper nouns and domain words. Set `"useDefaults": false` to disable them.
- Project-level `scene.pronounce.rules` applies to every step; `step.pronounce.rules` appends
  after them (later rules rewrite earlier results).
- Synthesis cache keys include the rewritten text, so rule changes re-synthesize correctly and
  never poison previous entries.
- A **cross-project user mapping file** (edited in aiti-ai-speek settings → "Polyphone mappings") is read as a global rule layer between the defaults and scene rules.
- Validated at save time: malformed rules are errors; no-op rules or sentence punctuation inside
  `to` (which would disturb tts-mode subtitle segmentation) are warnings.

## Multilingual narration

A scene has one **base language** and optional translations keyed by BCP-47 language:

```jsonc
{
  "baseLanguage": "en-US",
  "language": "fr-FR",                 // active language for the next run
  "tts": { "voice": "fr-FR-DeniseNeural", "lang": "fr-FR" },
  "subtitle": { "lang": "fr-FR" },
  "steps": [
    {
      "action": "goto",
      "url": "{{target.url}}",
      "narration": "Open the home page",
      "narrationI18n": { "fr-FR": "Ouvrir la page d'accueil" }
    },
    {
      "action": "user-confirm",
      "prompt": "Complete the manual step, then continue",
      "promptI18n": { "fr-FR": "Terminez l'étape manuelle, puis continuez" }
    }
  ]
}
```

- `baseLanguage` (default `zh-CN`) is the language of the base `narration`/`prompt`/`detail` fields.
- `narrationI18n` / `promptI18n` / `detailI18n` hold translations. Missing translations fall back to the base text with a warning.
- `language` is the active run language; the panel header and **Export → Narration engine** both switch it.
  Switching to a non-base language edits the translation fields in the step inspector; **Copy source narration** fills a new translation from the base.
- Default edge voice is chosen per language (`en-US-AriaNeural`, `ja-JP-NanamiNeural`, …); an explicitly configured
  non-default voice is preserved. Vendor TTS receives `tts.lang`; subtitles get `subtitle.lang`.
- Template/user-confirm overlay text uses `i18n`/`propsI18n` maps so the same scene renders in either language.
- **One run per language**: recording timing is driven by the selected language's TTS durations, so switch language
  and record again; runs are preserved side by side (`meta.json` / `report.md` record `language`).
- New projects can choose the video language in the creation dialog (defaults to the UI locale).
- Supported built-in presets: zh-CN, en-US, ja-JP, ko-KR, es-ES, fr-FR, de-DE, pt-BR; other BCP-47 tags can be
  entered in scene JSON and use a prefix-based default voice.
- Scope: this feature localizes **video content**; the extension panel UI follows the host locale (see [UI language](#ui-language)).

## Recording pace

The visual rhythm is controlled by `scene.pacing` (defaults shown):

```jsonc
"pacing": {
  "preStepMs": 250,      // pause before every action (viewer registers the target)
  "settleMs": 300,       // pause after the action before the narration hold (UI animation)
  "minStepMs": 1600,     // minimum on-screen time per step (fixed instant action-only cuts)
  "holdScale": 1.12,     // multiply the narration hold (1.2 = 20% slower visual pace)
  "postStepMs": 400,     // extra time after the narration hold
  "typingDelayMs": 40    // default per-character delay for type steps without delayMs
}
```

These are the **natural** defaults written into new projects/templates; scenes created
before `pacing` existed get the same effective defaults at record time (the runner fallback
matches). The new-project dialog offers a starting preset (Natural / Relaxed / Compact); the overview
shows the active rhythm and the full six-field editor is in **Export → Recording pace** (plus per-step
`pace.preMs/postMs` in the step inspector). Preset `compact` ≈ the old fast behavior;
`relaxed` is for teaching.

- Git old behavior: `"pacing": { "minStepMs": 0, "settleMs": 0, "holdScale": 1 }`.
- Presets in the panel **Export → Recording pace**: Natural (recommended) / Relaxed / Compact (also sets `speedRamp.gapSpeed`).
- Narration speed (`tts.rate`) changes the voice length and therefore the hold automatically.
- `speedRamp.gapSpeed` compresses **dead gaps**, not steps; per-step `playbackSpeed` is a creative
  slow-mo/fast-forward (video + audio), not the global rhythm.
- Live mode uses the same pacing; `check` (dryrun) ignores it.

## Virtual VNC display (`aiti-ui-env`)

By default the browser runs on the host display (`DISPLAY`, or headless when
`target.headless` is true). Set `target.display` to run on the virtual desktop/VNC owned by
the **aiti-ui-env** extension instead:

```jsonc
"target": { "url": "https://example.com/", "display": "vnc", "headless": false }
```

- `"host"` (default) — current behaviour.
- `"vnc"` — start/reuse the ui-env Xvfb + VNC instance, run a **headed** browser on its
  `DISPLAY`, and pass `XAUTHORITY`/DBUS/XDG env to the Playwright child. `headless` is forced
  to `false` (a headless browser has no window to show or operate through VNC); validation
  emits a warning if the scene says otherwise.
- Per-run override: the panel header **Display: Desktop / Virtual VNC** (record/live/dryrun) without
  editing `scene.json`; the API accepts `display: "host"|"vnc"` on `POST /record`, `/live`,
  `/dryrun`.
- While the virtual display is selected, **🖥 VNC** opens the noVNC viewer (ui-env panel must
  have `behavior.vnc` enabled). `user-confirm` with `headless:false` is usable there, and the
  recording remains deterministic.
- Requires the `aiti-ui-env` extension + its Linux dependencies (`xvfb`, `openbox`, `x11vnc`,
  `novnc`). A missing display fails the job with a clear error instead of silently falling
  back to the host desktop. Existing VNC instances are reused (no new port/process per run).
- `display` is recorded in the run status (`displayInfo.display`) and shown as a `VNC :154`
  chip in the panel.

## Workspaces and project discovery

The sidebar is two levels: **workspace folder → video project**.

- A workspace is any absolute folder you add. A project is an **immediate child directory
  containing `scene.json`** — the marker works like `package.json` for npm packages. The scan
  is deliberately one level only (no recursion).
- The built-in **Video Studio** workspace keeps legacy projects under
  `<stateDir>/video-studio`; it is a system row and does not count toward the limit.
- The current pi-web cwd (`window.__piWebCwd`) is auto-added once as a workspace, so the
  current workspace is the default place to browse/create video projects. Removing an
  auto-added workspace remembers the dismissal.
- At most **3 unpinned** user workspaces are allowed. Pin a workspace (`★`) to keep it beyond
  the limit; the managed workspace is always pinned and cannot be removed.
- Workspace keys are stable (`w-xxxxxxxx`); managed project keys stay the legacy `<dir>`,
  external project keys are `<workspace>/<dir>`. Existing scripts/bookmarks keep working.
- Workspace config lives in `<configDir>/workspaces.json`; removing a workspace never deletes
  files, and project deletion still goes to the system trash.

Create from the sidebar `+` (current workspace), the workspace menu, or the New project
dialog's workspace selector. `scene.json` imports go to the active workspace.

**Add workspace** reuses the host `pathPicker` (recent projects / default directory / browse
folders) with a typed-path fallback. Advanced actions:
- **Get a workspace…** opens Workspace Hub; clone/upload/local/new selections come back via
  the `aiti-quickstart:open-hub` `detail.onSelect` callback (no new-session switch).
- **Upload workspace…** delegates to session-manager's `uploadWorkspace` service.
- **Current workspace** fills `window.__piWebCwd`.

## Shared read-only source root

Multi-locale archives (for example the aiti-videos layout `videos/<slug>/zh-CN` +
`videos/<slug>/shared/`) can keep locale-neutral sources once in a sibling `shared/`
directory. Add `videos/<slug>` as a workspace: each locale directory is a project and
the sibling `shared/` is picked up automatically as a **read-only** fallback root.

- Discovery order: env `AITI_VIDEO_STUDIO_SHARED_ROOT` → `project.json` `"sharedRoot"`
  (relative to the project dir or absolute) → sibling `../shared` next to the project
  directory (ignored when it contains `scene.json`, i.e. it is itself a project).
- Reads use **project file first, shared fallback**: `assets/` (media steps, posters,
  image-card overlays, subtitle `src`, music), film `src`, custom block HTML, trusted
  `scripts/*.mjs` (the trust hash covers shared scripts too), `setup.launch` node
  `program` and `envFile`, and files served to overlay/caption windows. A project file
  with the same relative path overrides the shared one. The resolved root is exported
  to spawned setup services as `AITI_VIDEO_STUDIO_SHARED_ROOT`.
- Writes never touch the shared root: uploads, generated assets, replaces, trims and
  script edits stay in the project directory. The assets workbench lists shared-only
  files with a read-only badge and rejects replace/trim/delete on them. Project bundles
  merge shared files in (project overrides win) so exported zips stay self-contained.

## Layout

| Path | Purpose |
|---|---|
| `index.ts` | server entry: REST API + agentTools + event publishing |
| `server/shared-root.ts` | read-only shared source root discovery + project-first read fallback (assets/scripts/film/setup) |
| `runner/shared-path.mjs` | runner-side mirror: shared script/file resolution from `job.sharedRoot` |
| `server/scene.ts` | scene schema v2 validation, template/when expressions, presentation catalog |
| `shared/pacing.ts` | pacing defaults/presets shared by server generation and the panel |
| `shared/languages.ts` | language presets, edge voice mapping, BCP-47 helpers |
| `server/language.ts` | resolve narration/prompt/overlay translations before a run |
| `server/templates.ts` | starter scenes for new projects (blank/landing/tour/mobile/decide), pacing preset applied |
| `server/store.ts` | project/run layout, rename/duplicate/trash/cleanup, system trash |
| `server/workspaces.ts` | workspace registry, scene.json discovery, project keys, 3-unpinned limit |
| `server/tts.ts` | edge + OpenAI-compatible + ElevenLabs/Gemini/Sarvam/Kokoro engines, SHA-256 cache |
| `server/stitch.ts` | CDP frame manifest → concat demuxer → `raw.mp4` (paint-time durations, tail padding) |
| `server/compose.ts` | SRT/VTT/chapters, speed ramp, transitions, camera zoompan, motion blur, frame PNG, audio mix, encode, formats, waveform, report |
| `server/jobs.ts` | pipeline orchestration (tts → record → stitch → compose), batch queue, clip/resynth |
| `server/ui-env.ts` | aiti-ui-env virtual display/VNC adapter (start/reuse, resolve DISPLAY env) |
| `runner/runner.mjs` | spawned replay executor (JSONL events on stdout, answers on stdin) |
| `runner/env-setup.mjs` | pre-launch services (spawn/readiness/reuse, shared-root node program/envFile fallback), Playwright assertion engine, cleanup phase (postComplete → stop → clean) — shared by both runners |
| `runner/post-complete.mjs` | `setup.postComplete` cleanup-script loader (trusted `scripts/*.mjs` channel), shared by both runners |
| `runner/system-runner.mjs` | desktop surface executor (x11grab/gdigrab/avfoundation capture, os-* actions, hybrid browser steps), same setup lifecycle |
| `skills/video-authoring/` | AI authoring entry (`SKILL.md`) + per-feature `references/`: schema, actions, presentation, authoring, desktop, media/generation, interop, ops |
| `skills/extension-ui/` | AI panel/UI operation guide: open dialog, projects, steps, assets, runs, live controls |
| `client/src/app.tsx` | panel shell: workspace/project sidebar, tabs, overview, project CRUD, batch |
| `client/src/scene-panel.tsx` | structured scene editor (step list + inspector + JSON) |
| `client/src/json-editor.tsx` | CodeMirror 6 JSON pane (highlight/lint/step selection/fullscreen) |
| `client/src/step-inspector.tsx` | per-action forms + overlay/FX/camera editors + block gallery |
| `client/src/export-panel.tsx` | presentation/export controls |
| `client/src/runs-panel.tsx` | artifacts table, preview, waveform seek, clip, cleanup |
| `client/src/global-interaction.ts` | always-mounted floating confirm/choose/input card |

## Data

- Managed projects + runs (scene.json, videos, narrations, timeline) → `<stateDir>/video-studio/`
- External workspaces → any absolute folder; each project is a direct child with `scene.json`
- Workspace registry (paths/pins/dismissed cwd) → `<configDir>/workspaces.json` (small config)
- Project-local dependencies: `auth/` (storage state), `assets/` (music), `blocks/` (custom HTML)
- TTS cache (regenerable) → `<cacheDir>/video-studio/tts/`
- User-initiated project/run deletion → **system trash** (freedesktop); this extension keeps no
  trash of its own. Regenerable intermediates (`pass-a.mp4`, `frame.png`, `frames/`, `shots/`)
  are deleted directly and can be cleaned from the panel.

## API (under `/api/extensions/aiti-video-studio`)

`GET health` · `GET/POST/PATCH/DELETE workspaces` · `GET/POST/PATCH projects` (`POST` accepts `workspace`, `pacingPreset: natural|relaxed|compact`, `language: en-US`) · `GET projects/export` · `GET projects/scripts` · `POST projects/trust` ·
`POST projects/import|duplicate|delete` · `GET projects/templates` ·
`GET/POST scene` · `POST scene/validate` · `GET scene/map` (step line spans + skill index) · `POST scene/watch|unwatch` · `GET/POST scene/session-pin` · `POST record {compose?,viewport?,display?,language?,sceneFile?}` ·
`POST dryrun {until?,display?,language?,sceneFile?}` · `POST live {display?,language?,sceneFile?}` · `POST control {action:pause|resume|skip|jump,step?}` · `POST compose {resynth?}` · `POST clip` · `POST record-all` ·
`POST interaction-answer` · `GET interactions/pending` ·
`POST runs/delete|cleanup|cleanup-temp` · `POST cancel` · `POST decide-answer` ·
`GET status` · `GET runs` · `GET artifact` · `GET tts-voices` · `POST tts-probe`
· `GET scene/export-sheet` · `POST scene/import-sheet`

Artifacts: `final.mp4`, `final.srt`, `final.vtt`, `final-9x16.mp4`, `final-1x1.mp4`,
`final.gif`, `report.md`, `verify.json`, `pace.json`, `delta.csv`, `waveform.png`, `chapters.txt`, `clip-<from>-<to>.mp4/.gif`,
`raw.mp4`/`raw.webm`, `timeline.json`, `meta.json`, `status.json`, `shots/*.png`,
`narration-NN.mp3`.

`final.mp4` embeds mov_text soft-subtitle tracks (switchable CC, ISO 639-2 language tags;
one extra track per language covered by `narrationI18n` / `segments.textI18n`) plus the
explicit `output.metadata` atoms — machine-readable without the sidecars. `report.md` /
`meta.json` record the embedded tracks under `embeddedSubtitleTracks`.

Job progress is published on the `aiti-video-studio:jobs` event-bus topic (no polling).

## Generation provider registry

Until pi models image/video generation models in `models.json`, Video Studio
keeps its own registry:

```
<configDir>/generation-providers.json      # ~/.pi/web/data/aiti-video-studio/config/
```

```jsonc
{
  "version": 1,
  "providers": {
    "zhipu": {
      "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
      "apiKeyVault": "zhipu-key",            // preferred: aiti-secret-vault alias
      "models": [
        { "id": "cogview-3-flash", "kind": "image" },
        { "id": "cogvideox-flash", "kind": "video" }
      ]
    },
    "pollinations": {
      "baseUrl": "https://image.pollinations.ai/prompt",
      "models": [{ "id": "flux", "kind": "image" }]
    }
  }
}
```

**Host image models need no entry.** pi ships image-generation models
(`openrouter-images`) and pi-web exposes them through `ctx.core.generateImages`;
Video Studio consumes that, so `generation.model: "openrouter/openai/gpt-image-1"`
works with the host's own credentials and no registry row. Registry entries win
when both name the same ref. Host models are image-only (pi has no video
generation abstraction).

**Host image models work through two dispatches.** pi's built-in
`openrouter-images` implementation posts to `chat/completions`, which only serves
models that return inline images in a chat reply; OpenRouter's dedicated image
models reject that (`404 ... use /api/v1/images`). pi-web therefore registers a
sibling provider, **`openrouter-image-api`**, that speaks
`POST /api/v1/images/generations` (tier/size vocabulary handled, base64 out), so
those refs work:

```jsonc
"generation": { "model": "openrouter-image-api/black-forest-labs/flux-3-image" }
```

Verified 2026-11-23: 1024×1024 product photo in ~25 s, end-to-end `record` +
`final.mp4` (sample: `video-studio-samples/provider-host-image/`). Region-locked
models still answer 403 (e.g. Gemini image) — the error is surfaced verbatim.

A degraded provider never overwrites real candidates: if a scene's
`generation.model` cannot be resolved where the run happens (e.g. the CLI has no
host image API), materialization reuses the existing non-mock candidates and
warns, or fails loudly — it does not silently regenerate mock color cards.

A scene then names one entry and nothing else:

```jsonc
"generation": { "model": "zhipu/cogview-3-flash" }
```

- `generation.model` **overrides** the legacy `generation.provider/baseUrl/apiKey*` block.
- Unknown `provider/model` with no legacy `provider` degrades to mock with a warning.
- Keys: `apiKeyVault` (alias, resolved at call time) or `apiKeyEnv`; never literals.
- Reference images (image-to-image): `ai-gen-image` `refs` with role `reference` or
  `first-frame` are sent to host models as image input (`mask` stays metadata only);
  `POST /ai/images/generations` also accepts OpenAI-style
  `images: [{ b64_json | data, mime_type | mimeType }]` (first 4).
- HTTP surface: `GET /ai/models`, `POST /ai/images/generations` (stateless, base64,
  returns every candidate for `n > 1`), `POST /ai/videos/generations`,
  `POST /ai/videos/status`, `GET|POST /ai/providers`.
- CLI: `gen-providers list | path | check | use-vault <provider> <alias> | set <file.json>`.
  - `check` prints one row per provider with **booleans only** (vault alias present / env var set / anonymous OK); exit 1 when something is not ready.
  - `use-vault` verifies the alias exists, then switches that provider to `apiKeyVault` and **removes `apiKeyEnv`** so exactly one credential source remains.
- Panel: the `vault alias` field suggests existing aliases (`GET /ai/vault-aliases`), and
  saving returns readiness warnings for providers that cannot run yet (dangling
  alias / unset env). **Export → Generation models → Edit** edits the same file (providers, baseUrl, credential source, models, adapters). Entries whose provider id is not a known adapter and whose model omits `adapter` cannot run — the panel lists them under "inactive" with the reason instead of hiding them.

## Generative media (P0a)

`ai-gen-image` / `ai-gen-video` steps are materialized before recording into normal `media` segments. P0a is a local deterministic mock (ffmpeg color card + `assets/gen/<id>/meta.json`), so it needs no network or API key; browser surface only. `count` keeps c1..cN and `pick` selects one; `refs` materializes upstream ai-gen candidates first (cycle-checked). The Scene inspector has Generate / candidate thumbnails / pick / refs editor, backed by `/gen/run`, `/gen/candidates`, `/gen/pick`. Candidate files are fingerprinted (prompt/seed/size/count/refs/provider, including the selected upstream ref file), so changing the prompt or an upstream pick regenerates instead of silently reusing old images. Provider keys can come from `aiti-secret-vault` via `generation.apiKeyVault` / `tts.apiKeyVault` (alias only; resolved server-side at call time, never stored or logged). `generation.fallback` (editable in Export) retries a provider chain after the primary fails (e.g. zhipu 429 → pollinations → mock). Each candidate set records local accounting in `meta.json` (`lastRunMs`, `updatedAt`, `candidateCount`) and the wall shows the wall time; provider cost/billing needs an external usage contract (see the plan). The candidate wall shows provider / candidate-count / `stale` / `refsStale` badges, a contact sheet (`POST /gen/contact-sheet`), generation progress from job events and a Cancel button. `generation.concurrency` (1..4) parallelizes independent `ai-gen-*` steps in topological layers; `generation.maxNewCandidates` (default 8) is a hard budget. `dependsOn` on any step skips dependents when a prerequisite did not complete, and a `dependsOn` entry pointing at another `ai-gen-*` step becomes a reference image. `GET /gen/preflight` summarizes missing candidates / `stale` / `refsStale` for every generated step (stale never blocks recording); `POST /gen/recover` re-checks pending cloud video tasks once after a restart (no polling). The Export panel exposes the same `generation` provider fields; the scene can opt into Zhipu `cogview-3-flash` (`generation.provider:"zhipu"`, `apiKeyEnv:"ZHIPU_API_KEY"`; free tier watermark), the host's own image models (`generation.model:"<provider>/<modelId>"` resolved to the `core` adapter → pi-web `ctx.generateImages`; credentials stay in the host), Cloudflare Workers AI (`generation.provider:"cloudflare"`, accountId + CLOUDFLARE_API_TOKEN) or Pollinations anonymous image fallback (`generation.provider:"pollinations"`, no key), or an OpenAI-compatible image provider with `generation.provider:"openai"`, `baseUrl`, `model`, `apiKeyEnv`; the provider endpoint is tested against a local mock. Full hosted-provider validation is still pending.

```jsonc
{ "action": "ai-gen-image", "id": "hero", "prompt": "blue sky", "durationMs": 4000 }
```

## AI video subtitles (P1)

`media` / `ai-gen-video` steps accept a multi-segment subtitle model:

```jsonc
"subtitle": {
  "mode": "asr",          // explicit | asr | tts | off
  "asrEngine": "local",   // local (SenseVoice+fsmn-vad) | mock | cloud
  "segments": [
    { "text": "First sentence", "startMs": 0, "endMs": 1200 }
  ]
}
```

- `mode:"tts"` splits the step narration into sentences (CJK sentence enders plus `;` / `|`), synthesizes one mp3 per part and emits one subtitle cue per part (e2e: 3 sentences → 3 consecutive SRT cues, `narration-XX-01.mp3`…).
- `mode:"asr"` transcribes the video audio at materialization time (`transcribeVideoSubtitles`): fsmn-vad timestamps + SenseVoiceSmall text via `server/asr-local.py` (aiti-ai-input asr-venv); mock engine is the test default; cloud (glm-asr-2512) is an optional fallback.
- No audio track + `asr` → clear error (use `tts`/`explicit`).
- `segments` flow into the existing static-subtitle SRT pipeline (multi-cue); segments win over `src` to avoid duplicates.
- Optional AI correction: `"alignAi": true` (+ `"hotwords"`) runs one strict JSON pass through invokeAI/`--ai-url`; every output cue must anchor ASR spans via `from`, invalid output falls back to the original ASR segments.
- ASR results are cached in `assets/gen/<id>/asr.json`; re-compose reuses them (no second transcription).
- Burn-only ASS placement tags stay out of `final.srt`/`final.vtt` (separate `.final.burn.srt`).
- `segments[].textI18n` localizes cue text through the scene language (`applySceneLanguage`); missing translations raise a warning.
- capture/live media overlays cycle cues on the media clock (relative to the segment span), honoring `position`.
- CLI: `gen-transcribe <project> <id>` writes segments + `assets/gen/<id>/c1.srt` back into scene.json.

### Subtitle review

`media` video steps with `subtitle.segments` get an inline **Subtitle review** block in the step
inspector: the step's clip plays with the active cue highlighted, clicking a cue seeks, and
`-100ms/+100ms` shift every cue (refusing shifts that would overlap). Segments can be exported /
imported as JSON, and for a non-base `language` the **Translate all** button runs one strict-JSON
AI pass (`POST /subtitle/translate`) that fills `segments[].textI18n` — a malformed answer falls
back to the base text with a warning instead of writing half-translated cues.

## External media transcription (P2)

Any local audio/video file — not just project material — can be transcribed into subtitle
artifacts via `server/transcribe.ts`:

- Engine chain reuses the ASR layer: `aiti-ai-input.asr` service facade → local asr-venv
  (fsmn-vad + SenseVoiceSmall) → cloud (glm-asr-2512) → `mock` (explicit only, tests).
  Timestamps always come from local ffmpeg segmentation; engines only produce text.
- Videos are stripped to their audio track first (`ffmpeg -vn`); a video without an audio
  track is a hard error, and so are files over 500MB / 2h.
- Sidecar artifacts land next to the source (or in `outDir`): `<stem>.transcript.md`
  (plain text + timestamped cue table), `<stem>.srt`, `<stem>.vtt`, `<stem>.segments.json`.
- Path allowlist: only `/.pi-attachments/` directories and video-studio workspaces by
  default; the extman feature `transcribe.allowAnyPath` lifts it.
- Chat-agent tool `video_transcribe` (see the `media-transcribe` skill): transcribes a file
  and returns the full transcript text. Chat attachments (`@.pi-attachments/*.mp3|mp4|…`)
  cannot be read by the agent's `read` tool — pi-ai has no audio/video content blocks — so
  this is the bridge that lets any model consume them.
- Background tasks: `POST transcribe/start` enqueues (concurrency 1, artifact-cached on
  re-request), `GET transcribe/task?id=` / `transcribe/tasks` inspect, completion frames
  publish on the `aiti-video-studio:jobs` topic (`kind:"transcribe"`).
- The client (`transcribe-watch.ts`) auto-starts transcription when an audio/video @mention
  appears in the composer (upload insert or send-time scan, zero polling) and toasts on
  completion (feature `transcribe.notify`).

## Standalone CLI

`vs trust <project> [--yes]` prints the project script list and tree hash and (after confirmation) enables `project.json` scripts trust for CLI-only workflows (same hash gate as the Scene tab). `setup.launch` / `script` / `dynamic` steps require this once per script change.

The pipeline can run from the terminal without opening the pi-web UI. The CLI is registered as
the pi-web extension command `pi-web vs` (package.json `piWeb.cli` → `cli/pi-web-cli.mjs`):

```bash
# registered extension command (target an instance with --port / --base-path / --root)
pi-web vs check  ./demo
pi-web vs record ./demo            # film-demo projects (surface: "film") use the same record/check commands
pi-web vs compose ./demo --run <runId>
pi-web vs plan ./demo --prompt "demo the signup flow" --ai-url <url> [--dry-run]

pi-web vs ffmpeg-status
pi-web vs doctor
pi-web vs gen-run  ./demo hero
pi-web vs gen-list ./demo hero
pi-web vs gen-pick ./demo hero c2
pi-web vs gen-video-status ./demo clip
pi-web vs tts-probe
pi-web vs voices
pi-web vs audio-devices
pi-web vs vault-list

# post-export QA (any project/run or standalone mp4)
pi-web vs pace   ./demo --run latest
pi-web vs verify ./demo --run latest --web --out /tmp/qa
pi-web vs verify ./any.mp4 --web --fps 30 --size 1920x1080 --json

# beat grid / one-shot attack candidates
pi-web vs beat   ./demo --run latest
pi-web vs beat   assets/bgm.mp3 --fps 30 --json --out /tmp/beats.json
pi-web vs beat   sfx/clap.wav --fx --frame 42 --json
```

Direct execution (when the pi-web launcher is unavailable, or from an extension checkout):

```bash
node <extDir>/cli/aiti-video-studio.mjs check ./demo   # GET .../cli-info returns <extDir> and cli path
node cli/aiti-video-studio.mjs record ./demo           # from the extension directory; `vs` bin also works
```

- `pace <project|mp4>`: editorial pace review (`pace.json`) — sustained low-activity windows and review windows with overlapping subtitle cues; `--tail` (default 1.2s), `--window` (default 1.4s), `--samples` (include per-100 ms rows).
- `verify <project|mp4>`: decoded export verification (`verify.json` + `delta.csv`, optional `overview.png` contact sheet) — frame count/fps, PTS regularity, doubled frames, local flashes, isolated spikes, low-motion runs, EBU R128 loudness/true peak, audio/picture offset; `--web` enforces the H.264/yuv420p/limited bt709 + AAC 48 kHz master spec and checks Rec.709 codec headers vs container; `--fps/--size/--minimum/--max-peak/--silent/--out/--no-sheet/--sheet-width`; exits 1 when `errors` is non-empty.
- Every `compose` runs both automatically: `verify.json` / `pace.json` / `delta.csv` land in the run dir, and `report.md` gains `## Export verification` / `## Pace review` sections (`verify` issues are added to `warnings`). Subtitle/narration reading-speed warnings use 5.5 CJK chars/s and 4.5 words/s limits. Details: [skills/video-authoring/references/export-qa.md](skills/video-authoring/references/export-qa.md).
- `beat <project|audio|video>`: music beat grid (`beats.json` + `timing.csv`, per-beat frames/attacks/RMS/bass; project mode analyses `scene.output.audio.music` when present and writes into the run dir) and `--fx` one-shot attack/peak candidates with optional `--frame` placement seconds. `--start/--seconds/--bpm/--zero/--fps/--out/--json`. Pure Node + ffmpeg (no Python); details in [skills/video-authoring/references/beat-sync.md](skills/video-authoring/references/beat-sync.md).

- Reuses the same data root as pi-web: `~/.pi/web/data/aiti-video-studio` (`AITI_VS_DATA_ROOT` overrides); when run through `pi-web vs`, the extension data root follows the target instance's data root (`<dataRoot>/aiti-video-studio`).
- Accepts a project directory containing `scene.json`, a managed project key, or a project name.
- `--json` emits structured JSONL on stdout; progress stays on stderr.
- `plan` authors a scene.json through an OpenAI-compatible endpoint, validates it with the real
  scene validator and refuses to write on errors; `--dry-run` prints instead of writing and
  `--force` overwrites an existing scene.json. `--gen-concurrency` applies to `record`/`check`.
- `--auto` approves confirmations and picks the first choice for non-TTY runs.
- `--setup-cleanup default|always|never` overrides the cleanup policy for `scene.setup` (e.g. `never` keeps the demo app running after the recording so you can inspect it).
- `--no-checks` is the runtime exception for the check gates: it skips all guard/expect gates for this run (implicit and explicit; `scene.checks` is the file-level knob, `AITI_VS_CHECKS=off` the env fallback).
- `--ai-url`, `--ai-model`, `--ai-key` connect the two runtime AI points (`ai-decide`, `ai-fix`) to any OpenAI-compatible chat completions endpoint. pi-web hosts the same endpoint at `/api/extensions/aiti-video-studio/ai/chat/completions`, so no external gateway is required.
- Uses a per-project `.aiti-video-studio.lock` (stale PID detection) so two CLI processes cannot record the same project concurrently; pi-web jobs remain process-local.
- Does not include live mode in this version.

## Film scenes (`surface: "film"`)

For motion graphics / intros / typographic or data animations where there is no real web page to record, a scene can be a **seek-driven local HTML movie**:

```jsonc
{
  "name": "launch-clip",
  "surface": "film",
  "target": { "viewport": { "width": 1920, "height": 1080 } },
  "film": {
    "src": "film/index.html",       // project-relative HTML; exposes window.__seek(t, frame) (async allowed)
    "durationMs": 12000,
    "fps": 60,
    "background": "#0b0f17",
    "cues": [
      { "at": 500,  "text": "One place to edit every clip." },
      { "at": 5200, "text": "Cut to the beat \u2014 in one pass.", "ms": 2600, "voice": "en-US-AvaMultilingualNeural" }
    ]
  },
  "steps": [],
  "output": { "formats": ["9:16"], "audio": { "loudnorm": true, "music": "assets/bgm.mp3", "duck": true } }
}
```

- `film-runner.mjs` serves the project over a loopback HTTP server, opens `film.src` in headless Chromium, and for every frame calls `seek(frame / fps, frame)` → waits two animation frames → screenshots PNG; ffmpeg encodes `raw.mp4` (H.264 CRF 16, BT.709, yuv420p at `film.fps`), which then flows through the ordinary compose pipeline.
- The page receives `window.__FILM_META = { width, height, fps, durationMs, totalFrames }` before its scripts run and must draw the full frame as a pure function of `t`/`frame` (no `Math.random`, `Date.now`, timers or self-running CSS animations). Relative assets, ES modules, `fetch`, fonts and WebGL work against the loopback server. `film.seek` can point at any global function path (e.g. `app.render`), `film.seekTimeoutMs` (default 15000) bounds how long the runner waits for it after load, and `film.cues` is single-language (no per-cue translations).
- `film.cues` (`at`, `text`, optional `ms`, `voice`) drives TTS narration + burned/soft subtitles + chapters exactly like step narrations; `steps` must be `[]`. All audio/output options (music, ducking, two-pass loudnorm, formats, metadata, transitions, verify/pace) apply; `pi-web vs compose` re-composes without re-rendering frames.
- Not supported on film scenes: non-empty `steps`, `setup`, `live` mode, `ai-decide`/`ai-fix`/`media`/`include` steps and overlay/fx/annotate injection (the film draws its own visuals); `capture` is ignored (fps = `film.fps`) and `deviceScaleFactor` is fixed at 1.
- `pi-web vs check ./film-demo` loads the page and calls `seek(0)` without rendering; `pi-web vs still ./film-demo --at 0.5,2,4.5,9` renders look-dev stills (+ `sheet.jpg` contact sheet) without encoding; `pi-web vs record ./film-demo` renders and composes. Contract, template and tips: [skills/video-authoring/references/film-scenes.md](skills/video-authoring/references/film-scenes.md); code-first workflow and the 10 s Three.js demo: [skills/video-authoring/references/code2video.md](skills/video-authoring/references/code2video.md), `demos/threejs-film/`.
- WebGL2 works in headless Chromium via SwiftShader (CPU); WebGPU is unavailable. Three.js scenes render at ~150 ms/frame (720p) / ~210 ms/frame (1080p); load `three` as a local ES module from inside the project (see `demos/threejs-film/`).

## Post-export QA (`verify` / `pace`)

Every compose produces technical QA and an editorial pace report on the decoded `final.mp4`:

- **`verify.json`** (plus **`delta.csv`**, per-frame `frame,seconds,delta,luma,mono_peak_dbfs`) — frame count/fps/duration, PTS regularity, doubled-frame (pulldown) patterns, local one-frame flashes, isolated spikes, low-motion / near-solid runs, EBU R128 integrated loudness + true peak, audio/picture start offset and duration difference, and the `--web` master spec (H.264 yuv420p progressive limited bt709, square pixels, AAC stereo 48 kHz, plus `trace_headers` first-frame VUI vs container color tags for limited Rec.709).
- **`pace.json`** — 192 px proxy sampled every 100 ms, each sample compared with the picture 200 ms earlier: sustained low-activity windows (`quiet_runs`, area < 3.5% and centre < 8.5% for ≥ 0.9 s), weakest review windows (`inspect`), and the strongest window (`strongest`), each labelled with overlapping subtitle cues. A cue to look, never a quality score.
- **`report.md`** gains `## Export verification` and `## Pace review` sections; `verify` issues are appended to `warnings` (prefixed `verify:`). `verify.json`, `pace.json` and `delta.csv` stay in the run directory and appear in `meta.json` (`verifyFile`, `paceFile`).
- **Subtitle reading speed**: compose warns when a cue exceeds 5.5 CJK characters/s or 4.5 Latin words/s (ASS placement tags are stripped).
- **CLI**: `pi-web vs verify <project|mp4> [--web] [--fps N] [--size WxH] [--minimum S] [--max-peak dBTP] [--silent] [--out DIR] [--no-sheet] [--json]` (default output: `runs/<run>/verify/` or `<video>.review/`; exit code 1 when `errors` is non-empty) and `pi-web vs pace <project|mp4> [--tail 1.2] [--window 1.4] [--samples] [--out FILE] [--json]`. No Python dependency.
- Compose resamples the audio mix to 48 kHz AAC, so `--web` (H.264/yuv420p/limited bt709 + AAC stereo 48 kHz + Rec.709 codec headers) passes on freshly composed files.

See [skills/video-authoring/references/export-qa.md](skills/video-authoring/references/export-qa.md) for field references, thresholds, JSON shapes and issue troubleshooting.

## Requirements

- `playwright` (declared dependency; resolved from the shared webRoot node_modules) with a
  Chromium browser: panel jobs use the global default, agent-tool jobs honor the per-session
  override from **Session environment → Browser** (`AITI_BROWSER` token / `AITI_BROWSER_EXECUTABLE`
  env from bash sessions). Resolution: explicit choice → system Microsoft Edge → Google
  Chrome/Chromium → Playwright's bundled Chromium. Missing browsers fail with guidance; downloads
  (Chromium / Firefox) are user-triggered in the `aiti-ui-env` browser dialog with an adaptive
  official/npmmirror source. Firefox/WebKit choices fall back to auto Chromium with a warning.
  `AITI_BROWSER=bundled` forces the Playwright build; `PLAYWRIGHT_BROWSERS_PATH` relocates the cache.
  Browser window visibility follows **Session environment → Browser → Show browser window** (global /
  per-session, default headless) unless the scene sets an explicit `target.headless`; a VNC
  `target.display` always forces headed. `AITI_BROWSER_HEADLESS=0` is the env fallback when no
  global preference is saved.
- `ffmpeg` + `ffprobe`: PATH, `~/.local/bin`, or `AITI_FFMPEG_BIN`/`AITI_FFPROBE_BIN`.
  If missing on Linux/Windows, video-studio downloads the portable BtbN suite via **justget**
  (GitHub + China mirrors racing) into `<cacheDir>/video-studio/ffmpeg/`; override with
  `AITI_FFMPEG_CACHE`. Check/install explicitly with `GET .../ffmpeg/status` and
  `POST .../ffmpeg/install`. macOS currently expects a system ffmpeg (no portable BtbN asset).
  Filters used: `cas`, `zoompan`, `subtitles`, `gradients`, `geq`, `loudnorm`, `tblend`,
  `rgbashift`, `noise`, `showwavespic`.
- `edge-tts` (PATH / `~/.local/bin` / pipx; feature `tts.bin` or env `AITI_EDGE_TTS_BIN`)
  — or another configured engine (`openai`/`elevenlabs`/`gemini`/`sarvam`/`kokoro`)
- Vendor TTS keys (env): `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`, `GEMINI_API_KEY`,
  `SARVAM_API_KEY`; Kokoro needs `kokoro-js` + `@huggingface/transformers` in the shared root
- Optional: `wmctrl` (pins the live caption window on top; Linux/X only)
- Optional: a working hardware H.264 encoder (auto-probed with a real test encode; disable
  with `output.gpu: false` or `AITI_DEMO_GPU=0`)
- AI decisions need the host `ctx.invokeAI` channel; the model chain is configurable via
  the `ai.model` feature (comma-separated `provider/modelId` fallback list)
- Client build uses `vite` + CodeMirror 6 (devDependencies only; bundled into `dist/`)

**Note:** changing the pinned playwright version requires a pi-web restart (the old copy
stays in the process module cache otherwise). Live mode requires a display (`DISPLAY`).

## Scene sketch

```jsonc
{
  "name": "my-demo",
  "baseLanguage": "zh-CN",
  "language": "en-US",
  "target": { "url": "https://example.com/",
              "display": "host", // "vnc" = aiti-ui-env virtual display (headed)
              "viewport": { "width": 1280, "height": 720, "deviceScaleFactor": 1 } },
  "capture": { "mode": "jpeg-stitch", "fps": 30, "quality": 82 },
  "cursor": { "mode": "continuous", "color": "#3b82f6" },
  "tts": { "voice": "zh-CN-XiaoxiaoNeural" },
  "subtitle": { "style": "bottom-bar" },
  "output": {
    "frame": { "padding": 40, "borderRadius": 14, "background": { "type": "auto" } },
    "transition": { "type": "fade-through-black", "durationMs": 800 },
    "speedRamp": { "gapSpeed": 2 },
    "motionBlur": true,
    "audio": { "loudnorm": true, "music": "assets/bgm.mp3" },
    "formats": ["9:16", "gif"], "chapters": true, "sharpen": { "strength": 0.5 }
  },
  "vars": {},
  "steps": [
    { "action": "goto", "url": "{{target.url}}", "narration": "Welcome to the demo page" },
    { "action": "waitFor", "selector": "h1" },
    { "action": "highlight", "selector": "h1", "narration": "This is the main heading",
      "overlay": { "type": "headline-card", "title": "Demo walkthrough", "placement": "top-right", "motion": "slide-in" } },
    { "action": "click", "selector": "#get-started", "narration": "Click to start",
      "fx": [{ "type": "spotlight", "selector": "#get-started", "dim": 0.55 }],
      "camera": { "selector": "#get-started", "scale": 1.25, "durationMs": 800, "holdMs": 1200 } },
    { "action": "screenshot", "name": "final" }
  ],
  "onError": "abort"
}
```

Actions: `goto / click / dblclick / hover / type / press / scroll / wait / waitFor /
highlight / evaluate / screenshot / verify / ai-decide / user-confirm` — full catalog, overlay/effect/block
references and authoring guidance under `skills/video-authoring/` (entry `SKILL.md` + `references/*.md`); panel operation guidance is in
`skills/extension-ui/SKILL.md` (both surfaced to AI via the extension `ai.skills` contract and mutually linked).

## Live presentation control

A `live` run accepts presentation commands from the overview card:

- **⏸ Pause / ▶ Resume** — pauses at the next safe point (between actions/waits); the runner
  emits `control-state` so the panel shows the real state.
- **⏭ Skip current** — skips the current step's remaining pause/hold and moves on.
- **Choose scene / step…** — jump to any step index in the scene (page state is not reset;
  jump targets should be chosen with care).
- **■ Stop** — ends the run.

API: `POST /control { project, action: pause|resume|skip|jump, step? }`. The control channel
is only enabled for `mode: "live"`; recorded runs remain deterministic. Commands sent while
the Playwright child is still launching are queued and drained on attach.

## Privacy masks

Hide private page content before it is recorded:

```jsonc
"redact": [
  { "selector": "img.avatar, video#selfie", "mode": "mosaic", "blocks": 12 },
  { "selector": ".checkout-secret", "mode": "cover", "steps": ["Checkout", "Payment"] },
  { "selector": ".account-name", "mode": "blur", "blur": 16 },
  { "selector": ".private-card", "mode": "cover", "color": "#111111" },
  { "selector": "video#selfie", "mode": "mosaic", "blocks": 14,
    "region": { "x": 0.1, "y": 0.1, "width": 0.4, "height": 0.4, "padding": 0 } }
]
```

Step-scoped mask (only while this step runs and in its step screenshot):

```jsonc
{ "action": "click", "name": "Checkout", "selector": "#pay",
  "redact": [{ "selector": ".card-number", "mode": "mosaic", "blocks": 16 }] }
```

- Global rules are applied at document start via `page.addInitScript` in every frame; step-scoped rules are switched in at step start and restored after the step screenshot across the main page and all same-origin iframes. The active plan is re-applied after navigation of any frame (main or iframe).
- `mosaic` pixelates matching `<img>`/`<video>` with a low-resolution canvas overlay (true pixelation; camera streams supported via rAF); generic elements fall back to CSS blur.
- `blur` / `cover` are CSS filters; cover is a dark blurred privacy fallback that works on any element.
- `region` (optional, 0..1 element-relative) masks only part of the element; `padding` adds pixels.
  A full-element CSS blur covers the first paint, then is cleared when the fixed region mask is ready
  (so outside the region remains visible). Mosaic region canvases crop the source region; blur/cover
  regions use a fixed backdrop overlay.
- Scene rules with `steps` and step-local `redact` avoid over-masking unrelated phases; step screenshots are taken before the plan is restored.
- Selectors run inside the main frame and each same-origin iframe, so a rule can target iframe-only content without an outer selector. Frames that refuse script evaluation (sandboxed or restricted cross-origin) are skipped with one warning; use an outer selector with blur/cover for those.
- This is **not DRM**: page code can still read the DOM. It only masks the rendered recording. Cross-origin iframes, closed shadow DOM, cross-origin canvas/DRM video cannot be pixelated reliably; use an outer selector with blur/cover.
- Static `media` segments (images/videos) are not page DOM and are not masked yet; pre-process those assets if they contain private content.

### Desktop recording covers (`system.redact`)

Selector masks only work inside the recorded page. For **desktop** recordings
(`surface: "desktop"`) declare screen regions instead; each one gets a click-through,
always-on-top cover window *inside the recording* (being captured is how it hides pixels):

```jsonc
"system": {
  "capture": { "region": { "x": 0, "y": 0, "width": 1920, "height": 1080 } },
  "redact": [
    { "region": { "x": 40, "y": 60, "width": 620, "height": 420 }, "color": "#101216", "pattern": "grid" },
    { "region": { "x": 1500, "y": 0, "width": 420, "height": 300 }, "opacity": 0.92 }
  ]
}
```

- `region` is relative to `system.capture.region` (clamped to it); `color` (<=64 chars),
  `opacity` (0..1) and `pattern` (`solid|grid|stripes`) style the cover.
- `mode: "mosaic"` (with optional `blocks`, 4..64 px) skips the window and **pixelates that
  region of the finished video** instead — content stays visible, just blocky (real mosaic,
  no screen-capture permission needed; one extra ffmpeg encode of `raw.mp4`).
- Covers come up before the first recorded frame and close after the recorder stops, so they
  never appear or disappear mid-video. Cover windows do **not** follow a moving capture
  window (`capture.follow`): the runner warns and you should use `mode: "mosaic"` there
  (mosaic regions are relative to the frame, so following works for free). A WebView window needs ~0.5–1 s to paint, so the runner
  waits `AITI_COVER_SETTLE_MS` (default 1200, `0` disables) after opening them.
- Needs `@aiti-ai/widget-interaction` in the shared root and the `aiti-desktop-widget` binary;
  otherwise the run continues uncovered with a warning event.

## UI language

The panel follows the host UI locale (`pi-locale`: `en` or `zh-CN`). Source UI strings remain
Chinese; an English catalog (`client/src/ui-i18n.ts`) is applied centrally before the host renders
JSX text/props. This covers the shell, project sidebar, scene/inspector, export, runs, help,
window confirm/prompt dialogs and the global interaction card. Scene narration, project names
and other user content are intentionally left unchanged. Switch the host language and the panel
re-renders immediately.

## Static media segments (P1a image / P1b audio)

```jsonc
{
  "action": "media",
  "kind": "image",             // image | audio | video
  "src": "assets/intro.png",   // or https://...
  "durationMs": 3000,
  "fit": "contain",            // contain | cover
  "background": "#0b1020",
  "subtitle": { "text": "Pre-recorded commentary" }
}
```

- P1a supports **image**, P1b **audio**, P1c **video**.
- `media kind:audio` + `durationMs` + `audioVolume` in record mode does not enter page capture:
  compose mixes the source audio at the step timeline (original file preserved). `subtitle.text`
  adds a static cue. Live mode plays the audio in the browser overlay.
- `media kind:video` + `durationMs` + `trimStartMs` + `fit` + `audioVolume`: a `program.mp4` prepass
  replaces that timeline span with the video segment (freeze last frame if shorter); source audio is
  extracted and mixed at compose. Original source files are preserved.
- Local images must live under `<project>/assets/`; remote images are downloaded once into
  `assets/media/remote/<hash>.<ext>` so the original is preserved.
- The original image is never modified; a `program.mp4` prepass inserts an image segment at
  the recorded timeline position (same duration, no time drift), and compose re-encodes the
  final output.
- `durationMs` is explicit; image holds through the step (freeze semantics); narration and
  pacing can extend the step.
- `subtitle.text` adds one static cue; `subtitle.src` (`assets/*.srt|vtt`) + `offsetMs` adds parsed cues
  relative to the step.
- Video media `loop:true` loops short sources instead of freezing the last frame; audio media accepts `poster` (still image segment).
- `output.transition` treats media segment start/end points as transition boundaries.
- Text overlays (`lower-third`, `callout`, `headline-card`, `badge`) use drawtext and local `image-card` overlays use ffmpeg overlay; arrow uses a glyph+label drawtext; block/custom/remote overlays are rasterized to transparent PNG and composited; only `capture:true` records the whole browser media view (`mediaCaptured`).
- The step inspector uploads media into `assets/` and previews images/audio/video through `/projects/asset`.
- Record mode uses the segment prepass; **live mode (including archive)** shows image/video/audio in a fullscreen browser overlay served from a loopback asset URL, and clears it after the step. A live-archive timeline sets `mediaRendered`, so compose skips the segment prepass and does not play the media twice.
- Remote URLs are cached/hash-pinned; private/localhost targets are blocked by default
  (`AITI_MEDIA_ALLOW_LOCAL=1` for trusted local testing).

## Scene includes (sub-scenes)

A master scene can reference other video-studio projects instead of hand-copying their
renders into `assets/`:

```jsonc
{
  "action": "include",
  "project": "s1/e00-intro",   // workspace project id, or project-relative path (e.g. film-src/intro)
  "run": "latest",            // or a run id (default latest)
  "record": true,             // record the sub-scene first (ignored in check mode)
  "subtitles": "auto",        // auto|always|none: carry child SRT only when child did not burn captions
  "audioVolume": 1,           // source audio mix gain (default 1)
  "id": "seg-intro"
}
```

- `project` may be a workspace project id (`<workspace-id>/<dir>`), a managed project id, or a project-relative directory below the master project that carries its own `scene.json` (e.g. `film-src/intro`), so source archives stay portable.
- At plan time the step becomes a normal `media kind:"video"` step: the sub-scene's
  `final.mp4` is copied to `<master>/assets/includes/<project>-<runId>.mp4`, and its
  duration is read with ffprobe instead of typed by hand.
- `subtitles` (default `"auto"`): the sub-scene's `final.srt` is copied next to the
  video and re-attached as static subtitles only when the child did not burn
  captions into its frames (or when `"always"`); `"none"` drops it, avoiding
  duplicate captions for burned children such as `surface: "film"` intros.
- `record: true` records the sub-scene first with the same CLI in a child process
  (no polling); nesting is capped at 3 levels and cycles are rejected
  (`AITI_VS_INCLUDE_DEPTH` / `AITI_VS_INCLUDE_STACK` carry the guard).
- Browser surface only (includes expand to media segments). The expanded scene is
  snapshotted as `scene-expanded.json`, so `compose` reuses it and never re-records;
  `expanded-includes.json` keeps the project/run provenance of every segment.
- `check` (dry run) reuses an existing sub-scene run by default; pass `--record-includes` to record `record: true` sub-scenes first (useful on a fresh source archive).

## Script editor (P1)

The step inspector's script/dynamic section embeds a **CodeMirror 6 JavaScript editor** for the selected
`scripts/*.mjs` (`/projects/script` GET/PUT). Saving writes the file and deliberately invalidates the
project's script-trust hash; re-approve scripts before running. The editor supports syntax highlighting,
line numbers, search and `Mod-S` save. Saving is file-level; project **zip bundles** export/import scene + scripts + assets + blocks
(via `/projects/bundle` / `/projects/bundle-import`) with runs/auth excluded. AI unified diffs can be generated in the editor (preview + explicit apply) or via `video_script_patch`; applying invalidates trust.

## Dynamic steps (P1a)

At runtime a trusted resolver can return additional steps:

```jsonc
{ "action": "dynamic", "module": "scripts/gen.mjs", "entry": "run", "maxSteps": 20 }
```

```js
export async function run(ctx) {
  return { steps: [
    { action: "goto", url: "{{target.url}}" },
    { action: "wait", ms: 250 },
    { action: "screenshot", name: "generated" }
  ] };
}
```

- Returned steps are inserted after the resolver and marked `origin:"dynamic"`;
  original later steps keep their `sourceIndex` (narration/TTS/media stay aligned).
- `maxSteps` 1..50; nested dynamic actions are pending; `ctx.step` / `ctx.steps` execute immediately and return `StepResult`.
- Returned-step **narration is synthesized at runtime** (`tts-request` → `narration-dyn-*.mp3`), included in
  timeline/SRT/compose. Eager `ctx.step` results execute immediately and are marked `replay:"skip"`; eager narration is TTS-synthesized too.
- `scene.surface:"desktop"` records the X11/VNC display with `ffmpeg x11grab` and drives `os-*` actions via `xdotool`/`wmctrl` (Linux P1; app whitelist `AITI_OS_APPS`; window-relative clicks, window-locked capture region, clipboard IME, optional PulseAudio system audio via parec/ffmpeg; `subtitle.mode:"overlay"` uses the `aiti-desktop-widget` URL shell, falling back to GTK/Chrome; set `system.caption.desktopWidgetBin`/`AITI_DESKTOP_WIDGET_BIN` to point at the command). `scene.setup` works here too: services start before capture (and before `capture.window` waits), pre-flight verify runs in a headless browser (`status`-only entries need none), `verify` steps assert the hybrid browser window, and the cleanup phase runs on every exit path.
- **Cross-platform desktop capture**: Windows uses `gdigrab` with native PowerShell user32/SendKeys actions. macOS prefers the AVFoundation screen device (`ffmpeg -f avfoundation -pixel_format nv12`, real-time CFR) and falls back to a `screencapture` frame loop (full-screen PNGs + ffmpeg crop) when the device is unavailable; `AITI_MAC_CAPTURE=screencapture` forces the fallback. macOS needs Screen Recording permission (granted on the test Mac; raw SSH works), Windows capture needs an interactive logged-in session. System loopback audio on macOS still needs BlackHole; the built-in microphone works from an Aqua session.
- **Interactive desktop overlay**: `system.overlayWindow` opens a real project-local HTML page in `aiti-desktop-widget`; the window is captured by the desktop recorder and accepts clicks/keys. Control it mid-recording with `os-overlay` (`move`, `resize`, `navigate`, `set`, `hide`, `show`, `close`). See `skills/video-authoring/references/desktop.md`; sample: `desktop-overlays/overlay-enter/`.
- **System audio device**: `system.audio.device` selects a Windows DirectShow device or macOS AVFoundation index; `auto` picks a Pulse monitor / Stereo Mix / VoiceMeeter Out / BlackHole-style loopback when present. On Windows, VoiceMeeter (installed as administrator, then reboot) exposes `Voicemeeter Out 1..8`; set the default output to `VoiceMeeter Input` and enable B1. Installation was verified on Windows 11 26200 x64: driver `VB-Audio Voicemeeter VAIO`, dshow capture of a 44.1kHz stereo WAV works; default/B1 routing still needs a reboot and manual configuration. See the `aiti-docs` extension page for the full routing checklist. Linux keeps Pulse/PipeWire monitor discovery. Use `audio-devices` to inspect candidates.
- Live desktop captions run the native **`aiti-desktop-widget`** command from [`@aiti-ai/aiti-desktop-widget`](https://www.npmjs.com/package/@aiti-ai/aiti-desktop-widget) (`npm i -g @aiti-ai/aiti-desktop-widget`; first run downloads the six-platform binary with justget racing, or set `system.caption.desktopWidgetBin` / `AITI_DESKTOP_WIDGET_BIN`). Fallbacks: GTK, then Chromium `--app` The shell owns the frameless/transparent/always-on-top window; Video Studio owns the caption page and SSE/audio sync.
- `system.caption.style` tunes the widget/shared caption bubble: `fontSize`, `fontWeight`, `color`, `background` (`"transparent"` = text-only, no box), `radius`. The Export panel exposes font size / text color / background / radius; Chrome and GTK fallbacks keep an opaque bar for readability.
- `scene.dynamic.resolveAt:"plan"` runs a dry-run planner pass before media/TTS; the record then uses `planned-scene.json` (eager `ctx.step` results are frozen before generated steps).
- The dynamic inspector previews the latest `resolved-steps.json` via `/projects/resolved` and can apply resolver steps back to `scene.json` via `/projects/resolved/apply`.
- `scene.dynamic.narrationPolicy` is `preempt` (default) or `continue`; preempt stops the current caption audio when a resolver returns narrated steps in live mode.
- Dynamic `media` steps are prefetched in **live** mode (`media-request` → high-index manifest asset) and rendered by the live overlay; record mode first renders the same page overlay as a placeholder, then `buildMediaProgram` splices the prepared image/video segment by high index; dynamic audio/video source audio is mixed at compose time.
- Run outputs `resolved-steps.json`; source scripts use the same project trust gate.
- Sample: `~/workspace/video-studio-samples/dynamic-p1a/`.

## External Playwright scripts (P0)

Complex flows can live in project-local modules instead of thousands of JSON steps:

```jsonc
{
  "action": "script",
  "module": "scripts/flow.mjs",
  "entry": "login",              // exported function name; omit for default
  "args": { "email": "{{vars.email}}" },
  "timeoutMs": 120000,
  "check": "run"                 // dryrun: run | skip
}
```

`scripts/flow.mjs` may export multiple functions; each step calls one:

```js
export async function login(ctx) {
  const { page, args, setVar, log, sleep } = ctx;
  await page.goto(args.url);
  await page.getByLabel("Email").fill(args.email);
  await page.getByRole("button", { name: "Sign in" }).click();
  setVar("signedIn", true);
  await sleep(300);
  log("signed in");
  return { vars: { ok: true }, screenshot: "after-login" };
}
```

- Only files under `<project>/scripts/`; `.mjs`/`.js`, ≤1MB, realpath-contained.
- **Project-level trust** (`project.json`) is bound to the scripts tree hash. Editing/adding/removing a script invalidates trust; re-approve in the Script step inspector. Imported/duplicated projects start untrusted.
- The extension is **not a sandbox**: trusted scripts run with the extension's Node/user privileges. Review code before enabling.
- `script` steps keep narration/pacing/overlays; `check:"skip"` skips them in dryrun; `onError:"ai-fix"` does not auto-patch script code.
- P0 has module selection + external editing (copy the scripts directory from the inspector); P1 adds the CodeMirror scripts editor and zip project bundles (export/import scene/scripts/assets/blocks; runs/auth excluded).
- API: `GET /projects/scripts?project=`, `POST /projects/trust {project,trusted}`.

## Environment setup & Playwright verification

**Docker services** accept structured `volumes` (strings or `{host,container,readOnly}`), `network`, `labels`, `pull` (`missing|always|never`), `init`, and `ports` with optional loopback/bind prefix and protocol (`[bind:]host:container[/tcp|udp]`). The runner labels containers with `aiti-video-studio.project/service/run`, removes stale same-project containers before launch, and fails fast with a clear message if a mapped host port is already occupied. **One-shot prepare steps**: `setup.launch` entries of type `node`/`command`/`npx` may set `"wait": true` (no `ready`) to run to completion before later services start; non-zero exit or `timeoutMs` aborts the run with the step log. This covers environment preparation (reset cache, copy model config, install deps) without a long-lived wrapper service.

Demos often target a **local app that is not running yet** (start it with `npx`, docker, node…),
and a recording that starts before the service is ready fails its first steps. `scene.setup`
brings the VS Code `launch.json` workflow into the scene: pre-launch services → readiness wait →
pre-flight Playwright verification → record → **cleanup phase**.

```jsonc
{
  "setup": {
    "cleanup": "default",                    // default | always | never (see cleanup policy below)
    "launch": [
      { "name": "demo-app", "type": "npx", "request": "launch",
        "package": "serve", "args": ["-l", "3000", "site/"],
        "cwd": "${projectDir}",
        "ready": { "url": "http://127.0.0.1:3000/", "status": 200 } },
      { "name": "demo-db", "type": "docker",
        "image": "postgres:16-alpine", "ports": ["55432:5432"],
        "env": { "POSTGRES_PASSWORD": "demo" },
        "ready": { "port": 55432 },
        "cleanPaths": ["${projectDir}/.pgdata"] }
    ],
    "clean": ["${projectDir}/.demo-tmp"],     // run-level junk (app uploads/exports/temp dbs)
    "postComplete": { "module": "scripts/cleanup.mjs", "entry": "cleanup" },
    "verify": [
      { "name": "home", "url": "http://127.0.0.1:3000/",
        "asserts": [ { "kind": "title", "value": "Demo App" },
                     { "kind": "visible", "selector": "#app" } ] }
    ]
  }
}
```

Launchers: `npx` (`package`+`args` → `npx --yes …`), `docker` (`image`, `ports` host:container,
`env`, extra `args` are docker flags, `imageArgs` go after the image), `node` (`program`),
`command` (any executable). Common fields: `cwd` / `env` / `envFile` (dotenv-style KEY=VALUE
file relative to the project dir, `#` comments, `${env:…}` refs in values; explicit `env` wins) /
`cleanPaths` / `timeoutMs` (default 30 s, max 120 s) / `stop: auto|keep`. No shell is involved
(execFile-style argv); Windows `npx.cmd` shims are handled. Readiness: `{port}` TCP,
`{url, status?}` HTTP, or `{pattern, stream?}` stdout/stderr regex (serverReadyAction analog;
the pattern can be scoped to one stream; not available for detached docker). Values interpolate
`${projectDir}` / `${workspaceFolder}` (alias) / `${runDir}` / `${env:NAME}`.

- **Reuse**: if the readiness probe already passes before spawn (service from a previous
  `cleanup: never` run or started by hand), the runner reuses it (`reused: true`) instead of
  failing on the occupied port — and reused services are never stopped.
- **`setup.verify[]`** runs in a throwaway browser context after services are ready and before
  the recording starts — it never appears in the video. Failures abort the run and list **all**
  failed assertions (kind, selector, actual value), so ai-fix/you see everything at once.
- **`verify` step action**: the same assertion engine inside `steps` (assert entries may also be native CheckItems: set `native: true`, or use a kind that verify does not have, e.g. `idle`/`fn`/`script`) — a real step with
  narration/overlays/pacing that goes into the timeline and the video. Assertion kinds:
  `title`, `url`, `visible`, `hidden`, `text` (+`contains`), `count` (+`op`), `attribute`, `status`
  (node-side fetch; relative URLs resolve against the entry url); `regex: true` treats
  `value`/`pattern` as a RegExp. Step `url` supports the standard `{{target.url}}` templates.
- **Trust**: `setup.launch` / `setup.postComplete` require the same project script trust as
  `script` steps (scene JSON can start processes; review before enabling).
- Runs write `<runDir>/setup/<name>.log` (per service) + `setup-log.json` (summary); events
  `setup-start/ready/error/stop/kept/clean` are emitted for the panel; `report.md` gains an
  Environment section.

### Recording check gates (`guard` / `expect` / `checks`)

Every step can carry two gates, sharing one assertion engine (`runner/checks.mjs`):

- **`guard`** runs **before** the action. Not ready → the action does not run.
- **`expect`** runs **right after** the action. Effect not reached → the step does not finish. The post gate runs before the pacing hold; a logical (non-pausable) pause does not consume the pacing budget and is cut at compose time.

```jsonc
{ "action": "click", "selector": "#save",
  "guard":  [ { "kind": "idle", "quietMs": 300 },
              { "kind": "selector", "selector": "#save", "state": "enabled" } ],
  "expect": [ { "kind": "text", "any": ["Saved", "Enregistré"], "timeoutMs": 8000 },
              { "kind": "idle", "onFail": "mark" } ] }
```

Items: `kind`, `timeoutMs` (default 10 s, max 120 s), `intervalMs`, `onFail`, `retry: {attempts, backoffMs}`, `vars`.

| kind | surface | notes |
|---|---|---|
| `text` | browser | `text` or `any[]` (bilingual), `regex` |
| `selector` / `gone` | browser | state `visible/attached/hidden/detached/enabled/disabled/stable` |
| `count` / `attribute` | browser | `op` + `n`; attribute `name`/`value` (+`regex`) |
| `title` / `url` | browser | exact or `regex` (url matches a substring) |
| `fn` | browser | page expression, truthy passes |
| `idle` | browser | busy selectors (`[aria-busy=true]` …) + DOM quiet window + finite animations + `readyState` + optional `networkidle` |
| `window` | desktop | `title` and/or `class` (WM_CLASS) + state `exists/absent/focused/title/geometry` |
| `status` | both | HTTP status of a URL (absolute, or relative to the current page) |
| `script` | both | project `scripts/*.mjs` (same trust gate); returns `true` or `{ok, reason, vars}` |

`onFail`: `abort` (default) · `ai-fix` · `skip-step` · `skip-segment` (writes `vars.expectFailed.<segment>`) · `mark` · `retry`.

**Global enforcement.** `scene.checks` tunes the policy, and the defaults apply even without the block:

```jsonc
"checks": { "defaults": true, "require": "error", "aiFix": true,
            "pauseCapture": "auto", "maxWaitMs": 30000, "onFail": "abort",
            "idle": { "quietMs": 400, "busySelectors": ["[aria-busy=true]"], "network": false } }
```

- **Implicit gates** (`defaults: true`): browser mutating steps get `idle` before and after (enable `idle.network` to require network idle); desktop input steps with a `window` title get focused-window gates; `os-launch`/`os-focus`/`os-window` must reach their window state.
- **`require: "error"`** (default): a step that is neither exempt nor covered by an explicit/implicit gate fails scene validation. Exempt: media/include/wait/waitFor/screenshot/user-confirm/ai-decide/dynamic/evaluate/verify/highlight/inspect and desktop wait/screenshot/overlay actions.
- **Manual exceptions**: step `"checks": "off"` (explicit `guard`/`expect` still run), scene `"checks": { "defaults": false }` or `{ "require": "off" }`, and the runtime override `POST /record` `checks: "off"` / CLI `--no-checks` / panel **Skip checks** (skips **all** gates for the run, explicit included; `AITI_VS_CHECKS=off` is the env fallback).

**Panel.** The step inspector has a structured guard/expect editor (all kinds, per-item fields, `checks:"off"` exception) and the scene tab has a structured `checks` policy editor (defaults/require/aiFix/pauseCapture/maxWaitMs/onFail/idle).

**AI repair.** Gate failures can enter the existing ai-fix tool loop (`onFail: "ai-fix"` or `checks.aiFix` + `onError: "ai-fix"`). The AI sees the failed item, expected vs actual, screenshot and DOM; it may drive the page/desktop, and it may edit `guard`/`expect` entries (audited in `fix-applied`). The gate always re-runs after a fix; a post-gate fix never repeats the action.

**Capture.** Pausable capture (jpeg-stitch) is physically paused while gates/fixes wait, so the wait never reaches the video. Non-pausable capture (Playwright video, desktop x11grab) keeps recording: those windows are logical pauses written to `<runDir>/capture-gaps.json` (and `timeline.json` `captureGaps`). At compose time they are cut out of the recording and every timeline-derived time is shifted with them; system audio is cut with the same segments (skipped with a warning when `lead != 0`). `report.md` lists the removed windows.

### Cleanup phase (postComplete script → stop processes → delete files)

The run end (success, failure, abort) always enters the cleanup phase, in a fixed order:

1. **`postComplete` script** (the launch.json `postDebugTask` analog) — runs while services are
   still up, so it can call a graceful `/shutdown` API, flush data or clean remote resources.
   Same trusted `scripts/*.mjs` channel as `script` steps; ctx: `services`
   (`name/type/reused/stopped/pid/container/logFile/port/url`), `policy`, `projectDir`,
   `runDir`, `args`, `log(msg)`, `cleanPath(path)` (safe delete with the same containment
   guards). Timeout 30 s (max 120 s); errors only warn, the run verdict is unchanged.
2. **Stop processes** per the cleanup policy (POSIX process-group TERM→KILL, Windows
   `taskkill /T /F`, docker `rm -f`). Cleanup failures warn but never fail a recorded run.
3. **Delete files**: stopped services' `cleanPaths` + scene-level `setup.clean`
   (`fs.rm` recursive/force). Safety: paths must stay inside `${projectDir}` or `${runDir}`
   (realpath-checked at validation and again at delete time); project-structural names
   (`scene.json`, `scripts/`, `assets/`, `blocks/`, `auth/`, `.git`) and both directory roots
   are rejected.

Cleanup policy (highest priority last):

| Layer | Field | Values |
|---|---|---|
| scene default | `setup.cleanup` | `default` (per-service) / `always` (force all) / `never` (keep all) |
| per service | `stop` | `auto` (default) / `keep` |
| per run override | `POST /record` `setupCleanup` · CLI `--setup-cleanup` | same enum |

| run param \ service `stop` | `auto` | `keep` |
|---|---|---|
| `default` | stop + delete its `cleanPaths` | keep process + files (inspect) |
| `always` | stop + delete | force-stop + delete (CI-clean exit) |
| `never` | keep everything (look around after the recording) | keep everything |

`setup.verify`/`verify` validation lives in `validateScene` and is surface-aware: the whole setup
lifecycle (launch / clean / postComplete / cleanup policy) is shared by both runners
(`runner/env-setup.mjs`), only the verification entry points differ on desktop.

| | browser (`surface` unset) | desktop (`surface: "desktop"`) |
|---|---|---|
| `setup.launch` / `clean` / `postComplete` / `cleanup` | same semantics | same semantics (runs before any window wait, so `os-launch`/`capture.window` can rely on the services) |
| `setup.verify` | throwaway browser context | page-based asserts run in a **throwaway headless browser** (the recorded desktop has no DOM) and therefore need an explicit absolute `url`; `status`-only entries skip the browser entirely (node-side fetch) |
| `verify` step action | asserts the recorded page | asserts the **hybrid visible browser window** — needs `scene.browser` or an absolute `url`, and `{{templates}}` are browser-surface only |

- **Panel**: the scene tab has a collapsible **⚙ Environment setup** section (launch services,
  run-level `clean`, `postComplete`, pre-flight `verify`, cleanup policy) and the step inspector
  has a structured **verify** form (assert repeater: kind/selector/value/op/regex/contains/status);
  both write straight into `scene.json` through the same undo/redo path as the JSON pane.
- **Leftover services**: kept services (`stop:"keep"` or policy `never`) can be stopped later with
  `aiti-video-studio setup-stop <project>` (also `docker rm -f` for containers); the newest run's
  `setup/setup-log.json` is the source of truth and is updated in place.
- **report.md Environment section** lists each service (type, reused, ready ms, probe, command
  line), what was cleaned/kept, and cleanup errors.

## Playback controls

When a run's `final.mp4` (or waveform preview) is open, the runs panel adds a control bar above
the native video controls:

- **Play / pause** — same as the native play button.
- **↺ 3s / ↻ 3s** — skip backward/forward.
- **⏮ / ⏭** — previous/next scene (narration/step boundary).
- **Choose scene…** — jump to any step in `timeline.json`; selecting seeks and plays.
- The current scene is derived from `timeupdate` events (no polling); `leadMs` is applied
  so the seek target matches the composed video. `speedRamp` remaps time in the final file,
  so scene seek targets are approximate for speed-ramped runs.

The scene list is read from the run's `timeline.json`; old runs without a timeline fall back
to native video controls only.

## Small screens

At viewport widths ≤760px (or phone landscape: width ≤900 and height ≤560) the panel switches to a compact layout automatically:

- the workspace/project sidebar becomes a drawer (`☰`; closes after selecting a project);
- the run toolbar keeps the primary action buttons plus a `⚙` settings toggle in one row
  (icon-only labels; titles keep the full text); viewport/display/language live in the
  collapsible two-column settings panel opened by `⚙`;
- the scene editor stacks its step list, inspector and JSON editor in one column;
- runs render as cards instead of a 7-column table;
- export cards and the "video & export" header stack, and multi-column forms collapse to
  one/two columns.

Desktop layout is unchanged.

## Panel

Fullscreen keeps the project sidebar (narrower at 230px) and fills the viewport
(`100vw × 100vh`); normal floating size stays 1240×700. The host float owns maximize/drag,
so the internal button delegates to it.

The title bar **? Help** opens a short glossary: dry run vs record + compose vs live demo,
recompose (reuse an existing recording), regenerate narration, VNC, scene vs run. Most action buttons
also have hover titles.

- **Sidebar**: search/filter projects, status dots, pin, per-project menu (rename/change id,
  duplicate, export scene, copy data path, clean temp, delete → system trash), batch
  dry-run/record (concurrency queue), environment health.
- **Overview**: pipeline phase strip, live step progress, warnings, recent artifacts.
- **Scene**: structured step list + per-action form (all features: narration/pacing/when,
  overlay + block gallery, FX list, camera, playbackSpeed), CodeMirror JSON with
  highlighted selected step, lint, fullscreen; undo/redo; save with server validation.
- **Export**: capture/cursor/overlay/transition/subtitle/speed/audio/frame/sharpen/formats/TTS.
- **Artifacts**: runs table, video/GIF/text preview, waveform click-to-seek, clip extraction,
  run cleanup, temp cleanup, delete to system trash.

## License

MIT. Ported algorithms from Cinetic Studio (MIT) are credited in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
