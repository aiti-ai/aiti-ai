# aiti-ppt

HTML deck ⇄ PowerPoint, inside pi-web.

- Preview a `*.ppt.html` deck one slide at a time, or present it full screen
  (keyboard, wheel, notes, autoplay).
- Export an editable PPTX (native text/shapes/tables) or a high-fidelity image
  PPTX; import a PPTX back into editable HTML.
- Per-slide narration: text with break points (`[[pause 1.5]]`), total duration,
  recorded audio (ASR can turn it into subtitles).
- Optional AI repair after import/export: both files are handed to the chat agent
  together with the toolkit docs.
- Deck library per workspace, video export through Video Studio, and static
  publishing (GitHub Pages / EdgeOne) with an optional "generate voice" choice:
  missing narration audio is synthesized with TTS into the site, or publish a
  silent site. The published player has a voice on/off toggle, six speeds
  (0.5x-2x), and readable default pacing. Clicking 生成站点/发布 first opens a
  dialog with the 导出音频 switch and an optional site export folder chosen with
  the folder chooser (empty keeps the default next to the deck). The result row
  has clickable paths plus 打开站点 / 打开目录 / 在系统中显示 actions.
- New deck flow: start from a curated open-source template, from an AI prompt, or
  pick a template then add an AI instruction. The bilingual template catalog (zh/en HTML, previews, design guides and metadata)
  is served on demand from `https://aiti.pw/ppt-templates/` (aiti-docs) and cached locally;
  AI agents receive the template `design.md` plus the `ppt-deck` skill rules.
- Publish dialog includes a **player** selector (classic voice player or
  Bespoke.js midnight/paper/neon themes) plus an optional accent color.
- Daily playback (▶) and the publish dialog choose from the same player
  library; present mode applies the selected player's theme, accent and
  behavior config (autoplay interval, timer, looping, auto-hiding chrome).
- **Player library**: browse/copy the built-in player presets and manage your
  own players (create, view, edit, duplicate, delete, search) with custom
  engine/theme, accent, autoplay config and directly editable full CSS/JS code.
  The library opens as an aiti-float floating window (drag, edge resize,
  maximize button) and goes full-screen automatically on small screens.
- Lazy multi-page loading: a streaming index splits `*.ppt.html` into byte-range
  slide chunks (image CSS vars resolved per chunk); preview/presentation fetch
  only the current page window and the raw source editor loads on demand.

## Requirements

This extension is a UI over the `ppt-deck` toolkit, published as
`@aiti-ai/ppt-deck` and declared as a dependency. At runtime it is looked up in
this order:

1. `AITI_PPT_SKILL_DIR` (environment variable, explicit override)
2. `<cwd>/skills/ppt-deck` (running inside the aiti-ai checkout)
3. `node_modules/@aiti-ai/ppt-deck` (the declared dependency)
4. `~/.pi/agent/skills/ppt-deck` (installed skill)

Video export additionally needs Video Studio, and TTS/ASR use the
`aiti-ai-speek` / `aiti-ai-input` services when available.

## Install

The package is published independently of the pi-web bundle:

```bash
npm i -g @aiti-ai/aiti-ppt     # or add it to the pi-web extension layer
```
