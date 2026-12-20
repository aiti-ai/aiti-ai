import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const {
  applyDisplayEnvironment,
  getSessionDisplayPath,
  monitorBindingSupported,
  multiDisplaySupported,
  sessionDisplay,
  sessionDisplayEnvironment,
  setSessionDisplay,
  validSessionDisplay,
} = await createJiti(import.meta.url).import("./session-display.ts");

test("validSessionDisplay accepts default and in-range integers only", () => {
  assert.equal(validSessionDisplay("default"), true);
  assert.equal(validSessionDisplay("sys"), true);
  assert.equal(validSessionDisplay(200), true);
  assert.equal(validSessionDisplay(0), false);
  assert.equal(validSessionDisplay(65536), false);
  assert.equal(validSessionDisplay(20.5), false);
  assert.equal(validSessionDisplay("200"), false);
  assert.equal(validSessionDisplay("win:2"), true);
  assert.equal(validSessionDisplay("win:0"), false);
  assert.equal(validSessionDisplay("win:x"), false);
});

test("set/read/clear a session binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-session-display-"));
  try {
    assert.equal(sessionDisplay(dir, "s1"), "default");
    assert.equal(await setSessionDisplay(dir, "s1", 200), 200);
    assert.equal(sessionDisplay(dir, "s1"), 200);
    const raw = JSON.parse(await readFile(getSessionDisplayPath(dir), "utf8"));
    assert.equal(raw.sessions.s1.display, 200);
    assert.equal(await setSessionDisplay(dir, "s1", "default"), "default");
    assert.equal(sessionDisplay(dir, "s1"), "default");
    assert.equal(JSON.parse(await readFile(getSessionDisplayPath(dir), "utf8")).sessions.s1, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a system-desktop binding stores and returns the captured env", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-session-display-"));
  try {
    const sysEnv = { DISPLAY: ":1", XAUTHORITY: "/run/user/1000/gdm/Xauthority", XDG_RUNTIME_DIR: "/run/user/1000" };
    assert.equal(await setSessionDisplay(dir, "s1", "sys", sysEnv), "sys");
    assert.equal(sessionDisplay(dir, "s1"), "sys");
    const env = sessionDisplayEnvironment(dir, "s1", "linux");
    assert.equal(env.DISPLAY, ":1");
    assert.equal(env.XAUTHORITY, "/run/user/1000/gdm/Xauthority");
    assert.equal(env.XDG_SESSION_TYPE, "x11");
    assert.equal(env.WAYLAND_DISPLAY, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("display environment is Linux-only and removes inherited Wayland", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-session-display-"));
  const previousGtk = process.env.GTK_MODULES;
  try {
    await setSessionDisplay(dir, "s1", 200);
    const env = sessionDisplayEnvironment(dir, "s1", "linux");
    assert.equal(env.DISPLAY, ":200");
    assert.equal(env.XAUTHORITY, "/tmp/ui-env-200/Xauthority");
    assert.equal(env.UI_ENV_DISPLAY_NUM, "200");
    assert.equal(env.WAYLAND_DISPLAY, "");
    assert.match(env.GTK_MODULES, /^atk-bridge/);
    assert.deepEqual(sessionDisplayEnvironment(dir, "s1", "darwin"), {});
    assert.deepEqual(sessionDisplayEnvironment(dir, "s1", "win32"), {});
    assert.equal(multiDisplaySupported("linux"), true);
    assert.equal(multiDisplaySupported("darwin"), false);

    const merged = applyDisplayEnvironment(
      { DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-0", KEEP: "1" },
      { DISPLAY: ":200", WAYLAND_DISPLAY: "" },
    );
    assert.equal(merged.DISPLAY, ":200");
    assert.equal("WAYLAND_DISPLAY" in merged, false);
    assert.equal(merged.KEEP, "1");
  } finally {
    if (previousGtk === undefined) delete process.env.GTK_MODULES;
    else process.env.GTK_MODULES = previousGtk;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt file is set aside and the next write succeeds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-session-display-"));
  try {
    await writeFile(getSessionDisplayPath(dir), "{ not json", "utf8");
    assert.equal(sessionDisplay(dir, "s1"), "default");
    await setSessionDisplay(dir, "s1", 201);
    assert.equal(sessionDisplay(dir, "s1"), 201);
    const names = await readdir(dir);
    assert.ok(names.some((name) => name.startsWith("pi-web-session-display.json.corrupt-")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the store is bounded to the newest entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-session-display-"));
  try {
    const sessions = {};
    for (let i = 0; i < 510; i++) {
      sessions["old-" + i] = { display: 200, updatedAt: new Date(1_000 + i).toISOString() };
    }
    await writeFile(getSessionDisplayPath(dir), JSON.stringify({ version: 1, sessions }), "utf8");
    await setSessionDisplay(dir, "new", 201);
    const raw = JSON.parse(await readFile(getSessionDisplayPath(dir), "utf8"));
    assert.equal(Object.keys(raw.sessions).length, 500);
    assert.equal(raw.sessions.new.display, 201);
    assert.equal(raw.sessions["old-0"], undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("sessionCommandEnvironment adds AITI_SESSION_ID and keeps the display binding", async () => {
  const { sessionCommandEnvironment } = await import("./session-display.ts");
  const env = sessionCommandEnvironment("/tmp/sd-test-agent", "sess-9");
  assert.equal(env.AITI_SESSION_ID, "sess-9");
  const empty = sessionCommandEnvironment("/tmp/sd-test-agent", "");
  assert.equal(empty.AITI_SESSION_ID, undefined);
});

test("a Windows monitor binding stores and returns monitor env", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-session-display-"));
  try {
    assert.equal(monitorBindingSupported("win32"), true);
    assert.equal(monitorBindingSupported("darwin"), false);
    assert.equal(await setSessionDisplay(dir, "s1", "win:2"), "win:2");
    const env = sessionDisplayEnvironment(dir, "s1", "win32");
    assert.equal(env.UI_ENV_MONITOR, "2");
    // The same binding must not leak into a Linux spawn.
    assert.deepEqual(sessionDisplayEnvironment(dir, "s1", "linux"), {});
    // A stored monitor id wins over the bare number.
    await setSessionDisplay(dir, "s2", "win:3", { UI_ENV_MONITOR: "3", UI_ENV_MONITOR_ID: "\\\\.\\DISPLAY3" });
    const env2 = sessionDisplayEnvironment(dir, "s2", "win32");
    assert.equal(env2.UI_ENV_MONITOR_ID, "\\\\.\\DISPLAY3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
