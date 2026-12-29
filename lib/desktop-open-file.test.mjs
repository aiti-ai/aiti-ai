import assert from "node:assert/strict";
import test from "node:test";
import {
  DESKTOP_OPEN_FILE_EVENT,
  DESKTOP_OPEN_FILE_PENDING_KEY,
  isAbsoluteFilePath,
  parseDesktopOpenFileDetail,
} from "./desktop-open-file.ts";

test("event and storage keys stay stable for the shell dispatcher", () => {
  assert.equal(DESKTOP_OPEN_FILE_EVENT, "pi-web:open-file");
  assert.equal(DESKTOP_OPEN_FILE_PENDING_KEY, "__aiti_pending_open_file__");
});

test("absolute paths accept POSIX, drive and UNC forms", () => {
  assert.equal(isAbsoluteFilePath("/home/me/demo.ppt.html"), true);
  assert.equal(isAbsoluteFilePath("C:\\Users\\me\\scene.json"), true);
  assert.equal(isAbsoluteFilePath("D:/work/scene.json"), true);
  assert.equal(isAbsoluteFilePath("\\\\server\\share\\demo.ppt.html"), true);
  assert.equal(isAbsoluteFilePath("relative/scene.json"), false);
  assert.equal(isAbsoluteFilePath(""), false);
});

test("detail parsing accepts event wrappers and bare pending payloads", () => {
  assert.deepEqual(parseDesktopOpenFileDetail({ detail: { path: "/a/b.ppt.html", requestId: "r1", source: "desktop" } }), {
    path: "/a/b.ppt.html",
    requestId: "r1",
    source: "desktop",
  });
  assert.deepEqual(parseDesktopOpenFileDetail({ path: "C:\\work\\scene.json" }), {
    path: "C:\\work\\scene.json",
    requestId: "",
  });
});

test("detail parsing rejects missing, relative and non-string paths", () => {
  assert.equal(parseDesktopOpenFileDetail(null), null);
  assert.equal(parseDesktopOpenFileDetail({ detail: {} }), null);
  assert.equal(parseDesktopOpenFileDetail({ detail: { path: "a/b.ppt.html" } }), null);
  assert.equal(parseDesktopOpenFileDetail({ detail: { path: 42 } }), null);
  assert.equal(parseDesktopOpenFileDetail({ detail: { path: "   " } }), null);
});
