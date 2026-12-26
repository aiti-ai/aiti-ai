# VERIFY — threejs-film

Evidence from the exported `final.mp4` (run `20261226-145755-39gk`, 300 frames,
10.000 s, 1280×720 @ 30 fps, H.264 yuv420p BT.709 + silent AAC 48 kHz) and from
`pi-web vs still` look-dev frames. Artifacts kept outside the repo at
`/tmp/threejs-film-demo/` (`final.mp4`, `overview.png`, `lookdev-sheet.jpg`).

## Spec line-by-line

| SPEC must-have | Result | Evidence (pixels / measured) |
|---|---|---|
| Format 1280×720, 30 fps, 10 s, 300 frames | PASS | `ffprobe`: `1280,720 30/1 300`, duration `10.000000`; `verify --web --silent`: `errors: []` |
| Hero: blue metal torus knot over dark reflective floor | PASS | Cold read t=2.0 s: a glossy blue knotted tube fills the centre (~560 px tall, > ⅓ frame); floor visible bottom with blue halo ring |
| 24 picture frames orbit the hero | PASS | Cold read t=4.5 s / 6.5 s: ring of small vertical panels (blue/teal/violet/white) circles the knot; individual frames readable, none clip the camera |
| 160 seeded dust particles drift up | PASS | Cold read t=0.5 s / 2.0 s: faint light specks across the background; continuous drift visible across overview frames |
| Camera orbits CCW ~66°, slight dolly-in, crane up then down | PASS | `overview.png` (60 frames, ~0.3 s apart): view sweeps left-to-right around the knot, moves in, camera rises mid-shot and drops by the end |
| Nothing clips near plane | PASS | All 60 overview frames + 6 full-size stills: no near-plane slicing through the knot or frame ring |
| Title readable 1.2–6.9 s, gone by 7.5 s | PASS | Cold read t=2.0, 4.5, 6.5: "Write the film. / Run time." + kicker "CODE2VIDEO · THREE.JS" + "each frame is a pure function of t" legible bottom-left (h1 ≈ 56 px at 720p); t=8.5: title fully absent |
| End card readable 8.3–10 s on dimmed scene | PASS | Cold read t=8.5 / 9.5: veil dims scene, centered "aiti-video-studio / surface: film / deterministic replay · 30 fps · 10 s" legible |
| Pure function of `t`; identical stills on re-run | PASS | `pi-web vs still --at 2,7.8` twice → identical SHA-256 for both PNGs (`5bb0ee30…`, `42fb8731…`); no `Math.random`/clock/CSS transitions in `film/index.html` |
| Duration/fps/frame count match; silent audio | PASS | `verify.json` (run): 300 frames, 0 irregular timestamps, 0 doubled windows, 0 flashes; audio silent (`--silent` required by `--web`) |

## Review passes

1. **Look-dev pass 1** (`pi-web vs still --at 0.5,2,4.5,6.5,8.5,9.5`, 6 stills in 4.1 s):
   cold read showed the title block colliding with bright orbiting frames and
   small sub/label text. Fixed by adding a bottom-left scrim tied to the title
   lockup, raising text sizes (h1 7.8 vh, sub 2.75 vh, HUD 2.1 vh), and
   strengthening the end-card veil.
2. **Look-dev pass 2** (same command, re-inspected the sheet): title and HUD
   legible at 2.0–6.5 s, end card clear at 8.5/9.5 s; HUD spacing fixed with
   `white-space: pre`.
3. **Full render + export check**: `pi-web vs record ./demos/threejs-film` — 53.9 s wall
   clock for 300 frames + compose. `report.md` shows no export-verification
   issues; pace review: no quiet runs (median changed area 13.8%, ≥ 8% in 94.2%
   of comparisons). `overview.png` read end to end: continuous motion, fade-out /
   fade-in handoff clean, no empty or broken frames.

## Notes

- Silent film: compose emits the standard silent AAC track and a warning
  (`no narrations/subtitles…`), so the export is verified with
  `pi-web vs verify … --web --silent`.
- `/tmp/threejs-film-demo/final.mp4` (2.4 MB) is the exported file; run
  directory was removed from the repo after inspection.
