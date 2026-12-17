# Conversion whitelist (HTML → PPTX)

Status legend: **safe** = use freely · **caveat** = works with conditions ·
**blocked** = will be dropped or break the export; use the alternative.

## Layout

| Feature | Status | Note |
|---|---|---|
| `position: relative` on `.slide` | safe | Required anchor. |
| `position: absolute` with px `left/top/width/height` | safe | Most predictable placement. |
| `flex`, `grid`, `gap`, `justify-content`, `align-items` | safe | Final rects are measured. |
| `transform: rotate(deg)` | safe | Mapped to shape rotation. |
| `transform: translate/scale/skew/matrix` | **blocked** | Ignored. Use `left/top` or set final width/height. |
| `vh`, `vw`, `vmin`, `vmax` | **blocked** | Use fixed px. |
| `%` sizes | caveat | Fine when the parent has a fixed px size. |
| `float` | caveat | Brittle; prefer flex/grid. |

## Color & background

| Feature | Status | Note |
|---|---|---|
| `background-color` (hex/rgb/rgba/named) | safe | |
| `linear-gradient(angle, stops)` | safe | Multi-stop and transparent stops supported. |
| `radial-gradient` | caveat | Simple cases only. |
| `conic-gradient` | **blocked** | Not supported. |
| `background-image: url(https://…)` | safe | HTTPS + CORS required. |
| Multiple background layers | caveat | Only the first layer is reliable; stack divs instead. |
| `mix-blend-mode`, `background-blend-mode` | **blocked** | Ignored. |
| `opacity` | safe | Applied to the shape. |

## Borders, radius, shadow

| Feature | Status | Note |
|---|---|---|
| `border: Npx solid <color>` | safe | Per-side borders supported. |
| dashed/dotted borders | caveat | Often approximated as solid. |
| `border-radius` (px / % / per-corner) | safe | |
| `outline` | **blocked** | Use `border`. |
| Outer `box-shadow` | safe | Angle + distance are derived. Only the first shadow. |
| `inset` shadow / multiple shadows | **blocked** / caveat | Inset ignored; only first outer shadow kept. |
| `text-shadow` | caveat | Often dropped. |

## Typography

| Feature | Status | Note |
|---|---|---|
| `font-family` with web-safe fallback | safe | Always end with `Arial, sans-serif` or similar. |
| `font-size` px | safe | Fractional pt preserved. |
| `font-weight`, `font-style`, `line-height`, `letter-spacing` | safe | |
| `text-align`, `text-transform`, `text-decoration`, `white-space` | safe | |
| `@font-face` woff2 with CORS | safe | Auto-embedded; Google Fonts `<link>` must have `crossorigin="anonymous"`. |
| `-webkit-text-stroke` | safe | Native text outline. |
| `word-break` / `overflow-wrap` | caveat | CJK text boxes auto-grow. |

## Images & SVG

| Feature | Status | Note |
|---|---|---|
| `<img src="https://…">` with CORS | safe | |
| `<img src="data:image/…;base64,…">` | safe | Most portable. |
| `<img src="./local.png">` | caveat | Works through the CLI (verified), but not when HTML is pasted into a browser-only surface. |
| `object-fit: cover/contain/fill` | safe | |
| `border-radius` on images | safe | Canvas-masked, no halo. |
| `loading="lazy"` | **blocked** | Image may not be loaded when measured. |
| Inline SVG | safe | Keep simple; complex filters may rasterize. |

## Elements

| Feature | Status | Note |
|---|---|---|
| `h1`–`h6`, `p`, `ul/ol/li`, `table`, `img`, `div`, `span`, `b/i/u`, `br` | safe | |
| `video`, `audio` | **blocked** | Not representable. |
| `canvas`, `iframe` | caveat | Usually rasterized or skipped. |
| `input`, `textarea`, `select` | **blocked** | Static text only. |
| `position: fixed/sticky` | **blocked** | Repeats or overlays on every exported slide. |
| `backdrop-filter`, `clip-path` | **blocked** | Ignored by the converter. |
| Inline `animation` / `transition` CSS | caveat | Use the whitelisted animation classes if you need motion. |

## Emoji & CJK

- Emoji export as text (the target machine's font decides how they look). Prefer
  simple symbols when portability matters.
- CJK works. Use a font available on both the authoring and target machines
  (`Microsoft YaHei`, `Noto Sans CJK SC`, `PingFang SC`), or provide a CORS web
  font so it can be embedded.
