# Annotation demo assets

Source assets for the annotation demos recorded on 2026-12-17. Rendered videos
live outside the repo; only the reproducible inputs (and the widget pages the
desktop run generated) are kept here.

## Layout

| Path | Purpose |
|---|---|
| `site/index.html` | Northwind Ops demo page used by the browser demo. |
| `browser/scene.json` | Annotate feature tour: selector/rect/at marks, four levels, legend + summary, light theme, `ms` spanning steps, `annotate.from`. |
| `desktop/scene.json` | Desktop annotate: burn-in marks (rect/at) and a live `aiti-desktop-widget` surface. |
| `desktop/generated/` | Widget pages produced by the desktop run (annotation frame + blank page). |

## Re-running

```bash
# Browser demo (needs the demo page on the scene's target port)
python3 -m http.server 31992 --bind 127.0.0.1 --directory site
pi-web vs record browser

# Desktop demo (Linux/X11: xclock at +60+60, xmessage at +520+320,
# a compositor for widget transparency, DISPLAY pointing at the desktop)
pi-web vs record desktop
```

Direct CLI execution (no pi-web launcher):
`node <extDir>/cli/aiti-video-studio.mjs record browser`.

Runs are written to `runs/<id>/` inside each project directory, so `scene.json`
remains the only hand-written input.
