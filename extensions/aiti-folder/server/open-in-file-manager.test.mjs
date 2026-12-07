/**
 * server/open-in-file-manager.test.mjs — the "reveal in the OS file manager" command builder.
 *
 * The spawn side cannot be exercised here (it would raise real windows), so the contract pinned
 * down is the part that decides what gets spawned: per-platform command, the entry-vs-folder
 * split, the WSL path translation, and the refusal on a platform without a file manager. Where
 * that command runs (the desktop session, or the OS bridge into it) is desktop-session.ts's, and
 * its own copy of that test lives with the host module.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fileManagerCommand,
  launchFileManager,
  windowsPathForWsl,
  wslDistroName,
} from "./open-in-file-manager.ts";
import { linuxDesktopEnv, windowsTaskScript } from "./desktop-session.ts";

test("opens a folder with the platform's file manager", () => {
  assert.deepEqual(fileManagerCommand("win32", "D:\\work", true), { command: "explorer.exe", args: ["D:\\work"] });
  assert.deepEqual(fileManagerCommand("darwin", "/work", true), { command: "open", args: ["/work"] });
  assert.deepEqual(fileManagerCommand("linux", "/work", true), { command: "xdg-open", args: ["/work"] });
});

test("reveals an entry: Windows selects it, macOS reveals it, Linux has no select verb", () => {
  // `/select,` and the path as separate arguments, so Windows' quoting keeps a spaced path whole.
  assert.deepEqual(fileManagerCommand("win32", "D:\\work\\a.ts", false), {
    command: "explorer.exe",
    args: ["/select,", "D:\\work\\a.ts"],
  });
  assert.deepEqual(fileManagerCommand("darwin", "/work/a.ts", false), { command: "open", args: ["-R", "/work/a.ts"] });
  // xdg-open cannot select, so the containing folder is what it opens.
  assert.deepEqual(fileManagerCommand("linux", "/work/a.ts", false), { command: "xdg-open", args: ["/work"] });
});

test("reports platforms without a file manager", () => {
  assert.equal(fileManagerCommand("aix", "/work", true), null);
});

test("translates WSL paths to their Windows spelling", () => {
  assert.equal(windowsPathForWsl("/mnt/c/dev", "Ubuntu"), "C:\\dev");
  assert.equal(windowsPathForWsl("/mnt/d/", "Ubuntu"), "D:\\");
  assert.equal(windowsPathForWsl("/home/alice/work", "Ubuntu"), "\\\\wsl$\\Ubuntu\\home\\alice\\work");
  assert.equal(windowsPathForWsl("/", "Ubuntu"), "\\\\wsl$\\Ubuntu\\");
});

test("reads the WSL distro name from the environment", () => {
  assert.equal(wslDistroName({ WSL_DISTRO_NAME: " Ubuntu " }), "Ubuntu");
  assert.equal(wslDistroName({}), "");
});

test("the desktop environment and the Windows bridge come from desktop-session", () => {
  assert.equal(linuxDesktopEnv({
    display: 0,
    waylandSocket: null,
    xauthority: "/home/alice/.Xauthority",
    runtimeDir: "/run/user/1000",
    sessionBus: null,
  }).DISPLAY, ":0");
  assert.match(
    windowsTaskScript({ user: "PC\\alice", command: "explorer.exe", args: ["D:\\work"] }),
    /-LogonType Interactive/,
  );
});

test("refuses to launch on a platform without a file manager", async () => {
  await assert.rejects(
    launchFileManager("/work", true, { platform: "aix", env: {} }),
    /no file manager on platform aix/,
  );
});
