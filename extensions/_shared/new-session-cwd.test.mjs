/**
 * new-session-cwd shared unit tests (node --test; pure functions, run directly with --experimental-strip-types).
 *
 * Semantics: "@ to new session" always uses the current CWD (no automatic directory resolution);
 * targetDir/targetPath are only a fallback when the caller has no current CWD.
 * Covered: buildAtText / openNewSession / openNewSessionWithExtSvc service-first and fallback.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAtText, openNewSession, openNewSessionWithExtSvc,
} from "./new-session-cwd.ts";

test("buildAtText: plain path / space quoting / directory trailing slash", () => {
  assert.equal(buildAtText("/home/w/pi-web/lib/a.ts"), "@/home/w/pi-web/lib/a.ts ");
  assert.equal(buildAtText("/home/w/my dir/a.ts"), '@"/home/w/my dir/a.ts" ');
  assert.equal(buildAtText("/home/w/pi-web/lib/", true), "@/home/w/pi-web/lib/ ");
  assert.equal(buildAtText("D:\\work\\proj", true), "@D:/work/proj/ ");
});

test("openNewSession: always keeps the current CWD, ignoring targetDir/targetPath, no requests", async () => {
  let fetchCalled = 0;
  const events = [];
  const win = {};
  await openNewSession({
    text: "@/home/w/other/x.ts ",
    targetDir: "/home/w/other/src",
    targetPath: "/home/w/other/src/x.ts",
    currentCwd: "/home/w/pi-web",
    apiUrl: (p) => { throw new Error("apiUrl should not be called: " + p); },
    fetchFn: async () => { fetchCalled++; throw new Error("no request expected"); },
    dispatch: (evt) => events.push(evt),
    windowRef: win,
  });
  assert.equal(fetchCalled, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.cwd, "/home/w/pi-web");
  assert.equal(win.__piWebPendingComposer.text, "@/home/w/other/x.ts ");
  assert.equal(typeof win.__piWebPendingComposer.at, "number");
});

test("openNewSession: normalizes the current CWD (trailing slash / Windows backslash)", async () => {
  const events = [];
  await openNewSession({
    text: "@x ",
    targetDir: "/home/w/other",
    currentCwd: "D:\\workspace\\proj\\",
    dispatch: (evt) => events.push(evt),
    windowRef: {},
  });
  assert.equal(events[0].detail.cwd, "D:/workspace/proj");
});

test("openNewSession: no current CWD → falls back to targetDir / targetPath", async () => {
  const events = [];
  await openNewSession({
    text: "@x ",
    targetDir: "/home/w/other/src/",
    targetPath: "/home/w/other/src/x.ts",
    currentCwd: "",
    dispatch: (evt) => events.push(evt),
    windowRef: {},
  });
  assert.equal(events[0].detail.cwd, "/home/w/other/src");

  await openNewSession({
    text: "@x ",
    targetDir: "",
    targetPath: "/home/w/other/src/x.ts",
    currentCwd: null,
    dispatch: (evt) => events.push(evt),
    windowRef: {},
  });
  assert.equal(events[1].detail.cwd, "/home/w/other/src/x.ts");
});

test("openNewSession: no current CWD and no target → still dispatches (empty cwd)", async () => {
  const events = [];
  await openNewSession({
    text: "@x ",
    targetDir: "",
    targetPath: "",
    currentCwd: null,
    dispatch: (evt) => events.push(evt),
    windowRef: {},
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.cwd, "");
});

test("openNewSessionWithExtSvc: session-manager.mention service first (args passed through)", async () => {
  let svcCalled = 0;
  const svc = {
    openNewSession: async (_t, o) => {
      svcCalled++;
      assert.equal(o.targetDir, "/home/w/pi-web/lib");
      assert.equal(o.targetPath, "/home/w/pi-web/lib/a.ts");
      assert.equal(o.currentCwd, "/home/w/pi-web");
    },
  };
  let localDispatch = 0;
  await openNewSessionWithExtSvc({
    text: "@docs/a.md ", targetDir: "/home/w/pi-web/lib", targetPath: "/home/w/pi-web/lib/a.ts", currentCwd: "/home/w/pi-web",
    apiUrl: () => "http://x",
    extSvc: (k) => (k === "session-manager.mention" ? svc : undefined),
    dispatch: () => { localDispatch++; },
    windowRef: {},
  });
  assert.equal(svcCalled, 1);
  assert.equal(localDispatch, 0);
});

test("openNewSessionWithExtSvc: service absent → falls back to the same-source implementation (current CWD kept)", async () => {
  let fetchCalled = 0;
  const events = [];
  await openNewSessionWithExtSvc({
    text: "@docs/a.md ", targetDir: "/home/w/other/lib", targetPath: "/home/w/other/lib/a.ts", currentCwd: "/home/w/pi-web",
    apiUrl: () => "http://x",
    extSvc: () => undefined, // session-manager absent
    fetchFn: async () => { fetchCalled++; throw new Error("no request expected"); },
    dispatch: (evt) => events.push(evt),
    windowRef: {},
  });
  assert.equal(fetchCalled, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.cwd, "/home/w/pi-web");
});

test("openNewSessionWithExtSvc: empty currentCwd asks host pi-web.newSession.getCwd (not targetDir)", async () => {
  const events = [];
  const hostCurrent = "/home/w/current-ws";
  await openNewSessionWithExtSvc({
    text: "@other/x.ts ", targetDir: "/home/w/other", targetPath: "/home/w/other/x.ts", currentCwd: "",
    apiUrl: () => "http://x",
    extSvc: (k) => (k === "pi-web.newSession" ? { getCwd: () => hostCurrent } : undefined),
    dispatch: (evt) => events.push(evt),
    windowRef: {},
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.cwd, hostCurrent);
});

test("openNewSessionWithExtSvc: host getCwd also feeds the session-manager.mention service path", async () => {
  let gotCwd = null;
  const hostCurrent = "/home/w/current-ws";
  await openNewSessionWithExtSvc({
    text: "@other/x.ts ", targetDir: "/home/w/other", targetPath: "/home/w/other/x.ts", currentCwd: "",
    apiUrl: () => "http://x",
    extSvc: (k) => {
      if (k === "pi-web.newSession") return { getCwd: () => hostCurrent };
      if (k === "session-manager.mention") return { openNewSession: async (_t, o) => { gotCwd = o.currentCwd; } };
      return undefined;
    },
    dispatch: () => { throw new Error("service path should not dispatch locally"); },
    windowRef: {},
  });
  assert.equal(gotCwd, hostCurrent);
});

test("openNewSessionWithExtSvc: no extSvc injected → falls back directly", async () => {
  const events = [];
  await openNewSessionWithExtSvc({
    text: "@/home/w/other ", targetDir: "/home/w/other", targetPath: "/home/w/other/x.ts", currentCwd: "/home/w/pi-web",
    apiUrl: () => "http://x",
    dispatch: (evt) => events.push(evt),
    windowRef: {},
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.cwd, "/home/w/pi-web");
});
