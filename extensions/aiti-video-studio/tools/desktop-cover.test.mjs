/**
 * desktop-cover.test — scene.system.redact → absolute cover rects, plus schema validation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { desktopCoverRects, startDesktopCovers, stopDesktopCovers } from "../runner/desktop-cover.mjs";
import { validateScene } from "../server/scene.ts";

const capture = { x: 100, y: 50, width: 800, height: 600 };

test("desktopCoverRects keeps regions inside the capture area", () => {
  const scene = { system: { redact: [
    { region: { x: 20, y: 30, width: 200, height: 100 }, color: "#000", opacity: 0.8, pattern: "grid" },
    { region: { x: 700, y: 560, width: 400, height: 300 } },
    { region: { x: 0, y: 0, width: 4, height: 4 } },
  ] } };
  const rects = desktopCoverRects(scene, capture);
  assert.equal(rects.length, 2);
  assert.deepEqual(rects[0], { rect: { x: 120, y: 80, width: 200, height: 100 }, color: "#000", opacity: 0.8, pattern: "grid" });
  // Clamped to the recording rect (700+400 > 800, 560+300 > 600).
  assert.deepEqual(rects[1].rect, { x: 800, y: 610, width: 100, height: 40 });
  assert.equal(rects[1].color, undefined);
});

test("desktopCoverRects tolerates missing/empty rules", () => {
  assert.deepEqual(desktopCoverRects({}, capture), []);
  assert.deepEqual(desktopCoverRects({ system: { redact: [] } }, capture), []);
  assert.deepEqual(desktopCoverRects({ system: { redact: [{}] } }, capture), []);
});

test("startDesktopCovers opens covers and degrades when the package is missing", async () => {
  const scene = { system: { redact: [{ region: { x: 10, y: 10, width: 100, height: 50 } }] } };
  const opened = [];
  const fakeModule = {
    DesktopCover: class {
      constructor(options) { this.options = options; }
      async open() { opened.push(this.options.rect); return true; }
      async close() { this.closed = true; }
    },
  };
  assert.equal(await startDesktopCovers({ scene, capture, loadModule: async () => fakeModule, settleMs: 0 }), 1);
  assert.deepEqual(opened[0], { x: 110, y: 60, width: 100, height: 50 });
  await stopDesktopCovers();

  const warnings = [];
  assert.equal(await startDesktopCovers({ scene, capture, emit: (event) => warnings.push(event), loadModule: async () => { throw new Error("not installed"); }, settleMs: 0 }), 0);
  assert.match(warnings[0].msg, /unavailable/);
});

test("scene validation accepts system.redact and rejects bad regions", () => {
  const base = () => ({
    name: "t",
    surface: "desktop",
    target: { url: "https://example.com/", viewport: { width: 1280, height: 720 }, browser: "chromium", headless: true },
    steps: [{ action: "os-wait", ms: 100 }],
    system: { redact: [{ region: { x: 0, y: 0, width: 120, height: 60 }, color: "#101216", opacity: 0.9, pattern: "grid" }] },
  });
  const ok = validateScene(base());
  assert.ok(ok.ok, JSON.stringify(ok.errors));

  const bad = base();
  bad.system.redact = [{ region: { x: -1, y: 0, width: 4, height: 0 }, opacity: 2, pattern: "dots" }];
  const result = validateScene(bad);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /system\.redact\[0\]\.region\.x/.test(error)), result.errors.join("; "));
  assert.ok(result.errors.some((error) => /system\.redact\[0\]\.opacity/.test(error)), result.errors.join("; "));
  assert.ok(result.errors.some((error) => /system\.redact\[0\]\.pattern/.test(error)), result.errors.join("; "));
});
