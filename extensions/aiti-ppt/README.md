# aiti-ppt

HTML-first presentations inside pi-web: edit, preview, present, and export PDF / PPTX / video.

English · [简体中文](./README.zh-CN.md)

## About aiti

This extension is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

**Why HTML-first?** In the AI era, a presentation's first creator — and increasingly even its first reader — is AI — and HTML is the format AI reads and writes best, as well as the richest presentation surface: structure, style and content live in one file, with native support for typography, vector graphics, layout, motion, audio, video and interaction, backed by the world's engineering momentum on the web platform. Our goal is to remove PowerPoint from the authoring workflow: HTML is the single source file you maintain; editing, previewing and presenting all happen in the browser, while PDF and PPTX (formatted or image) and video (via Video Studio) are exported on demand — all outputs, not the center of the workflow.

- Preview a `*.ppt.html` deck one slide at a time, or present it full screen
  (keyboard, wheel, notes, autoplay).
- Export an editable PPTX (native text/shapes/tables) or a high-fidelity image
  PPTX; import a PPTX back into editable HTML.
- Export PDF in two modes: **formatted** (selectable text, vectors and links via
  Chromium print-to-PDF) or **image** (one full-slide PNG per page, highest
  fidelity); hidden slides are skipped in both modes.
- Per-slide narration in `<ppt-narration>` elements: text with break points (`[[pause 1.5]]`),
  slide duration/subtitle, TTS source (pre-generate & audition) or user recording/attached audio
  (recorded audio wins over TTS; ASR can turn recordings into subtitles; restore to TTS anytime).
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
- Stage-first workspace: the slide preview fills the stage by default; a collapsible
  left rail shows virtualized slide thumbnails (lazy-loaded chunks), the HTML source
  opens on demand from the Edit menu as a resizable drawer, and a persistent AI command
  bar at the bottom accepts instructions for the whole deck or the current page.
- Workspace menu (top-left): switch/add workspaces, search, and open decks scanned from
  the current workspace; create/import/sample/toolchain/refresh from the same popover.
- Compact import/export entry points: the toolbar keeps just Import and Export buttons —
  the import dialog chooses local upload or a server file (auto-detects PPTX/HTML, with an
  explicit type override), and the export dialog chooses download or server file across
  PPTX / PDF / video / site tabs; batch export in the deck library also asks between a ZIP
  download and server-side files.
- Deck format: every `.ppt.html` keeps the byte-0 `<!-- aiti-ppt-deck:1 -->`
  marker and a versioned AI authoring note (`<!-- aiti-ppt-deck-ai:2 ... -->`)
  right after `<!DOCTYPE html>` pointing to the full spec at
  <https://aiti.pw/guide/ppt-html-spec.html>.

## Web editor (GrapesJS)

- Self-hosted visual HTML editor for the current `.slide` page, opened from the
  panel's `网页编辑` button in a modal iframe (`web-editor/`). GrapesJS is
  vendored locally (0.23.9, BSD-3-Clause — see `web-editor/vendor/LICENSE`),
  no CDN or external service is contacted at runtime.
- Element blocks (heading/text/list/quote/image/button/card/shape/2-3 columns/
  divider/table, click or drag to insert), inline text editing, style manager
  (computed values shown; edits become inline styles on the selected element
  only, shared deck CSS stays read-only), traits, layers, component toolbar
  (move/copy/delete), table row/column actions, undo/redo and fit-to-window
  canvas zoom.
- Page-level operations in both the panel preview header and the editor modal:
  new page, duplicate page, delete page (inline confirm, at least one page kept),
  hide/unhide page (`data-pptx-hidden="1"`; skipped in presentation mode, in
  publish/video output, in the image PPTX/PDF exports and marked hidden in the
  editable PPTX export).
- Images: select an image and click `更换图片…` (or insert the image block) to
  upload a local file — it is embedded as a `data:` URL (scaled down to 1920px
  max edge and recompressed when large) so the single-file `.ppt.html` stays
  self-contained; the traits panel can still edit `src` directly to any
  `https://` or `data:` URL. Relative local paths are not supported by the
  preview/editor iframe (same single-file contract as the toolkit skill).
- History drawer (`历史版本` in the modal header or `历史` in the panel preview
  header): lists stored revisions for the current page (kind, time, short hash,
  text preview, size) from `POST /deck/history`; `恢复此版本` asks for confirm
  and calls `POST /deck/history/restore` (optimistic `baseHash`, records a new
  `restore` revision, reloads the canvas and the panel preview).
- Bidirectional binding with the deck file: WYSIWYG edits auto-save to the
  `.slide` byte span (debounced; optimistic lock via `baseHash`, 409 on conflict);
  external writes (AI / other tools) are picked up over the existing deck SSE
  watch and reloaded into the editor when clean (undo/zoom/selection preserved
  on best effort).
- Save conflicts keep three-way snapshots under `<stateDir>/edit-history/`
  (base/local/remote + meta.json, newest 30 revisions per slide) and offer
  `交给 AI 合并` (locks the canvas, sends the three snapshot paths plus the
  `tools/patch-slide.mjs --deck <deck> --index <n> --html <merged>` command to
  the chat agent (the prompt text follows the host UI locale: Chinese for zh-*
  locales, English otherwise; the merged deck keeps its own content language),
  then auto-loads the merged result when the file changes),
  `载入磁盘版本` or `用我的版本覆盖`. A successful save also records a revision;
  `POST /deck/history` lists stored revisions.
- Server endpoints added: `POST /deck/visual` (raw slide + deck CSS + referenced
  image-var CSS + content hash), `POST /deck/slide` (optional `baseHash` ->
  409 conflict + history snapshots), `POST /deck/page/{new,duplicate,delete,visibility}`,
  `POST /deck/history`, `POST /deck/history/capture`; `PUT /deck` accepts
  `baseMtimeMs` for full-html mode. `node tools/patch-slide.mjs --deck <path>
  --index <n> --html <file>` replaces one slide atomically (used by the AI
  conflict merge flow).

- **Page setup (header / footer / background / page number)**: per-slide custom elements
  `<ppt-background>`, `<ppt-header>`, `<ppt-footer>`, `<ppt-page-number>` configured by attributes
  (PPTX placeholder/field model, no central config block). The panel's 页面设置 tab applies header/
  footer text, standard-CSS typography, page numbers (`{n}`, `{total}`, `{subtotal}`, zero-pad
  `{n:2}`, `mode=normal|hold|skip`, `start`) and background presets (solid/gradient/paper/dots/
  grid/blueprint/glow/image) to all / missing / current slides. Sync runs at edit time so page
  numbers stay current across page add/duplicate/delete/hide; backgrounds are pure derived CSS and
  work in preview, present, PDF/PPTX/video exports, published sites and direct browser opening.
  Uploaded background images ≤ 64 KB are inlined as data URLs; larger images live in
  `<stem>-<hash8>.ppt.assets/` (hash-named, `meta.json` records the source filename; rename moves
  the dir and rewrites references; copying creates its own copy). The publish/generate-site dialog
  has an **inline everything as data URL** option for a single-file site (`--inline-assets`).
  These conventions are not restrictions for AI: AI is free to reorganize this information
  according to its own needs (for example inline elements, shared CSS or custom structures), as
  long as the final rendering and exports remain correct.

## Requirements

This extension is a UI over the `ppt-deck` toolkit, published as
`@aiti-ai/ppt-deck` and declared as a dependency. At runtime it is looked up in
this order:

1. `AITI_PPT_SKILL_DIR` (environment variable, explicit override)
2. `<cwd>/skills/ppt-deck` (running inside the aiti-ai checkout)
3. `node_modules/@aiti-ai/ppt-deck` (the declared dependency)
4. `~/.pi/agent/skills/ppt-deck` (installed skill)

Video export additionally needs Video Studio, and TTS/ASR use the
`aiti-ai-speek` / `aiti-ai-input` services when available. Preview, validation,
PDF/PPTX rendering all use the toolkit's Playwright 1.63.0 Chromium — the same
Playwright package and `~/.cache/ms-playwright` browser cache as Video Studio
(no separate Puppeteer/Chrome install). The global browser setting from
**Session environment → Browser** is passed to the export scripts as env tokens
(system Edge/Chrome first; custom entries and Playwright Chromium supported).
Missing browsers fail with guidance; downloads are user-triggered from the same
browser dialog (official/npmmirror adaptive source).

## Install

The package is published independently of the pi-web bundle:

```bash
npm i -g @aiti-ai/aiti-ppt     # or add it to the pi-web extension layer
```

## Documentation

- Documentation (English): <https://aiti.pw/en/extensions/aiti-ppt.html>
- 文档（中文）: <https://aiti.pw/extensions/aiti-ppt.html>
- Extension registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

MIT
