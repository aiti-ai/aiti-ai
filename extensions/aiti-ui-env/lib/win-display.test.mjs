/**
 * win-display pure helpers (no PowerShell): path mapping, VDD settings patching,
 * monitor env keys and settings-path override. Live monitor/driver behaviour is
 * exercised on a real Windows instance, not here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const wd = await createJiti(import.meta.url).import("./win-display.ts");

test("monitorInstanceFromPath maps a display-interface path to a PnP instance", () => {
  assert.equal(
    wd.monitorInstanceFromPath("\\\\?\\DISPLAY#BOE0893#4&28921e4f&0&UID8388688#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}"),
    "DISPLAY\\BOE0893\\4&28921e4f&0&UID8388688",
  );
  assert.equal(wd.monitorInstanceFromPath(""), null);
  assert.equal(wd.monitorInstanceFromPath("garbage"), null);
});

test("patchVddSettings updates the count and preserves every other setting", () => {
  const xml = `<?xml version='1.0' encoding='utf-8'?>
<vdd_settings>
  <monitors><count>1</count></monitors>
  <gpu><friendlyname>default</friendlyname></gpu>
  <resolutions>
    <resolution><width>1920</width><height>1080</height><refresh_rate>60</refresh_rate></resolution>
  </resolutions>
  <logging><logging>false</logging></logging>
</vdd_settings>`;
  const out = wd.patchVddSettings(xml, 3, "2560x1440", 120);
  assert.match(out, /<count>3<\/count>/);
  assert.match(out, /<friendlyname>default<\/friendlyname>/);
  assert.match(out, /<logging>false<\/logging>/);
  assert.match(out, /<width>2560<\/width><height>1440<\/height><refresh_rate>120<\/refresh_rate>/);
  // Existing resolution is not duplicated.
  const again = wd.patchVddSettings(out, 2, "1920x1080", 60);
  assert.equal((again.match(/<width>1920<\/width>/g) || []).length, 1);
  assert.match(again, /<count>2<\/count>/);
});

test("patchVddSettings adds a monitors block when the file has none", () => {
  const out = wd.patchVddSettings("<vdd_settings>\n</vdd_settings>", 2);
  assert.match(out, /<monitors><count>2<\/count><\/monitors>/);
});

test("winMonitorEnv carries the monitor id, rect and virtual flag", () => {
  const env = wd.winMonitorEnv({
    index: 36, id: "\\\\.\\DISPLAY36", name: "VDD", instance: null, parent: null,
    virtual: true, vendor: "vdd", primary: false, rect: { x: 2160, y: 0, w: 1920, h: 1080 },
    resolution: "1920x1080", refresh: 60,
  });
  assert.deepEqual(env, {
    UI_ENV_MONITOR: "36",
    UI_ENV_MONITOR_ID: "\\\\.\\DISPLAY36",
    UI_ENV_MONITOR_RECT: "2160,0,1920,1080",
    UI_ENV_MONITOR_RESOLUTION: "1920x1080",
    UI_ENV_DISPLAY_NUM: "36",
    UI_ENV_VIRTUAL_DISPLAY: "1",
  });
});

test("vddSettingsPath honours UI_ENV_VDD_SETTINGS", () => {
  const previous = process.env.UI_ENV_VDD_SETTINGS;
  try {
    process.env.UI_ENV_VDD_SETTINGS = "D:\\x\\vdd.xml";
    assert.equal(wd.vddSettingsPath(), "D:\\x\\vdd.xml");
    delete process.env.UI_ENV_VDD_SETTINGS;
    assert.match(wd.vddSettingsPath(), /VirtualDisplayDriver/);
  } finally {
    if (previous === undefined) delete process.env.UI_ENV_VDD_SETTINGS;
    else process.env.UI_ENV_VDD_SETTINGS = previous;
  }
});

test("vnc extra-port mapping uses TightVNC's port:geometry format", () => {
  const entries = [
    { port: 5901, index: 1, id: "\\\\.\\DISPLAY1", rect: { x: 0, y: 0, w: 2160, h: 1440 } },
    { port: 5902, index: 36, id: "\\\\.\\DISPLAY36", rect: { x: 2160, y: 0, w: 1920, h: 1080 } },
  ];
  assert.equal(wd.vncExtraPortsString(entries), "5901:2160x1440+0+0,5902:1920x1080+2160+0");
});

test("the VNC port map round-trips through the cache file", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "vnc-portmap-"));
  const entries = [{ port: 5901, index: 36, id: "\\\\.\\DISPLAY36", rect: { x: 2160, y: 0, w: 1920, h: 1080 } }];
  wd.saveVncPortMap(dir, entries);
  assert.deepEqual(wd.loadVncPortMap(dir), entries);
  assert.deepEqual(wd.loadVncPortMap(join(dir, "missing")), []);
});

test("computeMonitorLayout keeps the primary at the origin and packs the rest", () => {
  const monitors = [
    { id: "DISPLAY1", rect: { x: 0, y: 0, w: 2160, h: 1440 }, primary: true },
    { id: "DISPLAY36", rect: { x: -1920, y: 1440, w: 1920, h: 1080 } },
    { id: "DISPLAY37", rect: { x: -3840, y: 2520, w: 1920, h: 1080 } },
  ];
  assert.deepEqual(wd.computeMonitorLayout(monitors, "side-by-side-h"), {
    DISPLAY1: { x: 0, y: 0 }, DISPLAY36: { x: 2160, y: 0 }, DISPLAY37: { x: 4080, y: 0 },
  });
  assert.deepEqual(wd.computeMonitorLayout(monitors, "side-by-side-v"), {
    DISPLAY1: { x: 0, y: 0 }, DISPLAY36: { x: 0, y: 1440 }, DISPLAY37: { x: 0, y: 2520 },
  });
});

test("diagonal layout touches neighbours in a single corner only", () => {
  const monitors = [
    { id: "A", rect: { x: 0, y: 0, w: 2160, h: 1440 }, primary: true },
    { id: "B", rect: { x: 100, y: 100, w: 1920, h: 1080 } },
    { id: "C", rect: { x: 200, y: 200, w: 1920, h: 1080 } },
  ];
  const pos = wd.computeMonitorLayout(monitors, "diagonal");
  assert.deepEqual(pos, { A: { x: 0, y: 0 }, B: { x: 2160, y: 1440 }, C: { x: 4080, y: 2520 } });
  // Overlap area of each pair is empty: corner contact, no shared edge.
  const rects = monitors.map((m) => ({ ...pos[m.id], w: m.rect.w, h: m.rect.h }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      assert.ok(ox <= 0 || oy <= 0, `screens ${i}/${j} share an edge (${ox}x${oy})`);
    }
  }
});

test("winLayoutSpec serialises gdi positions for the helper", () => {
  assert.equal(wd.winLayoutSpec({ "\\\\.\\DISPLAY1": { x: 0, y: 0 }, "\\\\.\\DISPLAY36": { x: 2160, y: 0 } }),
    "\\\\.\\DISPLAY1,0,0;\\\\.\\DISPLAY36,2160,0");
});

test("vnc extra-port mapping keeps negative origins (patched parser)", () => {
  const entries = [
    { port: 5901, index: 1, id: "\\\\.\\DISPLAY1", rect: { x: 0, y: 0, w: 2160, h: 1440 } },
    { port: 5902, index: 36, id: "\\\\.\\DISPLAY36", rect: { x: -1920, y: 1440, w: 1920, h: 1080 } },
  ];
  assert.equal(wd.vncExtraPortsString(entries), "5901:2160x1440+0+0,5902:1920x1080-1920+1440");
});

test("port assignment is stable and skips reserved ports", () => {
  const rect = { x: 0, y: 0, w: 1920, h: 1080 };
  const monitors = [{ index: 1, id: "A", rect }, { index: 2, id: "B", rect }];
  const first = wd.assignVncPorts(monitors, [], { base: 5901 });
  assert.deepEqual(first.map((e) => e.port), [5901, 5902]);
  // Same monitors keep their ports.
  assert.deepEqual(wd.assignVncPorts(monitors, first, { base: 5901 }).map((e) => e.port), [5901, 5902]);
  // 5901 taken by something else: only the conflicting monitor moves.
  assert.deepEqual(wd.assignVncPorts(monitors, first, { base: 5901, reserved: [5901] }).map((e) => e.port), [5903, 5902]);
  // A new monitor gets the next free port; the others keep theirs.
  const withNew = [{ index: 0, id: "Z", rect }, ...monitors];
  assert.deepEqual(wd.assignVncPorts(withNew, first, { base: 5901 }).map((e) => e.port), [5903, 5901, 5902]);
});

test("monitor signature follows the layout and is stable otherwise", () => {
  const a = [{ id: "A", rect: { x: 0, y: 0, w: 100, h: 100 }, primary: true }];
  const b = [{ id: "A", rect: { x: 0, y: 0, w: 100, h: 100 }, primary: true }];
  const moved = [{ id: "A", rect: { x: 10, y: 0, w: 100, h: 100 }, primary: true }];
  const resized = [{ id: "A", rect: { x: 0, y: 0, w: 120, h: 100 }, primary: true }];
  assert.match(wd.monitorSignature(a), /^[0-9a-f]{16}$/);
  assert.equal(wd.monitorSignature(a), wd.monitorSignature(b));
  assert.notEqual(wd.monitorSignature(a), wd.monitorSignature(moved));
  assert.notEqual(wd.monitorSignature(a), wd.monitorSignature(resized));
});

test("vncPasswordHex matches TightVNC's fixed-key DES password blob", () => {
  // Fixture value produced by TightVNC's own scheme (DES-ECB, key E84AD660C4721AE0).
  assert.equal(wd.vncPasswordHex("test1234"), "70685069802A5E92");
  assert.match(wd.vncPasswordHex(""), /^[0-9A-F]{16}$/);
});

test("the patched server asset name follows the architecture and the pinned tag", () => {
  assert.match(wd.patchedTvnAssetName(), /^tvnserver-v2\.8\.91-aiti\.1-(win64|arm64)\.exe$/);
  assert.match(wd.patchedTvnUrls().primary, /^https:\/\/github\.com\/aiti-ai\/tightvnc\/releases\/download\/v2\.8\.91-aiti\.1\//);
  assert.match(wd.patchedTvnUrls().mirror, /^https:\/\/gitee\.com\/aiti-ai\/tightvnc\/releases\/download\/v2\.8\.91-aiti\.1\//);
});

test("the managed tvnserver INI round-trips and merges", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "vnc-ini-"));
  assert.deepEqual(wd.readVncIni(dir), {});
  const w = wd.writeVncIni(dir, { RfbPort: "5960", ExtraPorts: "5901:1920x1080-1920+1440" });
  assert.equal(w.ok, true);
  assert.deepEqual(wd.readVncIni(dir), { RfbPort: "5960", ExtraPorts: "5901:1920x1080-1920+1440" });
  wd.writeVncIni(dir, { ExtraPorts: "5902:2160x1440+0+0" });
  assert.deepEqual(wd.readVncIni(dir), { RfbPort: "5960", ExtraPorts: "5902:2160x1440+0+0" });
});
