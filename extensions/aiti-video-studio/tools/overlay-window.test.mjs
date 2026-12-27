import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCaptionServer } from "../runner/caption-server.mjs";

test("project overlay assets are served inside the project root only", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-overlay-window-"));
  mkdirSync(join(root, "overlays"));
  writeFileSync(join(root, "overlays", "pet.html"), "<html><body>PET OVERLAY</body></html>");
  const srv = await startCaptionServer(root, { projectDir: root });
  try {
    const ok = await fetch(`http://127.0.0.1:${srv.port}/project/overlays/pet.html`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /PET OVERLAY/);
    const escape = await fetch(`http://127.0.0.1:${srv.port}/project/../secret.txt`);
    assert.equal(escape.status, 404);
  } finally {
    srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("overlayWindow scene schema accepts a project HTML window", async () => {
  const { validateScene } = await import("../server/scene.ts");
  const base = {
    version: 1, name: "overlay window", surface: "desktop", target: { display: "host" },
    steps: [{ action: "os-wait", ms: 100 }],
  };
  const good = validateScene({ ...base, system: { overlayWindow: { src: "overlays/pet.html", width: 400, height: 260, interactive: true, enter: { type: "slide-left", durationMs: 600 }, exit: { type: "fade", durationMs: 400 } } }, steps: [
    { action: "os-overlay", cmd: "move", x: 100, y: 120 },
    { action: "os-overlay", cmd: "resize", width: 500, height: 300 },
    { action: "os-overlay", cmd: "hide" },
    { action: "os-overlay", cmd: "show" },
  ] });
  assert.equal(good.ok, true, good.errors?.join("; "));
  const bad = validateScene({ ...base, system: { overlayWindow: { src: "../secret.html", width: 400 } } });
  assert.equal(bad.ok, false);
});
