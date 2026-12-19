# Deck design guide

A short, conversion-friendly design system for AI-authored slides. It is a
starting point, not a style mandate: adapt colors and type to the topic.

## Canvas and grid

- 1920×1080 px, 16:9. Safe margins: 96–120 px.
- 12-column mental grid; align every block to it.
- One idea per slide. If a slide needs a second heading, split it.
- Vertical rhythm: 8 px base (24/32/48/64/96).

## Type scale

| Role | Size | Weight |
|---|---|---|
| Hero title | 96–120 px | 700–800 |
| Slide title | 64–76 px | 700 |
| Section label / kicker | 28–32 px | 600, letter-spacing 1–2 px |
| Body | 36–44 px | 400 |
| Card title | 44–52 px | 700 |
| Caption / footer | 24–28 px | 400 |

Always pair a custom font with a web-safe fallback. For Chinese, prefer
`"Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC", Arial, sans-serif`.

## Color system

Five roles, not more:

```
BASE      #ffffff / #0b1020      slide background
SURFACE   #f4f6fb / #141a2e      cards, panels
ACCENT    #e94560 / #2563eb      one strong accent
TEXT      #1a1a2e / #ffffff      primary text
MUTED     #64748b               secondary text, footers
```

Contrast: body text ≥ 4.5:1 against its background. Never put muted text on an
accent color.

## Layout recipes

**Title / cover** - full-bleed background (solid or one linear-gradient), short
accent bar, 2-line hero title, subtitle, date/author. No bullet points.

**Section divider** - huge number or single word, one sentence of context,
accent line. Lots of whitespace.

**Bullets** - title + 3–4 items maximum, each ≤ 2 lines. Use a real `<ul>`.
Add a right-side visual or number column if the list feels thin.

**Two-column comparison** - two equal cards, each with a label, a short claim,
and 2–3 supporting lines. Keep both cards the same height.

**Data / KPI row** - 3 or 4 equal tiles: big number, unit, one-line caption.
Align baselines across tiles.

**Table** - max 5 rows × 4 columns, header row in a dark surface, alternating
row tint, 32–36 px text. Tables convert to native PowerPoint tables.

**Quote** - one large serif or light-weight sentence, attribution below, accent
quote mark as a decorative div.

**Timeline** - horizontal 3–5 steps: dot, label, one-line description. Avoid
vertical stacks of 3+ cards.

**Closing** - repeat the cover treatment with a call to action or thanks.

## Conversion-friendly styling

- Solid fills and one linear gradient per block.
- `border-radius` 16–32 px on cards; outer shadows only.
- Prefer `border` over `outline`.
- Avoid decorative CSS that the converter drops (`clip-path`, blend modes,
  backdrop filters, text shadows).
- Icons: inline SVG or an icon font; emoji are text and depend on the viewer's font.
- Charts: draw them with divs/SVG (bars, donut) or embed a PNG; there is no native
  chart conversion.

## Content checklist

- [ ] Every slide has a title or a clear visual hierarchy.
- [ ] No slide overflows the 1080 px height.
- [ ] Text is readable at 10-inch width (body ≥ 36 px, footer ≥ 24 px).
- [ ] Speaker notes on slides that need narration (`data-pptx-notes`).
- [ ] Last slide has a closing or next step.
