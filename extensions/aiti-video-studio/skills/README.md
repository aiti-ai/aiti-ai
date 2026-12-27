# aiti-video-studio · Video Studio skills

**Video Studio** turns "AI writes a script" into a finished demo video with narration,
subtitles and presentation effects: at authoring time AI writes a deterministic `scene.json`;
at runtime Playwright replays the real page frame by frame, TTS narration is synthesized first
so pacing follows the voice, and ffmpeg mixes and composites everything — **zero AI at
runtime**, so every render is reproducible, iterable and verifiable.

These three agent skills ship with the `aiti-video-studio` extension and are published to the
[skills.sh](https://skills.sh) ecosystem (`npx skills add aiti-ai/aiti-ai` installs all five
skills published from this repository; the three below are listed through `skills.sh.json`
`paths`).

## Design philosophy

- **The script is the source**: one video = one `scene.json` (+ target page and assets). Flow,
  narration, overlays, annotations, effects, camera moves, transitions, subtitles and music all
  live in the scene — reviewable, diffable, versionable; change one field and re-render.
- **AI at authoring time, zero AI at runtime**: AI participates when writing the script, plus
  exactly two explicit touch points — `ai-decide` (pick a value from the live page) and
  `onError: "ai-fix"` (a failed step gets a JSON patch written back to the script, with a
  fix-count circuit breaker). No hidden model calls; results are reproducible.
- **Voice first**: narration is synthesized first (content-hash cached, durations known), then
  the recording holds frames for the speech duration; subtitles, chapters and pacing all derive
  from the same timeline. Multilingual narration is another language track of the same script.
- **The real page is the single source of truth**: no trimmed screen captures, no staged shots —
  `guard` / `expect` page assertions prove states really happen, and a decode-level check runs
  after export.
- **Deterministic code animation (film)**: no web page needed — a `surface: "film"` scene renders
  every frame as a pure function of `t` (`window.__seek(t, frame)`) in headless Chromium, then
  flows through the same TTS / subtitles / music / verification pipeline.
- **Verifiable deliverables**: every compose runs export verification (frame count / fps /
  flashes / loudness / A-V offset) and pace review (low-activity windows / caption speed), with
  issues written to `report.md` warnings.

## Features

| Area | Capability |
|---|---|
| Capture | `jpeg-stitch` (CDP paint-time frames + concat: no white lead-in, crisp text) or `video` fallback; `fps` / `quality` / supersampling; popup following; near-black navigation frames dropped |
| Surfaces | Real web pages; `surface: "film"` code animation; `surface: "widget"` desktop overlay |
| Recording checks | Two gates around every step: `guard` (do not run until ready) → action → `expect` (do not finish until the effect is met); text/selector/gone/count/attribute/title/url/fn/idle/window/script/status; pauses stop capture and become trimmable `capture-gaps.json` |
| Overlays & annotations | `lower-third` / `headline-card` / `callout` / `badge` / `arrow` / `image-card` + 13 built-in blocks (`x-post`, `macos-notification`, `data-chart`, `logo-outro`, `app-showcase`, `custom` local HTML, …), 6 placements, 3 motions, auto light/dark theme; step annotations with up to 12 numbered marks, four severity colors, legend + summary card |
| Effects & camera | `spotlight` / `focus-ring` / `dim-around` / `confetti` (auto-timed to narration); frame-exact `zoompan` camera moves with motion blur; `fade` / `dissolve` / `wipe` + `flash-white` / `chromatic` / `glitch` transitions |
| Pacing & languages | Scene-level `pacing` presets (natural/relaxed/compact) + per-step tuning + gap compression + slow-mo / fast-forward; `baseLanguage` + `narrationI18n` for one script, many languages, each with its own voice map and subtitles |
| Narration & pronunciation | edge-tts / OpenAI-compatible / ElevenLabs / Gemini / Sarvam / Kokoro engines; `pronounce` polyphone disambiguation (`一行代码` read háng, subtitles keep the original) |
| Audio & subtitles | Narration mix + ducked background music (EBU R128 loudness); burned subtitles / desktop caption window / `mov_text` soft track + always-on SRT/VTT sidecars; beat detection (`pi-web vs beat`) |
| Export & deliverables | `final.mp4` + SRT/VTT + chapters + `report.md` / `verify.json` / `pace.json` / `timeline.json` + `waveform.png` + 9:16 / 1:1 / GIF; framed rounded-corner canvas, sharpening, BT.709, hardware encoder probing; clip extraction |
| Post-export verification | Decode-level export verification (frame count/fps, duplicate/flash/skipped frames, loudness, A-V offset) + pace review (low-activity windows, overlapping narration, caption speed); `pi-web vs verify|pace` works on any mp4 |
| Collaboration & privacy | `user-confirm` cards (confirm/choose/input); scene-level `redact` (mosaic/blur/cover); live controls (pause/skip/jump); three `@ AI` reference entry points + `scene.json` watch; project sidebar, templates, import/export, trash, concurrent queue |
| Generation & interop | `ai-gen-*` asset generation (candidate pool / contact sheet / preflight; credentials as vault aliases or env names); Argo `scenes.json` / project zip / Excel-CSV step sheets; the `pi-web vs` CLI runs the whole pipeline without the panel |

Full feature map: the extension README and `video-authoring/references/`.

## Agent skills

| Skill | What it does | Files |
|---|---|---|
| [`video-authoring`](./video-authoring/SKILL.md) | Authoring entry point: write a deterministic `scene.json` → dryrun → record → verify artifacts → iterate; 13 per-feature references | `SKILL.md` · `SKILL.en.md` · `references/` (schema, actions, presentation, authoring, desktop, media/generation, interop, export-qa, beat-sync, motion-graphics, film-scenes, code2video, ops) |
| [`extension-ui`](./extension-ui/SKILL.md) | Operate the Video Studio panel in pi-web: projects/workspaces, scene steps, assets, export settings, artifacts, live controls — stable selectors, waits, destructive-action guards | `SKILL.md` · `SKILL.en.md` |
| [`media-transcribe`](./media-transcribe/SKILL.md) | Transcribe audio/video into timestamped text + `srt` / `vtt` / `segments.json` sidecars via `video_transcribe` | `SKILL.md` · `SKILL.en.md` |

```bash
# install one of them
npx skills add aiti-ai/aiti-ai --skill video-authoring -a claude-code

# or install the whole set published from this repo
npx skills add aiti-ai/aiti-ai
```

Related skills: [`ppt-deck`](../../../skills/ppt-deck/SKILL.md) (HTML deck → PPTX) and
[`chinese-tts-spoken-text`](../../../skills/chinese-tts-spoken-text/SKILL.md) (TTS spoken copy).

## Examples and finished videos — every video ships its full source

All 11 finished videos on the gallery are produced with Video Studio, and **every video keeps
its full source code**: `scene.json`, the target page/assets and `out/final.mp4` live in the
public source repository — clone, reproduce, or rewrite them for your own video.

- Gallery: <https://video.aiti.pw/> · English: <https://video.aiti.pw/en/> (bilingual)
- Machine-readable catalog: <https://video.aiti.pw/videos.json> · <https://video.aiti.pw/llms.txt>
- Sources: [aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos) ·
  [Gitee mirror](https://gitee.com/aiti-ai/aiti-videos) — each video lives in
  `videos/<slug>/{zh-CN,en-US}/`

| Video | What to see |
|---|---|
| [feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/) ([EN](https://video.aiti.pw/en/feature-tour-showcase/)) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/feature-tour-showcase) | The whole pipeline in one `scene.json`: real browser replay, annotations and overlays, film code animation, TTS narration with subtitles, ducked music, beat analysis and post-export verification (66.4s) |
| [e02-gomoku](https://video.aiti.pw/e02-gomoku/) ([EN](https://video.aiti.pw/en/e02-gomoku/)) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/e02-gomoku) | Full real-page flow: key page states and the final win/lose/draw result asserted with `verify` / `expect` |
| [code2video-threejs](https://video.aiti.pw/code2video-threejs/) ([EN](https://video.aiti.pw/en/code2video-threejs/)) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/code2video-threejs) | Code2Video: `surface: "film"` pure-code clip — every frame a pure function of `t`, rendered frame by frame in headless Chromium (12s, Chinese + English) |
| [forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/) · [forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/forbidden-city-3d) | Procedural Three.js 3D tours of the Forbidden City (dusk and snow): code-only geometry and procedural textures |
| [tts-polyphone-demo](https://video.aiti.pw/tts-polyphone-demo/) ([EN](https://video.aiti.pw/en/tts-polyphone-demo/)) | Narration rewritten with `chinese-tts-spoken-text` for correct polyphone readings; subtitles keep the original wording |

Local templates also ship with the extension: `../demos/threejs-film/` (code-first film scene
with `scene.json`, `SPEC.md`, `VERIFY.md`) and `../demos/annotate-demo/`.

## Docs

- Extension page: [中文](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- Extension README: [`../README.md`](../README.md) · [`../README.zh-CN.md`](../README.zh-CN.md)
- Skill catalog: [`skills/README.md`](../../../skills/README.md) ·
  [中文](../../../skills/README.zh-CN.md)
