# SPEC — threejs-film

Working spec for the code-first Three.js demo (see
`skills/video-authoring/references/code2video.md` for the workflow).

## Format

- 1280×720, 30 fps, 10 s → 300 frames (`round(10 × 30)`).
- Silent: no narration, no music, no cues. Compose still emits the standard
  silent AAC stereo track, so the export is checked with `verify --web --silent`.

## Brief

- A single 10-second 3D title shot built entirely from code (Three.js in the
  browser, rendered through the `surface: "film"` pipeline).
- Hero object: a blue metal torus knot above a dark reflective floor.
- 24 small picture frames orbit the hero on a circle; 160 seeded dust particles
  drift upward.
- Two point lights (warm and violet) orbit in opposite directions.
- Copy on screen (verbatim):
  - kicker: `Code2Video · Three.js`
  - title: `Write the film.` / `Run time.`
  - sub: `each frame is a pure function of t`
  - HUD: `t = <seconds> s   frame <NNN> / 300`
  - end card: `aiti-video-studio` / `surface: film` / `deterministic replay · 30 fps · 10 s`

## Must-haves

- Camera orbits counter-clockwise (seen from above) about 66° while dollying in
  slightly and arcing up then back down.
- The torus knot and all 24 frames are visible and recognizable at t = 2 s and
  t = 4.5 s; nothing clips the camera near plane.
- The title block is readable from t = 1.2 s to 6.9 s and fully gone by 7.5 s.
- The end card is readable from t = 8.3 s to 10 s on a dimmed scene.
- Every frame is a pure function of `t` (no `Math.random`, no wall clock, no
  timers/CSS transitions); re-running a still at the same time is pixel-identical.
- Duration/fps/frame count match the spec; audio is silent (no narration/music).

## Stack

- `film/index.html` (ES module) imports `film/vendor/three.module.min.js`
  (three 0.170.0, MIT) from the project folder served by film-runner.
- Deterministic look-dev via `pi-web vs still ./demos/threejs-film --at 0.5,2,4.5,6.5,8.5,9.5`.

## Re-run

```bash
pi-web vs still  ./demos/threejs-film --at 0.5,2,4.5,6.5,8.5,9.5
pi-web vs check  ./demos/threejs-film
pi-web vs record ./demos/threejs-film
```

Direct CLI execution (no pi-web launcher): `node <extDir>/cli/aiti-video-studio.mjs check ./demos/threejs-film`.
