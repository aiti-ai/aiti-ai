---
name: ppt-authoring
title: Write an HTML deck that exports cleanly to PPTX
summary: Generate a 16:9 HTML deck (1920x1080 .slide sections) that previews in the aiti-ppt panel and exports to editable or image PPTX
placeholder: What is the deck about, and who is the audience?
outputs:
  format: text
---

# ppt-authoring - write an HTML deck that exports to PPT

**HTML-first:** In the AI era, HTML is the format AI reads and writes best and the richest presentation surface — structure, style and content in one file, with native support for typography, vector graphics, layout, motion and media, backed by the world's engineering momentum on the web platform. Remove PowerPoint from the authoring workflow: HTML is the single source file for editing, previewing and presenting; PDF and PPTX (formatted or image) and video (via Video Studio) are optional on-demand exports.

Your HTML goes straight into the `aiti-ppt` panel: preview on the right, PPTX
export at the bottom. Ask for topic, audience and slide count first; when that is
clear, produce the complete HTML.

## Required structure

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
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; }
    .slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #fff; padding: 100px 120px; }
  </style>
</head>
<body>
  <section class="slide" data-pptx-notes="Speaker notes">...</section>
</body>
</html>
```

## Rules

1. Keep `<!-- aiti-ppt-deck:1 -->` on line 1 (byte 0) and the AI authoring note `<!-- aiti-ppt-deck-ai:2 ... -->` right after `<!DOCTYPE html>`; full spec: <https://aiti.pw/guide/ppt-html-spec.html>.
2. One `.slide` per page, fixed `1920x1080`, `position: relative; overflow: hidden`.
3. Fixed px layout only: no `vw/vh`, no `transform: translate/scale/skew`.
4. Put text in real text elements (`h1~h6 / p / li / td / span`).
5. One idea per slide. Body 36-44px, title 64-76px, footer >= 24px.
6. At most 4 bullets per slide; never stack 3+ cards vertically.
7. Images: `https://...` (CORS) or `data:image/...;base64,...`. The panel only
   receives HTML text, so local relative paths do not resolve there.
8. Add `data-pptx-notes="..."` to slides that need narration.
9. At most 5 color roles: base / surface / accent / text / muted.
10. Lay out with `flex/grid`; at most one linear-gradient layer.
11. Avoid `position: fixed/sticky`, `backdrop-filter`, `clip-path`,
    `mix-blend-mode`, `conic-gradient`, inset shadows.

## Page elements (optional: header / footer / background / slide number)
For headers, footers, backgrounds or page numbers, place the custom elements inside each `.slide` (attributes are the config; style with standard CSS):
```html
<ppt-background preset="paper" color="#FDFAE7" accent="#1E2BFA" angle="135"></ppt-background>
<ppt-footer align="left">Confidential · {title}</ppt-footer>
<ppt-footer align="right"><ppt-page-number format="{n:2} / {total:2}"></ppt-page-number></ppt-footer>
```
- `<ppt-header|ppt-footer align="left|center|right">` supports `{title}` / `{date}`; text color inherits the slide by default (visible on dark slides);
- `<ppt-page-number format mode start>` variables `{n}` `{total}` `{subtotal}` (`{n:2}` zero-pads), `mode=hold|skip`;
- After manual edits run `node scripts/ppt-elements.mjs sync deck.ppt.html` to refresh cached page numbers/derived styles; see spec §5 for all attributes.
- These conventions are not restrictions for AI: AI is free to reorganize this information according to its own needs (inline elements, shared CSS or custom structure) as long as rendering and exports remain correct.

## Creating from a template

When the user picks a template (or template + AI instruction), the hand-off
message provides the project file, the template source `template.ppt.html`, its
`design.md`, and the `ppt-deck` `SKILL.md` / `references/conversion-whitelist.md`
paths:

1. Read the matching `design.md` / `design.en.md` and `template.ppt.html` /
   `template.en.ppt.html` first; reuse the palette, type roles, card style and layout language.
   Keep the embedded `data-aiti-player` player block untouched.
2. Edit the project `.ppt.html` in place instead of inventing a new style; to add
   pages, duplicate existing `.slide` blocks and keep the `data-layout` semantics.
3. Replace only placeholder copy, data and slide structure; keep fixed 1920x1080
   px and the conversion whitelist, without external images/fonts/scripts.
4. Run `validate.mjs` and `preview.mjs` when possible, save the file and reply done.

## Deliverable

Output the complete HTML in one code block, then one or two sentences on slide
count, per-slide topic and accent color. If the user only wants an outline, give
the outline first and ask whether to expand it to HTML.
