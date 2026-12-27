import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RUNNER = readFileSync(join(import.meta.dirname, "..", "runner", "runner.mjs"), "utf8");

/** Pull the real SHOW_LIVE_MEDIA_FN source out of the runner so the test exercises shipped code. */
function liveMediaFnSource() {
  const start = RUNNER.indexOf("const SHOW_LIVE_MEDIA_FN = ");
  const end = RUNNER.indexOf("const CLEAR_LIVE_MEDIA_FN", start);
  assert.ok(start > 0 && end > start, "SHOW_LIVE_MEDIA_FN present in runner");
  // strip the trailing "const" line and the declarator's semicolon
  return RUNNER.slice(start, end).replace("const SHOW_LIVE_MEDIA_FN =", "").trim().replace(/;\s*$/, "");
}

/**
 * Cue cycling is driven by `performance.now()` + `setInterval`, so the test installs
 * Playwright's fake clock and advances time deterministically. Wall-clock waiting used
 * to flake whenever the headless page stalled past a cue window.
 */
test("capture-mode media overlay cycles multi-segment cues", { timeout: 90_000 }, async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.clock.install({ time: 0 });
    // Freeze real time: without pauseAt, wall-clock time still advances performance.now()
    // and a cue window can be skipped whenever the test host is busy.
    await page.clock.pauseAt(1);
    await page.setContent("<!doctype html><body style='margin:0;background:#fff'></body>");
    const fnSrc = liveMediaFnSource();
    await page.evaluate(({ src, arg }) => {
      const show = new Function(`return (${src})`)();
      show(arg);
    }, {
      src: fnSrc,
      arg: {
        src: "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
        kind: "image",
        fit: "contain",
        background: "#ffffff",
        audioVolume: 0,
        trimStartMs: 0,
        subtitle: {
          mode: "explicit",
          position: "top",
          segments: [
            { text: "FIRST-CUE", startMs: 0, endMs: 600 },
            { text: "SECOND-CUE", startMs: 800, endMs: 1600 },
          ],
        },
      },
    });
    const cap = page.locator("[data-vs-media-caption]").first();
    await cap.waitFor({ state: "visible", timeout: 5000 });
    assert.match(await cap.textContent() || "", /FIRST-CUE/);
    // top placement must pin the cue near the top edge, not bottom:18%
    const style = await cap.getAttribute("style") || "";
    assert.match(style, /top:\s*6%/);

    // gap between cues hides the bar instead of freezing the previous text
    await page.clock.runFor(700);
    assert.equal(String(await cap.textContent() || "").trim(), "");
    assert.equal(await cap.evaluate((el) => getComputedStyle(el).visibility), "hidden");

    // next cue appears on the media clock
    await page.clock.runFor(250);
    assert.match(await cap.textContent() || "", /SECOND-CUE/);
    assert.equal(await cap.evaluate((el) => getComputedStyle(el).visibility), "visible");
  } finally {
    await browser.close().catch(() => {});
  }
});
