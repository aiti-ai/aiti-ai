# ppt-deck

AI-authored HTML presentation decks, converted to PowerPoint.

- **Input**: one HTML file with 16:9 `.slide` sections (1920x1080 by default).
- **Editable output**: native PowerPoint text boxes, shapes and tables via
  [`dom-to-pptx`](https://www.npmjs.com/package/dom-to-pptx) (MIT).
- **Image output**: one full-slide screenshot per slide (Puppeteer + PptxGenJS)
  for pixel-perfect visuals that do not need to be edited.

The `aiti-ppt` pi-web extension is a UI on top of this toolkit: it previews the
deck, plays it slide by slide, and calls `scripts/export.mjs` server-side. A deck
project is one visible `*.ppt.html` file in the workspace - opening that file in
pi-web goes straight to the PPT panel (save + external-edit watch included).
Nothing is stored in hidden directories.

## Install

The toolkit is published as `@aiti-ai/ppt-deck` (the `aiti-ppt` pi-web
extension depends on it):

```bash
npm i @aiti-ai/ppt-deck
```

Working from this checkout instead:

```bash
cd skills/ppt-deck
npm install          # dom-to-pptx, jszip, pptxgenjs, puppeteer, ...
```

A Chrome/Chromium build is required. Puppeteer downloads one on install; to use
an existing browser set `PUPPETEER_EXECUTABLE_PATH=/path/to/chrome`.

## Usage

```bash
# import an existing PPTX to editable HTML (round trip)
node scripts/import.mjs deck.pptx -o deck.html

# narration embedded in the deck (generate/inspect/set duration)
node scripts/narration.mjs deck.html --generate --write
node scripts/narration.mjs deck.html --set-duration 2=12s

# structural lint: overflow, out-of-bounds, tiny text, unsupported tags
node scripts/validate.mjs deck.html

# render every slide to PNG
node scripts/preview.mjs deck.html --out /tmp/deck-preview

# editable PPTX (default)
node scripts/export.mjs deck.html -o deck.pptx

# high-fidelity image PPTX
node scripts/export.mjs deck.html --image -o deck-image.pptx

# apply an existing PowerPoint template (editable mode)
node scripts/export.mjs deck.html -o deck.pptx --template corp.pptx --base-layout "Title Slide"

# browse / fetch the pre-converted open-source template catalog
node scripts/templates.mjs list
node scripts/templates.mjs get blue-professional --lang en --out deck.ppt.html --design-out design.md

# full self test on demo/slides.html
node scripts/smoke.mjs

# MP4 through Video Studio (auto-detects the CLI via /cli-info)
node scripts/video.mjs deck.html --out deck.mp4
# direct CLI override: --vs-cli <extDir>/cli/aiti-video-studio.mjs (also `pi-web vs record ...`)

# interactive static site + optional publish (player: voice toggle, 0.5x-2x speed, readable pacing)
node scripts/publish.mjs deck.html --out publish-demo --target local
node scripts/publish.mjs deck.html --target local --no-voice   # silent site
node scripts/publish.mjs deck.html --target github-pages --push --repo <git-url>
```

Dimensions are inches: `--width 10 --height 5.625` is 16:9. Other options:
`--selector`, `--browser-width/height`, `--lang`, `--no-pseudo`, `--json`.

## Examples and docs

- `demo/slides.html` — verified 4-slide demo (title / bullets / cards / table); preview renders live
  in `demo/screenshots/`, and `demo/README.md` walks through validate → preview → export → import
- Authoring guide: `SKILL.md` · references: `references/design-guide.md`, `references/conversion-whitelist.md`
- Extension page: [中文](https://aiti.pw/extensions/aiti-ppt.html) · [English](https://aiti.pw/en/extensions/aiti-ppt.html)
- npm package: <https://www.npmjs.com/package/@aiti-ai/ppt-deck>

## Layout

```
SKILL.md                        AI authoring guide
references/conversion-whitelist.md   supported / degraded / blocked CSS & elements
references/design-guide.md      type scale, color roles, slide recipes
scripts/lib.mjs                 shared helpers
scripts/templates.mjs           template catalog list/get (remote + cache, local dir override)
scripts/players/                site player library (classic + Bespoke.js themes, README.md)
scripts/validate.mjs            structural lint
scripts/preview.mjs             PNG previews
scripts/import.mjs              PPTX -> HTML via @jvmr/pptx-to-html (+ jsdom in Node)
scripts/narration.mjs           embedded narration: pause markers, durations, generate/read/write
scripts/video.mjs               MP4 through Video Studio (project + media scene + record)
scripts/publish.mjs             interactive static site (voice toggle, speed control) + GitHub Pages / EdgeOne adapters
scripts/export.mjs              editable / image export + output self-check
scripts/smoke.mjs                end-to-end self test (includes the round trip)
demo/slides.html                4-slide verified demo
demo/screenshots/              preview PNGs of the 4 demo slides
demo/README.md                 demo walkthrough + docs links
```

## Known limits

- Imported decks come back at the PPTX native size (960x540 for 10x5.625in). The
  layout is reconstructed from absolute positions - text, tables, images and
  common shapes survive, but a round trip is not pixel-identical (measured
  RMSE 10-65/255 per slide on the demo).
- Complex full-slide backgrounds may be rasterized into a large PNG (on import,
  slide backgrounds resolved from theme `bgFillStyleLst` / `p:bgRef` are restored
  as CSS color/gradient/image; hidden slides survive as `data-pptx-hidden` ->
  `<p:sld show="0">`; image mode skips hidden slides).
- Import renders from pptxtojson (shapes, custom paths, gradients, inherited text
  styles, tables, groups, bar/line/scatter charts with slide-theme series colors,
  SmartArt, video/audio posters, equation pictures with transparent text) and only
  falls back to `@jvmr/pptx-to-html` for unsupported chart types or equations
  without a cached picture. Oversized images are downscaled to 2x their display
  box; export embeds original images instead of 2x PNG rasters.
- Local fonts are not embedded; use fonts available on the target machine or a
  CORS web font.
- A list usually becomes one text box (editable, but not one box per bullet).
- Charts are not converted natively - draw them with divs/SVG or embed an image.
- `position: fixed/sticky`, viewport units, transforms and blend modes are not
  supported; see `references/conversion-whitelist.md`.
