---
name: ppt-authoring
title: Write an HTML deck that exports cleanly to PPTX
summary: Generate a 16:9 HTML deck (1920x1080 .slide sections) that previews in the aiti-ppt panel and exports to editable or image PPTX
placeholder: What is the deck about, and who is the audience?
outputs:
  format: text
---

# ppt-authoring - write an HTML deck that exports to PPT

Your HTML goes straight into the `aiti-ppt` panel: preview on the right, PPTX
export at the bottom. Ask for topic, audience and slide count first; when that is
clear, produce the complete HTML.

## Required structure

```html
<!DOCTYPE html>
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

1. One `.slide` per page, fixed `1920x1080`, `position: relative; overflow: hidden`.
2. Fixed px layout only: no `vw/vh`, no `transform: translate/scale/skew`.
3. Put text in real text elements (`h1~h6 / p / li / td / span`).
4. One idea per slide. Body 36-44px, title 64-76px, footer >= 24px.
5. At most 4 bullets per slide; never stack 3+ cards vertically.
6. Images: `https://...` (CORS) or `data:image/...;base64,...`. The panel only
   receives HTML text, so local relative paths do not resolve there.
7. Add `data-pptx-notes="..."` to slides that need narration.
8. At most 5 color roles: base / surface / accent / text / muted.
9. Lay out with `flex/grid`; at most one linear-gradient layer.
10. Avoid `position: fixed/sticky`, `backdrop-filter`, `clip-path`,
    `mix-blend-mode`, `conic-gradient`, inset shadows.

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
