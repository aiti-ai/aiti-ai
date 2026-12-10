/**
 * lib/desktop-session.test.mjs — where a window can be raised, and the scripts that get it there.
 *
 * The bridges themselves cannot run here (no PowerShell, no launchctl, no X server), so what is
 * pinned down is everything that decides what runs: the platform probes' parsing, the PowerShell
 * literals and quoting the scheduled task is built from, the Linux desktop environment, and the
 * refusal a headless host answers with. The Windows bridge was verified on a real session-0 host
 * (SYSTEM and user accounts), the Linux one on a service-started instance.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  desktopHost,
  forgetDesktopHost,
  linuxDesktopEnv,
  parseWindowsProbe,
  psLiteral,
  runOnDesktop,
  unixUserName,
  windowsProbeScript,
  windowsTaskArgument,
  windowsTaskScript,
} = await jiti.import("./desktop-session.ts");

test("reads the Windows probe: here, elsewhere, or nowhere", () => {
  assert.deepEqual(parseWindowsProbe("here\r\n"), { kind: "here" });
  assert.deepEqual(parseWindowsProbe("elsewhere|1|LAPTOP\\keyea\n"), {
    kind: "windows-task",
    sessionId: 1,
    user: "LAPTOP\\keyea",
  });
  // Domain accounts keep their backslash as written.
  assert.deepEqual(parseWindowsProbe("elsewhere|3|CORP\\alice"), {
    kind: "windows-task",
    sessionId: 3,
    user: "CORP\\alice",
  });
  // CLIXML noise before the answer, or none at all, must not be read as a session.
  assert.deepEqual(parseWindowsProbe("noise\nelsewhere|2|PC\\bob\n"), {
    kind: "windows-task",
    sessionId: 2,
    user: "PC\\bob",
  });
  assert.equal(parseWindowsProbe("none").kind, "none");
  assert.deepEqual(parseWindowsProbe(""), { kind: "none", reason: "no-desktop-session", detail: "no answer" });
  assert.equal(parseWindowsProbe("Unexpected token").kind, "none");
});

test("the Windows probe finds the shell's session and its owner, never session 0", () => {
  const script = windowsProbeScript();
  assert.match(script, /SessionId -ne 0/, "an explorer.exe in session 0 is nobody's desktop");
  assert.match(script, /GetOwner/, "the shell's owner is the account the task must run as");
  assert.match(script, /Win32_ComputerSystem/, "console user fills in when the owner lookup fails");
  assert.match(script, /\$sid -eq \$me/, "a server already in the desktop session says so");
});

test("quotes PowerShell literals and task arguments", () => {
  assert.equal(psLiteral("C:\\work"), "'C:\\work'");
  assert.equal(psLiteral("it's"), "'it''s'");
  // Explorer's path may hold spaces; `/select,` never does.
  assert.equal(windowsTaskArgument("/select,"), "/select,");
  assert.equal(windowsTaskArgument("D:\\work"), "D:\\work");
  assert.equal(windowsTaskArgument("D:\\my work"), '"D:\\my work"');
  assert.equal(windowsTaskArgument(""), '""');
});

test("the Windows bridge task runs as the desktop user with an interactive token", () => {
  const script = windowsTaskScript({
    user: "LAPTOP\\keyea",
    command: "explorer.exe",
    args: ["/select,", "D:\\my work\\a.txt"],
    taskName: "pi-web-desktop-open",
  });
  assert.match(script, /New-ScheduledTaskPrincipal -UserId 'LAPTOP\\keyea' -LogonType Interactive/);
  // No password is stored: that is what lets a SYSTEM service reach a user's session.
  assert.doesNotMatch(script, /-Password/);
  assert.match(script, /-Execute 'explorer\.exe' -Argument '\/select, "D:\\my work\\a\.txt"'/);
  assert.match(script, /Register-ScheduledTask[\s\S]*Start-ScheduledTask[\s\S]*Unregister-ScheduledTask/);
  // The definition only goes away once a run is on record.
  assert.match(script, /LastRunTime[\s\S]*Unregister-ScheduledTask/);
  assert.match(script, /-Confirm:\$false/, "no interactive confirmation can be answered");
});

test("a task with no arguments is still a valid action", () => {
  const script = windowsTaskScript({ user: "PC\\bob", command: "notepad.exe", args: [] });
  assert.match(script, /-Execute 'notepad\.exe'\n/);
  assert.match(script, /-UserId 'PC\\bob'/);
});

test("builds the desktop environment a service-started xdg-open lacks", () => {
  assert.deepEqual(linuxDesktopEnv({
    display: 1,
    waylandSocket: null,
    xauthority: "/run/user/1000/gdm/Xauthority",
    runtimeDir: "/run/user/1000",
    sessionBus: "/run/user/1000/bus",
  }), {
    DISPLAY: ":1",
    XAUTHORITY: "/run/user/1000/gdm/Xauthority",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  });
  // No X server: the Wayland socket is the display, and XAUTHORITY is meaningless.
  assert.deepEqual(linuxDesktopEnv({
    display: null,
    waylandSocket: "wayland-0",
    xauthority: null,
    runtimeDir: "/run/user/501",
    sessionBus: null,
  }), { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/501" });
  assert.deepEqual(linuxDesktopEnv({
    display: null,
    waylandSocket: null,
    xauthority: null,
    runtimeDir: null,
    sessionBus: null,
  }), {});
});

test("resolves a uid to its account name from passwd", () => {
  const passwd = "root:x:0:0:root:/root:/bin/bash\nwind:x:1000:1000::/home/wind:/bin/bash\n";
  assert.equal(unixUserName(1000, passwd), "wind");
  assert.equal(unixUserName(0, passwd), "root");
  assert.equal(unixUserName(4242, passwd), null);
});

test("a platform without a desktop answers a code, not a silent success", async () => {
  forgetDesktopHost();
  assert.deepEqual(await desktopHost("aix"), { kind: "none", reason: "no-bridge", detail: "aix" });
  await assert.rejects(runOnDesktop({ kind: "none", reason: "no-desktop-session" }, {
    command: "xdg-open",
    args: ["/tmp"],
  }), /no-desktop-session/);
  await assert.rejects(runOnDesktop({ kind: "none", reason: "no-bridge" }, {
    command: "open",
    args: ["/tmp"],
  }), /no-bridge/);
});

test("a session that already holds a desktop needs no bridge", async () => {
  forgetDesktopHost();
  // The X11 env comes from the login session itself, and WSL reaches Windows' Explorer
  // through interop; neither needs a probe subprocess.
  assert.deepEqual(await desktopHost("linux", { DISPLAY: ":1" }), { kind: "here" });
  assert.deepEqual(await desktopHost("linux", { WAYLAND_DISPLAY: "wayland-0" }), { kind: "here" });
  assert.deepEqual(await desktopHost("linux", { WSL_DISTRO_NAME: "Ubuntu" }), { kind: "here" });
});

test("the extension's copy of this module is kept in step", async () => {
  const [host, extension] = await Promise.all([
    readFile(new URL("./desktop-session.ts", import.meta.url), "utf8"),
    readFile(new URL("../extensions/aiti-folder/server/desktop-session.ts", import.meta.url), "utf8"),
  ]);
  // The two layers cannot share code (the host npm package ships without extensions/_shared),
  // so the bodies are identical and only the header comment may differ.
  const body = (source) => source.slice(source.indexOf("import "));
  assert.equal(body(extension), body(host), "aiti-folder/server/desktop-session.ts must be a copy");
});
