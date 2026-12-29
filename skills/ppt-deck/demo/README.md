# ppt-deck demo

`slides.html` is the verified 4-slide demo deck used by `scripts/smoke.mjs`
(title / bullets / cards / table):

| Slide | Screenshot (`screenshots/`) |
|---|---|
| 1 · Cover — AI 生成演示文稿 HTML → PPT 流水线调研 | ![Slide 1](screenshots/01-title.png) |
| 2 · Why HTML-first | ![Slide 2](screenshots/02-why-html-first.png) |
| 3 · Two conversion routes | ![Slide 3](screenshots/03-conversion-routes.png) |
| 4 · Framework comparison | ![Slide 4](screenshots/04-framework-comparison.png) |

The screenshots are the PNG previews rendered by `scripts/preview.mjs` — the same images the
image-mode export embeds.

## Try it

```bash
cd skills/ppt-deck        # or the installed @aiti-ai/ppt-deck package
npm install               # first time only (Playwright Chromium, shared with Video Studio)
node scripts/validate.mjs demo/slides.html
node scripts/preview.mjs demo/slides.html --out /tmp/ppt-deck-preview
node scripts/export.mjs demo/slides.html -o /tmp/ppt-deck-demo.pptx
node scripts/export.mjs demo/slides.html --image -o /tmp/ppt-deck-demo-image.pptx
node scripts/import.mjs /tmp/ppt-deck-demo.pptx -o /tmp/ppt-deck-imported.html
node scripts/smoke.mjs   # full round-trip self test on this demo
```

## Docs

- [`../README.md`](../README.md) — toolkit overview, scripts, known limits
- [`../SKILL.md`](../SKILL.md) — AI authoring guide (HTML contract, commands, quality loop)
- [`../references/design-guide.md`](../references/design-guide.md) · [`../references/conversion-whitelist.md`](../references/conversion-whitelist.md)
- Extension page: [中文](https://aiti.pw/extensions/aiti-ppt.html) · [English](https://aiti.pw/en/extensions/aiti-ppt.html)
- npm package: <https://www.npmjs.com/package/@aiti-ai/ppt-deck>
