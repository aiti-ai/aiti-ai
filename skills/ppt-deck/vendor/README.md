# Vendored dom-to-pptx browser bundle

`dom-to-pptx.bundle.js` is the browser bundle from `dom-to-pptx@2.1.3` (MIT; see
`dom-to-pptx.LICENSE`), vendored verbatim. `dom-to-pptx.json` records the
source version, license and origin.

## Why vendored instead of an npm dependency

We only use the browser bundle (`dom-to-pptx.bundle.js`), loaded inside
Playwright pages for editable PPTX export. The upstream npm package
`dom-to-pptx@2.1.3` declares `puppeteer ^25.1.0` and `@puppeteer/browsers ^3.0.4`
as hard `dependencies` for its Node CLI/export path (`dom-to-pptx/node` and
`dom-to-pptx-exporter`). Installing the npm package would therefore pull
Puppeteer and trigger its own Chrome download into `~/.cache/puppeteer`, even
though we never call those entry points.

This toolkit standardizes all browser automation on `playwright@1.63.0` and
shares the Playwright package and Chromium cache (`~/.cache/ms-playwright`) with
Video Studio. Depending on the `dom-to-pptx` npm package would introduce a
second browser automation stack and a duplicate Chrome download.

## Upstream has no clean browser-only package (checked 2026-12-29)

- `dom-to-pptx@2.1.3` (npm latest; GitHub `master` matches) declares `puppeteer`
  in `dependencies`. The browser bundle ships inside the same package
  (`dist/dom-to-pptx.bundle.js`, exposed via the `browser` field) — there is no
  browser-only subpackage and no optional/peer dependency split.
- `dom-to-pptx-exporter` also depends on the full `dom-to-pptx` package and
  documents Puppeteer as its CLI engine.
- `@microlee666/dom-to-pptx@1.1.8` and `@halobiron/dom-to-pptx@1.2.5` are
  unofficial, older 1.x forks without a Puppeteer dependency; they lag behind
  2.1.3 and are not supported drop-in replacements.
- `html2ppt@1.0.5` uses Playwright but only screenshots pages into PPTX (not
  editable DOM conversion) and is marked deprecated on npm.

## Updating

1. Check whether a newer upstream release ships a Puppeteer-free browser-only
   package; if so, prefer the npm dependency and remove this vendor copy.
2. Otherwise copy the new `dist/dom-to-pptx.bundle.js` here, update
   `dom-to-pptx.json` (version/source) and `dom-to-pptx.LICENSE`, then run
   `node scripts/smoke.mjs` — it asserts the local bundle patch still applies.
