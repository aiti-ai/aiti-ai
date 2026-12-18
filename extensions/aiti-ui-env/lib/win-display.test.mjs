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
