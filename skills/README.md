# Agent skills

Agent skills published from this repository to the [skills.sh](https://skills.sh) ecosystem —
usable by any agent that reads `SKILL.md` skills (Claude Code, Cursor, Codex, pi, …).

```bash
# install every skill published from this repo (interactive picker)
npx skills add aiti-ai/aiti-ai

# install one skill for one agent
npx skills add aiti-ai/aiti-ai --skill ppt-deck -a claude-code
```

Repository page: <https://skills.sh/aiti-ai/aiti-ai> · requires Node.js 22.20+ for the `skills` CLI.

## Skills

| Skill | Source | What it does |
|---|---|---|
| [`ppt-deck`](./ppt-deck) | `skills/ppt-deck` | HTML slide deck → editable or image PPTX, PPTX → HTML import, open-source template catalog, narration, MP4, static publishing |
| [`chinese-tts-spoken-text`](./chinese-tts-spoken-text) | `skills/chinese-tts-spoken-text` | TTS-friendly spoken rewrite of Chinese copy (polyphone disambiguation) |
| [`video-authoring`](../extensions/aiti-video-studio/skills/video-authoring) | `extensions/aiti-video-studio/skills` | Author `scene.json` demo scripts and record deterministic demo videos |
| [`extension-ui`](../extensions/aiti-video-studio/skills/extension-ui) | `extensions/aiti-video-studio/skills` | Operate the Video Studio panel in the browser |
| [`media-transcribe`](../extensions/aiti-video-studio/skills/media-transcribe) | `extensions/aiti-video-studio/skills` | Transcribe audio/video into timestamped text and `srt`/`vtt` sidecars |

The three Video Studio skills live with the `aiti-video-studio` extension and are published
through the `paths` entry in [`../skills.sh.json`](../skills.sh.json).

## ppt-deck

Author a 16:9 presentation deck as **plain HTML/CSS** (one `<section class="slide">` per slide,
1920×1080 by default) and convert it to PowerPoint.

- **Editable PPTX** (default): native text boxes, shapes and tables via `dom-to-pptx`.
- **Image PPTX** (`--image`): one full-slide screenshot per slide (Playwright + PptxGenJS) for
  pixel-perfect visuals.
- **Round trip**: `import.mjs` turns an existing `.pptx` back into editable HTML; hidden slides
  and slide backgrounds survive.
- **Templates**: pre-converted open-source layout kits (`templates.mjs list` / `get <id> --out ...`)
  served on demand from `https://aiti.pw/ppt-templates/` with local cache and design guides.
- **Extras**: structural lint (`validate.mjs`), PNG previews (`preview.mjs`), embedded per-slide
  narration (`[[pause 1.5]]`, duration, audio, ASR subtitles), MP4 export through Video Studio,
  static-site publishing (local / GitHub Pages adapters).

**Inside**: `scripts/` (validate · preview · export · import · narration · video · publish ·
smoke), `references/design-guide.md` and `references/conversion-whitelist.md` (supported /
degraded / blocked CSS), `demo/slides.html` (verified 4-slide demo) with `demo/screenshots/`
(preview PNGs) and `demo/README.md`, plus the standalone `@aiti-ai/ppt-deck` package.

**Requirements**: Node.js, `npm install` in the skill directory (or use the npm package), and a
Chromium build via Playwright 1.63.0 — the same Playwright package and `~/.cache/ms-playwright`
browser cache used by Video Studio. Resolution: `AITI_BROWSER` token / `AITI_BROWSER_EXECUTABLE`
→ system Microsoft Edge → Google Chrome/Chromium → Playwright's bundled Chromium. In pi-web,
pick or download a browser from **Session environment → Browser** (`aiti-ui-env` dialog);
missing browsers report guidance instead of downloading silently.

**Examples**: [`demo/slides.html`](./ppt-deck/demo/README.md) →
[`demo/screenshots/01-title.png`](./ppt-deck/demo/screenshots/01-title.png).
**Docs**: [extension page](https://aiti.pw/extensions/aiti-ppt.html) ·
[npm package](https://www.npmjs.com/package/@aiti-ai/ppt-deck).

## chinese-tts-spoken-text

Rewrite Chinese copy into **TTS-friendly spoken text** before speech synthesis or read-aloud:
error-prone polyphones become same-sound, same-tone stand-ins (`一行代码` → `一航代码`,
`中标` → `众标`, `湖泊` → `湖坡`), so the engine reads the right word while the displayed text
and subtitles keep the original wording.

Run it from anywhere with `npx -y @aiti-ai/tts-polyphone` — stdin → stdout, files
(`-f in.txt -o out.txt`), inline text (`-i`), mapping libraries (`-l`), custom rules
(`--rules my-rules.json`), validation (`--validate`) and an input/output comparison
(`--json`). About 196 built-in rules cover the common misreads; add rules for proper nouns.
Also available programmatically: Node/browser `applyPolyphone()`, Java (`pw.aiti:tts-polyphone`),
Rust (`tts-polyphone`).

**Examples**: [`examples/`](./chinese-tts-spoken-text/examples/README.md) — `input.txt` →
`spoken.txt` (exact CLI output), `custom-rules.json`, and a before/after table
(`一行代码 → 一航代码`, `下载` stays unchanged, …).
**Docs**: [extension page](https://aiti.pw/extensions/tts-polyphone.html) ·
[npm package](https://www.npmjs.com/package/@aiti-ai/tts-polyphone).

## video-authoring

Entry point for **aiti-video-studio** authoring: write a deterministic `scene.json` that
describes a web flow (target URL, steps/actions, narration, overlays, effects) and let the
extension replay it with Playwright, synthesize TTS narration first (so pacing follows the
voice), record, and mix with ffmpeg — burned subtitles, transitions, extra formats, chapters
and export verification. Zero AI at runtime: AI participates at authoring time plus the two
explicit `ai-decide` / `ai-fix` points.

Workflow: explore the target site → create a project (workspace / project, marked by
`scene.json`) → write the scene (`POST /api/extensions/aiti-video-studio/scene`) → dryrun
validation → record → check artifacts (`final.mp4`, `final.srt` / `final.vtt`, `report.md`,
`verify.json`, `pace.json`, `shots/`) → iterate (compose instead of re-recording) → clip.

**Inside**: `references/` splits the manual per feature — `schema`, `actions`, `presentation`,
`authoring`, `desktop`, `media-and-generation`, `interop`, `export-qa`, `beat-sync`,
`motion-graphics`, `film-scenes`, `code2video`, `ops`. Related skills: `extension-ui` (panel
operation), `media-transcribe` (media → subtitles).

**Examples**: the [video.aiti.pw](https://video.aiti.pw/) gallery holds 11 finished aiti demo videos
(each keeps its full `scene.json` and source assets — sources in
[aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos), catalog
<https://video.aiti.pw/videos.json>): start with
[feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/),
[e02-gomoku](https://video.aiti.pw/e02-gomoku/),
[code2video-threejs](https://video.aiti.pw/code2video-threejs/),
[forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/) and
[forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/). Local templates:
`extensions/aiti-video-studio/demos/threejs-film/` (code-first film scene with `scene.json`,
`SPEC.md`, `VERIFY.md`) and `demos/annotate-demo/`.
**Docs**: [extension page](https://aiti.pw/extensions/aiti-video-studio.html) ·
[skill collection README](../extensions/aiti-video-studio/skills/README.md).

## extension-ui

Operate the **Video Studio panel** inside pi-web: projects/workspaces, scene steps, assets,
export settings, artifacts and live demo controls — with stable selectors
(`[data-vs-panel="1"]`, `[data-vs-actions="1"]`, `[data-vs-tabs="1"]`), wait conditions and
destructive-action guards. Use it when a human must act in the panel or UI automation is
required; scene/API authoring is delegated to `video-authoring`.

**Examples**: the same [video.aiti.pw](https://video.aiti.pw/) gallery shows the panel in
finished videos — [feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/)
walks the panel end to end, [e02-gomoku](https://video.aiti.pw/e02-gomoku/) is a full
real-page flow.
**Docs**: [extension page](https://aiti.pw/extensions/aiti-video-studio.html).

## media-transcribe

Transcribe any audio/video file (chat attachments under `.pi-attachments/` or files in a
Video Studio workspace; `read` cannot open media) into timestamped text plus sidecar files:
`<stem>.transcript.md`, `<stem>.srt`, `<stem>.vtt`, `<stem>.segments.json`. Uses the
`video_transcribe` tool with the `service` / `local` / `cloud` / `mock` engine chain and
optional `language` / `context` hints; files are pre-transcribed in the background after upload
so the sidecars are often ready before you ask.

**Examples**: [video.aiti.pw](https://video.aiti.pw/) video pages ship sidecar subtitles
(`subtitles.<lang>.vtt` / `.srt`, linked from <https://video.aiti.pw/videos.json>) as the
reference artifact layout.
**Docs**: [extension page](https://aiti.pw/extensions/aiti-video-studio.html).

## npm

The root package ships `skills/` (see `package.json` `files`), so after installing
`@aiti-ai/pi-web` as a dependency you can link the skills with `npx skills sync`.

## Adding a skill

1. **Frontmatter** — every `SKILL.md` starts with YAML frontmatter holding at least `name`
   (lowercase, hyphens) and `description` (what it does and when to use it). Quote the
   description when it contains a colon (`description: "…"`), or YAML parsing drops the skill.
2. **Location** — `skills/<name>/SKILL.md`, or for extension help points
   `extensions/<ext>/skills/<name>/SKILL.md` (add `./extensions/<ext>/skills` to the `paths`
   array in [`../skills.sh.json`](../skills.sh.json)).
3. **Verify discovery** — `npx skills add aiti-ai/aiti-ai --list` (from GitHub) or
   `npx skills add ./skills --list` (this directory) must list the skill.
4. **Publish** — push to GitHub. skills.sh has no upload/submit API: the `skills` CLI reports
   anonymous install telemetry and skills.sh indexes the repository from it, so one
   `npx skills add aiti-ai/aiti-ai --skill <name>` triggers the repository and skill pages.
   Repo page options live in [`../skills.sh.json`](../skills.sh.json)
   (schema: <https://skills.sh/schemas/skills.sh.schema.json>, docs: <https://skills.sh/docs/customize>).
