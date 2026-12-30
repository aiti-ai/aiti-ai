---
name: ppt-deck
title: Build an HTML presentation deck and export PDF / PPTX / video / site / 用 HTML 做演示并按需导出
description: Author a 16:9 HTML slide deck (1920x1080 .slide sections) and export it to PDF, PowerPoint (PPTX), video or a static site. Use when the user asks for a PPT/PPTX/PDF/slides/deck/keynote. The toolkit validates structure, renders preview PNGs, and exports formatted/image PDF, editable or image PPTX. 当用户要 PPT / PDF / 幻灯片 / 演示文稿时使用：先写 HTML 演示，再按需导出 PDF、可编辑或图片版 PPTX。
---

# ppt-deck · HTML slides → PPTX

**HTML-first:** HTML is the format AI reads and writes best and the richest presentation surface — structure, style and content in one file, with native support for typography, vector graphics, layout, motion, audio, video and interaction, backed by the world's engineering momentum on the web platform. Remove PowerPoint from the authoring workflow: HTML is the single source of truth for editing, previewing and presenting; PDF and PPTX (formatted or image) and video (via Video Studio) are optional exports, not the authoring tool.

Write the deck as **plain HTML/CSS**, then convert. The converter measures the
rendered DOM, so the browser layout is the source of truth.

## When to use

- The user asks for a PPT / PPTX / slide deck / presentation / keynote.
- The user wants an existing HTML page or report turned into slides.
- The user wants to edit a generated deck later (editable mode) or only present
  it (image mode).

## Output contract

One self-contained HTML file:

```html
<!-- aiti-ppt-deck:1 -->
<!DOCTYPE html>
<!-- aiti-ppt-deck-ai:2
  AI authoring note: this is a .ppt.html slide deck (aiti-ppt v1). Each slide is one .slide
  block, fixed 1920x1080 px (or the imported native size), position:relative; overflow:hidden.
  Use fixed-px layout, real text elements and data-pptx-notes="..." for speaker notes.
  Images: https (CORS) or data: URI. Narration: per-slide <ppt-narration> elements.
  Keep this note and the byte-0 deck marker; leave the data-aiti-player block untouched.
  Full spec: https://aiti.pw/guide/ppt-html-spec.html
-->
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; }
    .slide {
      width: 1920px; height: 1080px;       /* fixed px, 16:9 */
      position: relative;                  /* required */
      overflow: hidden;                    /* required */
      background: #fff;
      padding: 100px 120px;
    }
  </style>
</head>
<body>
  <section class="slide" data-pptx-notes="Presenter notes for slide 1">
    ...
  </section>
  <section class="slide">...</section>
</body>
</html>
```

Rules:

0. Start the file with the marker comment `<!-- aiti-ppt-deck:1 -->` on the very first line (byte 0), before `<!DOCTYPE html>`. pi-web-desktop uses it to recognize decks; legacy decks without it still open by file name. Immediately after `<!DOCTYPE html>` keep the versioned AI authoring note comment (`<!-- aiti-ppt-deck-ai:2 ... -->`) intact — it summarizes this contract and links the full spec at <https://aiti.pw/guide/ppt-html-spec.html>.
1. Every slide is one `.slide` element, exactly `1920x1080` px (or the size the
   caller asked for). No shared wrapper that transforms the slides.
2. `position: relative; overflow: hidden;` on every `.slide`.
3. Put text in real text elements (`h1`–`h6`, `p`, `li`, `td`, `span` inside them).
4. Use fixed px for layout. Avoid `vw/vh/vmin/vmax` and `transform: translate/scale/skew`.
5. Keep one idea per slide; 15 words per text block is a good ceiling.
6. Use `data-pptx-notes="..."` on `.slide` for speaker notes.
7. Every custom `font-family` needs a web-safe fallback (`Arial, sans-serif`).
8. Images: `https://...` (CORS-enabled) or `data:image/...;base64,...` for
   portability. The CLI can also read local relative paths (verified), but the
   pi-web extension receives HTML text only, so local files do not resolve there.
9. Prefer `flex`/`grid` for layout; the converter only cares about final rects.
10. No `position: fixed/sticky`, no `backdrop-filter`, `clip-path`, `mix-blend-mode`,
    `conic-gradient`, inset shadows, or inline `animation`/`transition`.

Full supported/degraded/blocked list: `references/conversion-whitelist.md`.
Layout recipes: `references/design-guide.md`.

## Project file

A deck project is one visible `*.ppt.html` file in the workspace (the same
marker-file idea Video Studio uses for `scene.json`). In pi-web, opening a
`*.ppt.html` file goes straight to the aiti-ppt preview/editor, which saves back
to the same file and follows external edits over `fs.watch` + SSE. Nothing is
written to hidden `.pi/...` directories.

The AI hand-off uses that file too: the extension saves the current deck as
`<name>.ppt.html` in the CWD and tells the chat agent to edit it.

## Commands (run from this skill directory)

```bash
# 0. import an existing PPTX back into editable HTML (round trip)
node scripts/import.mjs deck.pptx -o deck.html

# 0b. per-slide <ppt-narration> elements (inspect / set a slide duration)
node scripts/narration.mjs deck.html --json
node scripts/narration.mjs deck.html --set-duration 2=12s

# 1. structural lint (overflow / out-of-bounds / tiny text / unsupported tags)
node scripts/validate.mjs deck.html

# 2. preview every slide as PNG
node scripts/preview.mjs deck.html --out /tmp/deck-preview

# 3. editable PPTX (default) - native text, shapes, tables
node scripts/export.mjs deck.html -o deck.pptx

# 4. high-fidelity image PPTX - one screenshot per slide, not editable
node scripts/export.mjs deck.html --image -o deck-image.pptx

# 4b. PDF - formatted (default: selectable text, vectors and links via Chromium print)
node scripts/export-pdf.mjs deck.html -o deck.pdf

# 4c. PDF - image (one full-slide PNG per page, highest fidelity, not selectable)
node scripts/export-pdf.mjs deck.html --image -o deck-image.pdf

# 5. apply an existing PowerPoint template (editable mode)
node scripts/export.mjs deck.html -o deck.pptx --template corp.pptx --base-layout "Title Slide"

# 5b. sync ppt-* chrome elements (page numbers / {title} tokens / background styles)
node scripts/ppt-elements.mjs sync deck.ppt.html

# 6. full self-test on the bundled demo
node scripts/smoke.mjs

# 7. render an MP4 through Video Studio (the only video backend; auto-detects the CLI via /cli-info)
node scripts/video.mjs deck.html --out deck.mp4
#    direct CLI override: --vs-cli <extDir>/cli/aiti-video-studio.mjs (or AITI_VIDEO_STUDIO_CLI)
#    Video Studio also registers the pi-web extension command `pi-web vs` (e.g. pi-web vs record <project-key> --auto --json)

# 8. publish an interactive static site (choose a player: classic | bespoke-*)
node scripts/publish.mjs deck.html --out publish-demo --target local
node scripts/publish.mjs deck.html --out publish-bespoke --player bespoke-paper --player-accent "#b23a2e"
#    customization: --player-theme midnight|paper|neon, --player-config '{"autoplayMs":5000,"showTimer":true}'
#    or --player-config @player.json; players/README.md documents the player library
node scripts/publish.mjs deck.html --target local --no-voice       # silent site (no audio, speech off)
node scripts/publish.mjs deck.html --target github-pages          # prints git commands
node scripts/publish.mjs deck.html --target github-pages --push --repo <git-url>   # explicit consent
node scripts/publish.mjs deck.html --target edgeone --deploy        # needs edgeone login
```

Publishing with `--push` / `--deploy` changes a remote repository or hosted site — ask the
user for confirmation before running those flags. Dependencies are pinned in
`package-lock.json`; prefer `npm ci` in the skill directory so the locked versions are used.

`import.mjs` renders slides from `pptxtojson` data (`scripts/render-slides.mjs`:
text/shape geometry, custom & preset paths, gradients, clrMap colors, inherited
placeholder text styles, tables, groups, images, bar/line/scatter charts,
SmartArt, video/audio posters and equation pictures with transparent text for
the source phrase). Chart series colors fall back to the slide's own theme
accents (slide -> layout -> master -> theme). The `@jvmr/pptx-to-html` fallback
is only loaded when a slide still needs it (unsupported chart types, equations
without a cached picture) - a fully rendered deck skips it entirely. It writes a deck at the PPTX native size
(usually 960x540). `export.mjs` and `validate.mjs` measure the first
`.slide`, so they adapt to that size automatically and a PPTX -> HTML -> PPTX
round trip keeps the original slide size.

`import.mjs` also marks hidden slides (`<p:sld show="0">`) with
`data-pptx-hidden="1"` and downscales oversized bitmaps to 2x their on-slide
display box (using `sharp`) so huge source images stay practical. Repeated
inline `url(data:...)` values are shared via CSS custom properties. `export.mjs`
turns hidden markers back into `<p:sld show="0">` (image mode skips hidden
slides and reports `hiddenSkipped`), embeds original images instead of its
default 2x PNG raster (injects a patched copy of the dom-to-pptx bundle via
`patchDomToPptxBundleSource()` in `lib.mjs`; the installed package is untouched),
and reports `hiddenSlides`.

`export.mjs` prints a summary (`slides / text runs / pictures / tables / hidden /
media size / duration`) and exits non-zero when the output is empty or has no editable
text. Dimensions are inches: `--width 10 --height 5.625` = 16:9.

## Templates (pre-converted, on demand)

A curated open-source template catalog lives under `https://aiti.pw/ppt-templates/`
(catalog: `index.json`; per template: `template.ppt.html`, `design.md`,
`meta.json`, `preview.png`, `LICENSE.txt`). Templates are already converted to
the 1920x1080 fixed-px, conversion-friendly layout contract above.

```bash
# list templates (cached catalog; local directory override supported)
node scripts/templates.mjs list --lang zh   # or --lang en

# fetch one template + its design guide into the current workspace
node scripts/templates.mjs get blue-professional --lang en --out deck.ppt.html --design-out design.md
node scripts/templates.mjs get blue-professional --json
```

Each template ships Chinese (`template.ppt.html` / `design.md`) and English
(`template.en.ppt.html` / `design.en.md`) variants; `--lang en` selects the
English files. Environment overrides: `AITI_PPT_TEMPLATES_DIR` (local catalog directory),
`AITI_PPT_TEMPLATES_BASE` (remote base URL), `AITI_PPT_TEMPLATES_CACHE`
(cache directory).

Templates embed a marked `data-aiti-player` block (style + player divs + inline script) so
the template HTML itself works as a playable site. Keep that block untouched; edit
only `.slide` sections and theme CSS. The toolkit scripts open local decks with
`?static=1` (player dormant) for validate / preview / export.

When the user picks a template:

1. Read the matching design guide and template (`design.md` / `template.ppt.html`, or the English pair) before writing any slide.
2. Keep the template's palette, typography roles, radii, card style and layout
   language; replace placeholder text with the user's real content.
3. Reuse `data-layout` recipes (`cover`, `agenda`, `section`, `bullets`,
   `cards`, `compare`, `metrics`, `table`, `timeline`, `closing`); duplicate
   ".slide" blocks when the deck needs more pages and drop unused ones.
4. Do not introduce colors/fonts/decorations outside `design.md`; keep every
   `.slide` at 1920x1080 fixed px and run `validate.mjs` + `preview.mjs`.

## Choosing the mode

| Need | Mode |
|---|---|
| User will edit, restyle, or reuse the content in PowerPoint | editable (default) |
| Pixel-perfect visuals, complex CSS, gradients, charts-as-CSS | `--image` |
| Corporate master/logo/footer | editable + `--template` |

PDF export follows the same idea: the default `formatted` mode keeps selectable
text, vectors and links (Chromium print-to-PDF); `--image` screenshots every
slide for maximum fidelity (text is raster). Both modes skip
`data-pptx-hidden="1"` slides and write one page per visible slide at the
slide's native size (e.g. 1920x1080 px -> 1440x810 pt).

Editable mode is a best-effort reconstruction: complex full-slide gradients may
be rasterized, local fonts are not embedded, and one list usually becomes one
text box. Run `preview.mjs` and compare before delivering. Round-tripped decks
keep slide backgrounds and hidden-slide flags; image mode omits hidden slides.
Exotic chart types (or equations without a cached picture) still use the
`@jvmr/pptx-to-html` fallback rendering. Run import/export with
`PPT_DECK_DEBUG=1` for stage timings.

## Narration (per-slide `<ppt-narration>` elements)

Each slide carries its narration in a hidden custom element inside the `.slide` (no JSON block):

```html
<ppt-narration source="tts" duration="12000" subtitle="ASR text">大家好。[[pause 1.5]]今天讲三件事。</ppt-narration>

<ppt-narration source="record"
  src="deck-1a2b3c4d.ppt.assets/narration-9a8b7c6d5e4f3a2b.webm"
  audio-duration="12400" mime="audio/webm"
  recorded="2026-12-30T08:15:30Z">大家好。[[pause 1.5]]今天讲三件事。</ppt-narration>
```

- `source`: `tts` (default — synthesize from the text) | `record` (recorded in the editor) |
  `upload` (attached local audio file). Recorded/uploaded audio wins over TTS.
- `duration`: on-screen time for the slide in ms (0/absent = fit to speech).
- `audio-duration`: actual recorded/attached clip length in ms; `mime`, `recorded`: clip metadata.
- `src`: audio path relative to the deck; recorded/attached files live in
  `<stem>-<hash8>.ppt.assets/narration-<sha1_16>.<ext>`. Omitted for dynamic TTS.
- `subtitle`: optional subtitle text (e.g. ASR transcript).
- inner text: narration script; break points `[[pause 1.5]]` (seconds), `[[pause 800ms]]`,
  bare `[[pause]]` = 1s.
- TTS sources can be pre-generated and auditioned in the editor (`tts-<hash>.<ext>` cache in the
  deck asset dir); restore TTS at any time to drop a recording (the old clip goes to the system trash).
- The element is never rendered into the slide or the published page body.
- Run `node scripts/ppt-elements.mjs sync` after manual edits; `narration.mjs` inspects the
  elements (`--json`) and sets a slide's duration (`--set-duration N=12s`).

## Published site player

`publish.mjs` writes a self-contained interactive site (`index.html` + assets).
Its player has autoplay (`▶` / `A`), a voice on/off toggle (`🔊`) when narration
audio or text exists, and six speeds (`0.5×`–`2×`, saved per browser). Pacing is
readable by default: speech plays to the end plus ~0.9s before flipping, and
slides without narration stay for a content-based estimate (never a quick
blink). Speed scales speech rate / audio playback speed and every wait.

`--no-voice` builds a silent site: narration audio is not copied and the player
never speaks (it still honors `durationMs` or the reading estimate). The
`aiti-ppt` extension can synthesize missing narration audio with TTS at publish
time (`voice` option) and reuses cached clips in the deck asset directory
`<stem>-<hash8>.ppt.assets/` (next to the deck, with `meta.json` recording the source file name).

## Demo and docs

- `demo/slides.html` — verified 4-slide demo (title / bullets / cards / table); `demo/screenshots/`
  holds its preview PNGs and `demo/README.md` walks through validate → preview → export → import.
- Format spec: [.ppt.html spec](https://aiti.pw/guide/ppt-html-spec.html) · [English](https://aiti.pw/en/guide/ppt-html-spec.html)
- Docs: [extension page](https://aiti.pw/extensions/aiti-ppt.html) ·
  [npm package](https://www.npmjs.com/package/@aiti-ai/ppt-deck)

## Quality loop

1. Draft HTML.
2. `validate.mjs` → fix overflow / out-of-bounds / small text.
3. `preview.mjs` → look at every PNG.
4. `export.mjs` → check the summary; open the PPTX once if possible.
5. Deliver the HTML **and** the PPTX; mention which mode was used.

## Deck custom elements (header / footer / page number / background / narration)

Optional per-slide custom elements placed where they render (attributes are the config;
styles are standard CSS so editable PPTX conversion keeps native text/runs):

```html
<section class="slide">
  <ppt-background preset="paper" color="#FDFAE7" accent="#1E2BFA" angle="135"></ppt-background>
  <ppt-header align="left">Deck title · {title}</ppt-header>
  <ppt-footer align="left">Confidential · {date}</ppt-footer>
  <ppt-footer align="right"><ppt-page-number format="{n:2} / {total:2}"></ppt-page-number></ppt-footer>
  ...
</section>
```

- `<ppt-background preset="solid|gradient|paper|dots|grid|blueprint|glow|image" color accent angle image>`:
  first child of `.slide`; renders a full-bleed background layer behind content. `image` can be an
  `https:` URL or a relative path inside the deck asset dir (uploaded images are stored as
  `<stem>-<hash8>.ppt.assets/bg-<sha1_16>.<ext>`, never inline data URLs). Omit it to keep the
  slide's own CSS background.
- `<ppt-header align="left|center|right">` / `<ppt-footer align="left|center|right">`:
  top/bottom text placeholders; tokens `{title}` and `{date}` are resolved by sync. Absent on a
  slide = not shown on that slide. Typography via standard `style` (font-size/color/opacity/...).
- `<ppt-page-number format mode start>`: slide-number field. Place it inside a header/footer
  (or standalone). `mode`: `normal` (default), `hold` (show previous number, not counted),
  `skip` (hidden, not counted). `start` resets numbering at that slide (new segment).
  Format variables: `{n}` (alias `{page}`), `{total}` (all counted slides), `{subtotal}` (current
  numbering segment); pad width with `{n:2}`. All visible slides count by default even without the
  element; hidden slides (`data-pptx-hidden="1"`) never count. The element text is a cached field
  value refreshed by sync.
- `<ppt-narration source="tts|record|upload" duration audio-duration src mime recorded subtitle>`:
  per-slide narration (see the Narration section above); hidden by the generated style block. New pages
  do not inherit narration; duplicating a page copies its element (shared audio file, reference-safe
  trash cleanup).
- Run `node scripts/ppt-elements.mjs sync deck.ppt.html` after manual edits. The extension syncs
  automatically on panel edits/saves/page operations, and export/publish/validate scripts sync on
  a temp copy so output never carries stale page numbers.
- **Not a restriction for AI**: these custom-element conventions are optional structure, not a hard
  rule. AI may reorganize the header/footer/background/page-number markup as it sees fit (inline
  elements, shared CSS, custom structures) as long as rendering and exports remain correct.
- Deck asset directories are `<stem>-<hash8>.ppt.assets/` (hash8 = sha1(stem)[0..8]) with a
  `meta.json` recording the source deck filename. Uploaded background images up to 64 KB are
  inlined as data URLs; larger ones are stored hash-named in that directory. Renaming a deck moves
  the directory and rewrites internal references; copying a deck while the source still exists
  copies only referenced files into the copy's own directory.
- `publish.mjs --inline-assets` (panel dialog option "全部内联为 data URL") inlines every referenced
  local image/background/audio into `index.html` for a single-file site (no assets copied).
