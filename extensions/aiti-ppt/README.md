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
  publishing (GitHub Pages / EdgeOne).

## Requirements

This extension is a UI over the `ppt-deck` toolkit. It looks for the toolkit in
this order:

1. `AITI_PPT_SKILL_DIR` (environment variable)
2. `<cwd>/skills/ppt-deck` (running inside the aiti-ai checkout)
3. `~/.pi/agent/skills/ppt-deck` (installed skill)

Install the toolkit there and run `npm install` inside it once. Video export
additionally needs Video Studio, and TTS/ASR use the `aiti-ai-speek` /
`aiti-ai-input` services when available.

## Install

The package is published independently of the pi-web bundle:

```bash
npm i -g @aiti-ai/aiti-ppt     # or add it to the pi-web extension layer
```
