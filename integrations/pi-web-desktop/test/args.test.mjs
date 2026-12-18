import assert from "node:assert/strict";
import test from "node:test";
import { appWindowPreset, buildWidgetArgs, defaultIconPath, trayFlag } from "../src/args.mjs";
import { resolveTarget } from "../src/profiles.mjs";

test("app window preset flips the seven overlay defaults and keeps size", () => {
  const args = appWindowPreset();
  const value = (flag) => {
    const index = args.indexOf(flag);
    assert.ok(index >= 0, `missing ${flag}`);
    return args[index + 1];
  };
  assert.equal(value("--decorations"), "true");
  assert.equal(value("--transparent"), "false");
  assert.equal(value("--always-on-top"), "false");
  assert.equal(value("--skip-taskbar"), "false");
  assert.equal(value("--focusable"), "true");
  assert.equal(value("--shadow"), "true");
  assert.equal(value("--resizable"), "true");
  assert.equal(value("--all-workspaces"), "false");
  assert.equal(value("--width"), "1280");
  assert.equal(value("--height"), "800");
});

test("loopback target: page owns the tray (no --tray flag), icon defaults to the bundled asset", () => {
  const target = resolveTarget({ profile: "dev" });
  const args = buildWidgetArgs({ target });
  assert.ok(!args.includes("--tray"));
  assert.ok(args.includes(defaultIconPath()));
  // Geometry persistence rides on the shell (0.3.0+).
  assert.deepEqual(args.slice(args.indexOf("--persist-geometry"), args.indexOf("--persist-geometry") + 2), [
    "--persist-geometry",
    "true",
  ]);
});

test("remote target: allow-remote plus the shell tray fallback", () => {
  const target = resolveTarget({ url: "https://pi.example.com:8443/dev/" });
  const args = buildWidgetArgs({ target });
  assert.deepEqual(args.slice(args.indexOf("--allow-remote"), args.indexOf("--allow-remote") + 2), [
    "--allow-remote",
    "true",
  ]);
  assert.deepEqual(args.slice(args.indexOf("--tray"), args.indexOf("--tray") + 2), ["--tray", "true"]);
});

test("tray ownership is forceable in both directions", () => {
  const loopback = resolveTarget({ profile: "dev" });
  assert.deepEqual(trayFlag("true", loopback), ["--tray", "true"]);
  assert.deepEqual(trayFlag("false", loopback), ["--tray", "false"]);
  const remote = resolveTarget({ url: "https://pi.example.com/" });
  assert.deepEqual(trayFlag("false", remote), ["--tray", "false"]);
  assert.deepEqual(trayFlag("auto", remote), ["--tray", "true"]);
  assert.deepEqual(trayFlag("auto", loopback), []);
});

test("close-to-tray forces the shell tray and passes the flag", () => {
  const target = resolveTarget({ profile: "dev" });
  const args = buildWidgetArgs({ target, options: { closeToTray: true } });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value("--tray"), "true");
  assert.equal(value("--close-to-tray"), "true");
});

test("--no-icon drops the icon flag entirely (shell default applies)", () => {
  const target = resolveTarget({ profile: "dev" });
  const args = buildWidgetArgs({ target, options: { icon: false } });
  assert.ok(!args.includes("--icon"));
});

test("optional passthrough flags map to kebab-case shell options", () => {
  const target = resolveTarget({ profile: "prod" });
  const args = buildWidgetArgs({
    target,
    options: { stateFile: "/tmp/g.json", x: 10, y: 20, display: "1", zoom: 1.25, center: true },
  });
  for (const [flag, value] of [
    ["--state-file", "/tmp/g.json"],
    ["--x", "10"],
    ["--y", "20"],
    ["--display", "1"],
    ["--zoom", "1.25"],
    ["--center", "true"],
  ]) {
    const index = args.indexOf(flag);
    assert.ok(index >= 0, `missing ${flag}`);
    assert.equal(args[index + 1], value);
  }
});

test("custom title becomes the window title (and the shell geometry key)", () => {
  const target = resolveTarget({ profile: "dev" });
  const args = buildWidgetArgs({ target, options: { title: "pi-web-dev" } });
  assert.deepEqual(args.slice(args.indexOf("--title"), args.indexOf("--title") + 2), [
    "--title",
    "pi-web-dev",
  ]);
});
