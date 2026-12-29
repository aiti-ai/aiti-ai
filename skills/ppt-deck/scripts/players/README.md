# ppt-deck site players

Player library used by `scripts/publish.mjs` when generating a standalone
presentation site. Choose one with `--player <id>`; customize with
`--player-accent`, `--player-theme` or `--player-config <json|@file>`.

| Player id | Engine | Look |
|---|---|---|
| `classic` (default) | built-in | Bottom pill control bar with voice, speed, progress, fullscreen |
| `bespoke-midnight` | Bespoke.js | Dark glass auto-hiding HUD, overview grid, timer, shortcuts |
| `bespoke-paper` | Bespoke.js | Warm light editorial theme |
| `bespoke-neon` | Bespoke.js | High-contrast neon theme |

Aliases: `bespoke` / `bespoke-dark` / `dark` → `bespoke-midnight`;
`light` → `bespoke-paper`.

## Customization

Every generated site embeds an editable JSON block near the end of `index.html`:

```html
<script type="application/json" id="aiti-player-config">
{"player":"bespoke-midnight","engine":"bespoke","theme":"midnight","accent":"#5b9cff","autoplayMs":5000,"hudAutoHide":true,"showTimer":true,"loop":false,"voice":true}
</script>
```

Fields:

- `accent` — any `#RGB` / `#RGBA` / `#RRGGBB` / `#RRGGBBAA` color (safe hex only)
- `theme` — `midnight` / `paper` / `neon` (Bespoke players)
- `autoplay` / `autoplayMs` — start autoplay, default dwell per slide (ms)
- `hudAutoHide` — hide the Bespoke HUD after a few seconds without input
- `showTimer` — show elapsed timer in the Bespoke HUD
- `loop` — wrap around after the last slide when autoplaying
- `voice` — enable narration/voice by default when the site has audio/text

You can also override CSS variables in the generated page (`--ppt-accent`,
`--ppt-bg`, `--ppt-panel`, `--ppt-border`, `--ppt-fg`, `--ppt-muted`) or
replace the whole player block with your own script.

Custom player specs (`--player-spec <json|@file>`) accept complete `css` and
`js` strings that replace the generated player CSS/JS. Leave either field empty
to keep the engine-generated base code.

## Bespoke.js

The Bespoke players vendor [Bespoke.js](https://github.com/markdalgleish/bespoke.js)
v1.0.0 (MIT, © Mark Dalgleish) at `vendor/bespoke.min.js`; the license text is
kept in `vendor/bespoke.LICENSE.txt`. The template-level embedded player
(`tools/ppt-template-player` in aiti-docs) is a separate lightweight player.
