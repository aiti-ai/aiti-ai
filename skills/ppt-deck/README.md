# ppt-deck

AI-authored HTML presentation decks, exported to PDF, PowerPoint (PPTX), video and static sites.

English · [简体中文](./README.zh-CN.md)

**Why HTML-first?** In the AI era, a presentation's first creator — and increasingly even its first reader — is AI — and HTML is the format AI reads and writes best, as well as the richest presentation surface: structure, style and content live in one file, with native support for typography, vector graphics, layout, motion, audio, video and interaction, backed by the world's engineering momentum on the web platform. Our goal is to remove PowerPoint from the authoring workflow: HTML is the single source file you maintain; editing, previewing and presenting all happen in the browser, while PDF and PPTX (formatted or image) and video (via Video Studio) are exported on demand — all outputs, not the center of the workflow.

- **Input**: one HTML file with 16:9 `.slide` sections (1920x1080 by default).
- **Editable output**: native PowerPoint text boxes, shapes and tables via the
  vendored [`dom-to-pptx`](https://www.npmjs.com/package/dom-to-pptx) 2.1.3 browser bundle (MIT; `vendor/dom-to-pptx.bundle.js`).
- **Image output**: one full-slide screenshot per slide (Playwright + PptxGenJS)
  for pixel-perfect visuals that do not need to be edited.
- **PDF output**: `scripts/export-pdf.mjs` offers two modes — `formatted` (default,
  Chromium print-to-PDF: selectable text, vectors and links) and `image` (`--image`,
  one full-slide PNG per page for maximum fidelity). Hidden slides are skipped.
- **Page chrome elements**: optional `<ppt-background>`, `<ppt-header>`, `<ppt-footer>` and
  `<ppt-page-number>` custom elements inside `.slide` (attributes are the config, styles use
  standard CSS). `scripts/ppt-elements.mjs sync` refreshes cached page numbers / `{title}` tokens
  / derived background CSS; editable PPTX gets native text boxes and slide background shapes.
  These conventions are not restrictions for AI: AI is free to reorganize this information according to its own needs (inline elements, shared CSS or custom structure) as long as rendering and exports remain correct.
- **Assets**: per-deck directory `<stem>-<hash8>.ppt.assets/` with `meta.json` (source file name);
  small uploaded backgrounds (≤ 64 KB) are inlined as data URLs. `publish.mjs --inline-assets`
  emits a single-file site with every referenced asset embedded as a data URL.

## Why `dom-to-pptx` is vendored (not an npm dependency)

Upstream `dom-to-pptx@2.1.3` declares `puppeteer ^25.1.0` and
`@puppeteer/browsers` as hard dependencies for its Node CLI/exporter, even though
its browser bundle is a standalone client-side library. Installing it from npm
would fetch Puppeteer and its own Chrome (~/.cache/puppeteer) alongside the
Playwright Chromium we already share with Video Studio. Upstream has no clean
browser-only package (checked 2026-12-29), so we vendor the MIT browser bundle
with its license and metadata; full audit, alternatives and update steps are in
[`vendor/README.md`](vendor/README.md).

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
npm install          # jszip, pptxgenjs, playwright, ...
```

A Chromium build is required through `playwright` 1.63.0 — the **same Playwright
package and browser cache (`~/.cache/ms-playwright`) used by Video Studio**, so no
second browser stack is needed. Resolution order: `AITI_BROWSER` choice token
(`auto|msedge|chrome|chromium|bundled|firefox`) / `AITI_BROWSER_EXECUTABLE` path
override → system Microsoft Edge → Google Chrome/Chromium → Playwright's bundled
Chromium. In pi-web, choose or download a browser from **Session environment →
Browser** (the `aiti-ui-env` dialog, user-triggered, official/npmmirror adaptive
source). Missing browsers fail with guidance instead of downloading silently; for
standalone CLI use run `npx playwright install chromium` once. Firefox is not
supported by ppt-deck (auto Chromium fallback with a warning). Exports/previews run
headless by default; enable **Session environment → Browser → Show browser window**
(global or per-session) or set `AITI_BROWSER_HEADLESS=0` in the environment to watch
the Playwright window while debugging.

## Usage

```bash
# import an existing PPTX to editable HTML (round trip)
node scripts/import.mjs deck.pptx -o deck.html

# per-slide <ppt-narration> elements (inspect/set a slide duration)
node scripts/narration.mjs deck.html --json
node scripts/narration.mjs deck.html --set-duration 2=12s

# structural lint: overflow, out-of-bounds, tiny text, unsupported tags
node scripts/validate.mjs deck.html

# render every slide to PNG
node scripts/preview.mjs deck.html --out /tmp/deck-preview

# editable PPTX (default)
node scripts/export.mjs deck.html -o deck.pptx

# high-fidelity image PPTX
node scripts/export.mjs deck.html --image -o deck-image.pptx

# PDF (default formatted: selectable text/vectors/links)
node scripts/export-pdf.mjs deck.html -o deck.pdf

# PDF (image: full-slide screenshots, highest fidelity, text not selectable)
node scripts/export-pdf.mjs deck.html --image -o deck-image.pdf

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
- Format spec: [.ppt.html spec](https://aiti.pw/guide/ppt-html-spec.html) · [English](https://aiti.pw/en/guide/ppt-html-spec.html)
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
scripts/narration.mjs           narration helpers: pause markers, durations, <ppt-narration> inspection/CLI
scripts/video.mjs               MP4 through Video Studio (project + media scene + record)
scripts/publish.mjs             interactive static site (voice toggle, speed control) + GitHub Pages / EdgeOne adapters
scripts/export.mjs              editable / image PPTX export + output self-check
scripts/export-pdf.mjs          formatted / image PDF export (Chromium, skips hidden slides)
vendor/dom-to-pptx.bundle.js    vendored dom-to-pptx 2.1.3 browser bundle (MIT)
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
- PDF `formatted` mode relies on Chromium print (selectable text/vector/links;
  unusual print CSS may still be simplified); `--image` mode is raster-only
  (highest fidelity, text not selectable). Both skip hidden slides.
- A list usually becomes one text box (editable, but not one box per bullet).
- Charts are not converted natively - draw them with divs/SVG or embed an image.
- `position: fixed/sticky`, viewport units, transforms and blend modes are not
  supported; see `references/conversion-whitelist.md`.
