# Video Studio agent skills

Agent skills shipped with the **aiti-video-studio** extension and published to the
[skills.sh](https://skills.sh) ecosystem (`npx skills add aiti-ai/aiti-ai` — all five skills
published from this repo; the three below are listed through `skills.sh.json` `paths`).

| Skill | What it does | Files |
|---|---|---|
| [`video-authoring`](./video-authoring/SKILL.md) | Entry point for authoring: write a deterministic `scene.json` (target, actions, narration, overlays, effects), dryrun, record, verify artifacts, iterate | `SKILL.md` · `SKILL.en.md` · `references/` (schema, actions, presentation, authoring, desktop, media/generation, interop, export-qa, beat-sync, motion-graphics, film-scenes, code2video, ops) |
| [`extension-ui`](./extension-ui/SKILL.md) | Operate the Video Studio panel in pi-web: projects/workspaces, scene steps, assets, export settings, artifacts, live controls — selectors, waits, destructive-action guards | `SKILL.md` · `SKILL.en.md` |
| [`media-transcribe`](./media-transcribe/SKILL.md) | Transcribe audio/video files into timestamped text + `srt` / `vtt` / `segments.json` sidecars via `video_transcribe` | `SKILL.md` · `SKILL.en.md` |

```bash
# install one of them
npx skills add aiti-ai/aiti-ai --skill video-authoring -a claude-code

# or install the whole set published from this repo
npx skills add aiti-ai/aiti-ai
```

Related skills: [`ppt-deck`](../../../skills/ppt-deck/SKILL.md) and
[`chinese-tts-spoken-text`](../../../skills/chinese-tts-spoken-text/SKILL.md) live in the
repository's `skills/` directory.

## Examples and finished videos

Every video on the gallery is produced with Video Studio and keeps its full `scene.json`
and source assets:

- Gallery: <https://video.aiti.pw/> · English: <https://video.aiti.pw/en/> (11 demos, bilingual)
- Machine-readable catalog: <https://video.aiti.pw/videos.json> · <https://video.aiti.pw/llms.txt>
- Sources: [aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos) ·
  [Gitee mirror](https://gitee.com/aiti-ai/aiti-videos) — each video lives in
  `videos/<slug>/{zh-CN,en-US}/` with `scene.json`, the target page/assets and
  `out/final.mp4`

Good places to start:

| Video | What to learn from it |
|---|---|
| [feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/) ([EN](https://video.aiti.pw/en/feature-tour-showcase/)) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/feature-tour-showcase) | The whole pipeline in one `scene.json`: real browser replay, annotations and overlays, film code animation, TTS narration with subtitles, ducked music, beat analysis and post-export verification (66.4s) |
| [e02-gomoku](https://video.aiti.pw/e02-gomoku/) ([EN](https://video.aiti.pw/en/e02-gomoku/)) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/e02-gomoku) | Real-page scenario driven by assertions: key page states and the final result checked with `verify` / `expect` |
| [code2video-threejs](https://video.aiti.pw/code2video-threejs/) ([EN](https://video.aiti.pw/en/code2video-threejs/)) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/code2video-threejs) | Code-first `surface: "film"` clip: every frame is a pure function of `t`, rendered frame by frame in headless Chromium (12s, Chinese + English) |
| [forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/) · [forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/forbidden-city-3d) | Procedural Three.js film scenes — code-only geometry and textures |
| [tts-polyphone-demo](https://video.aiti.pw/tts-polyphone-demo/) ([EN](https://video.aiti.pw/en/tts-polyphone-demo/)) | Narration made TTS-friendly with `chinese-tts-spoken-text`, subtitles keep the original wording |

Local templates also ship with the extension: `../demos/threejs-film/` (code-first film scene
with `scene.json`, `SPEC.md`, `VERIFY.md`) and `../demos/annotate-demo/`.

## Docs

- Extension page: [中文](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- Extension README: [`../README.md`](../README.md) · [`../README.zh-CN.md`](../README.zh-CN.md)
- Skill catalog: [`skills/README.md`](../../../skills/README.md) ·
  [中文](../../../skills/README.zh-CN.md)
