# video-authoring

Agent skill for **aiti-video-studio** authoring: turn a web flow into a finished demo video
with narration, subtitles and presentation effects — by writing a deterministic `scene.json`.

**Design philosophy**: *the script is the source* (one `scene.json` holds flow, narration,
overlays, annotations, effects, camera, transitions, subtitles and music — reviewable, diffable,
versionable). AI participates at authoring time only, plus two explicit runtime touch points
(`ai-decide`, `ai-fix`); everything else is deterministic Playwright replay with zero AI.
Narration is synthesized first so pacing follows the voice; `guard` / `expect` assertions prove
states really happen; `surface: "film"` scenes render each frame as a pure function of `t`; and
every compose runs export verification + pace review.

**Features covered by the skill**: scene schema and action primitives (browser + desktop +
`film` + `media` + include/script/dynamic), overlays and annotations, effects and camera moves,
transitions, pacing and multilingual narration, TTS engines and polyphone pronunciation,
subtitles and audio ducking, post-export verification, generation providers (`ai-gen-*`),
interop (Argo, zip, Excel/CSV), the `pi-web vs` CLI and troubleshooting.

## Install

```bash
npx skills add aiti-ai/aiti-ai --skill video-authoring -a claude-code
```

## Files

- `SKILL.md` / `SKILL.en.md` — the authoring manual (Chinese body + English body)
- `references/` — 13 per-feature references: `schema`, `actions`, `presentation`, `authoring`,
  `desktop`, `media-and-generation`, `interop`, `export-qa`, `beat-sync`, `motion-graphics`,
  `film-scenes`, `code2video`, `ops`

## Examples and finished videos — every video ships its full source

All 11 videos on [video.aiti.pw](https://video.aiti.pw/) ([English](https://video.aiti.pw/en/)) are
produced with Video Studio; each keeps its complete source (`scene.json`, target page/assets and
`out/final.mp4`) in [aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)
([Gitee](https://gitee.com/aiti-ai/aiti-videos)) under `videos/<slug>/{zh-CN,en-US}/` — clone,
reproduce, or rewrite them. Catalog: <https://video.aiti.pw/videos.json>.

| Video | What to learn |
|---|---|
| [feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/feature-tour-showcase) | The whole pipeline in one `scene.json` |
| [e02-gomoku](https://video.aiti.pw/e02-gomoku/) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/e02-gomoku) | Real-page flow asserted with `verify` / `expect` |
| [code2video-threejs](https://video.aiti.pw/code2video-threejs/) · [source](https://github.com/aiti-ai/aiti-videos/tree/main/videos/code2video-threejs) | `surface: "film"` code-first clip (pure function of `t`) |
| [forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/) · [forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/) | Procedural Three.js film scenes |

Local templates: `demos/threejs-film/` and `demos/annotate-demo/` (shipped with the extension).
Skill collection overview: [`../README.md`](../README.md).

## Docs

- [Extension page](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- [Extension README](../../README.md) · [skills/README.zh-CN.md](../README.zh-CN.md)
