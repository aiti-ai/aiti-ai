/**
 * path-crumbs tests — breadcrumb splitting is the only place that decides what a
 * clickable folder segment is; the picker must stay correct on POSIX, Windows drive
 * and UNC paths (the server may run on another platform than the browser).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { draftPathNeedle, isAbsolutePath, isPathUnder, parentOfPath, splitPathSegments, withTrailingSeparator } from "./path-crumbs.ts";

test("POSIX absolute path: root plus cumulative segments", () => {
  assert.deepEqual(splitPathSegments("/home/alice/projects"), {
    sep: "/",
    root: { label: "/", path: "/" },
    segments: [
      { label: "home", path: "/home" },
      { label: "alice", path: "/home/alice" },
      { label: "projects", path: "/home/alice/projects" },
    ],
  });
});

test("POSIX: trailing and duplicated separators do not create empty segments", () => {
  const trailing = splitPathSegments("/a/b/");
  assert.deepEqual(trailing.segments.map((s) => s.label), ["a", "b"]);
  const duplicated = splitPathSegments("/a//b");
  assert.deepEqual(duplicated.segments.map((s) => s.path), ["/a", "/a/b"]);
});

test("filesystem root and empty path", () => {
  assert.deepEqual(splitPathSegments("/"), { sep: "/", root: { label: "/", path: "/" }, segments: [] });
  assert.deepEqual(splitPathSegments(""), { sep: "/", root: null, segments: [] });
});

test("relative path: no root, cumulative segments still navigate the same levels", () => {
  assert.deepEqual(splitPathSegments("home/wind"), {
    sep: "/",
    root: null,
    segments: [
      { label: "home", path: "home" },
      { label: "wind", path: "home/wind" },
    ],
  });
});

test("Windows drive: drive root crumb, backslash separators", () => {
  assert.deepEqual(splitPathSegments("C:\\Users\\me"), {
    sep: "\\",
    root: { label: "C:", path: "C:\\" },
    segments: [
      { label: "Users", path: "C:\\Users" },
      { label: "me", path: "C:\\Users\\me" },
    ],
  });
});

test("Windows with forward slashes / duplicated separators / bare drive", () => {
  const forward = splitPathSegments("C:/Users/me/");
  assert.equal(forward.sep, "\\");
  assert.deepEqual(forward.segments.map((s) => s.path), ["C:\\Users", "C:\\Users\\me"]);
  assert.deepEqual(splitPathSegments("C:\\\\Users"), splitPathSegments("C:\\Users"));
  assert.deepEqual(splitPathSegments("C:\\"), { sep: "\\", root: { label: "C:", path: "C:\\" }, segments: [] });
  assert.deepEqual(splitPathSegments("C:"), { sep: "\\", root: { label: "C:", path: "C:\\" }, segments: [] });
});

test("UNC path: server/share is one root crumb", () => {
  assert.deepEqual(splitPathSegments("\\\\server\\share\\team\\docs"), {
    sep: "\\",
    root: { label: "\\\\server\\share", path: "\\\\server\\share" },
    segments: [
      { label: "team", path: "\\\\server\\share\\team" },
      { label: "docs", path: "\\\\server\\share\\team\\docs" },
    ],
  });
  assert.deepEqual(splitPathSegments("\\\\server\\share"), {
    sep: "\\",
    root: { label: "\\\\server\\share", path: "\\\\server\\share" },
    segments: [],
  });
});

test("parentOfPath: one level up, never above a filesystem root", () => {
  assert.equal(parentOfPath("/a/b/c"), "/a/b");
  assert.equal(parentOfPath("/a"), "/");
  assert.equal(parentOfPath("/"), null);
  assert.equal(parentOfPath("C:\\a\\b"), "C:\\a");
  assert.equal(parentOfPath("C:\\a"), "C:\\");
  assert.equal(parentOfPath("C:\\"), null);
  assert.equal(parentOfPath("\\\\server\\share\\a"), "\\\\server\\share");
  assert.equal(parentOfPath("\\\\server\\share"), null);
  assert.equal(parentOfPath(""), null);
});

test("draftPathNeedle: text after the current path filters the listing", () => {
  assert.equal(draftPathNeedle("", "/home/demo"), "");
  assert.equal(draftPathNeedle("/home/demo", "/home/demo"), "");
  assert.equal(draftPathNeedle("/home/demo/work", "/home/demo"), "work");
  assert.equal(draftPathNeedle("/home/demo/work/x", "/home/demo"), "work");
  // Touch flow: typing at the end of the current path without a separator.
  assert.equal(draftPathNeedle("/home/demoait", "/home/demo"), "ait");
  // Relative drafts drill from the listing; absolute paths elsewhere lend their last segment.
  assert.equal(draftPathNeedle("ait", "/home/demo"), "ait");
  assert.equal(draftPathNeedle("sub/dir", "/home/demo"), "sub");
  assert.equal(draftPathNeedle("/tmp/foo", "/home/demo"), "foo");
  // POSIX root and Windows drive root still count as the base.
  assert.equal(draftPathNeedle("/home/demo", "/"), "home");
  assert.equal(draftPathNeedle("C:\\Users\\me", "C:\\"), "Users");
  assert.equal(draftPathNeedle("C:/Users/me/x", "C:\\Users"), "me");
  // Trailing separators mean "no needle yet".
  assert.equal(draftPathNeedle("/home/demo/", "/home/demo"), "");
});

test("isAbsolutePath: locations vs bare filter fragments", () => {
  assert.equal(isAbsolutePath("/tmp"), true);
  assert.equal(isAbsolutePath("~/.pi"), true);
  assert.equal(isAbsolutePath("C:\\Users"), true);
  assert.equal(isAbsolutePath("\\\\server\\share"), true);
  assert.equal(isAbsolutePath("ait"), false);
  assert.equal(isAbsolutePath("sub/dir"), false);
  assert.equal(isAbsolutePath(""), false);
});

test("isPathUnder: base itself or below it, never a lexical sibling", () => {
  assert.equal(isPathUnder("/home/demo/a", "/home/demo"), true);
  assert.equal(isPathUnder("/home/demo", "/home/demo"), true);
  assert.equal(isPathUnder("/home/demoy", "/home/demo"), false);
  assert.equal(isPathUnder("/home/demo", "/"), true);
  assert.equal(isPathUnder("C:\\Users\\me", "C:"), true);
  assert.equal(isPathUnder("D:\\x", "C:"), false);
  assert.equal(isPathUnder("/HOME/Demo", "/home/demo"), true);
  assert.equal(isPathUnder("", "/home"), false);
});

test("withTrailingSeparator: one separator of the path's own kind, never doubled", () => {
  assert.equal(withTrailingSeparator("/a/b"), "/a/b/");
  assert.equal(withTrailingSeparator("/a/b/"), "/a/b/");
  assert.equal(withTrailingSeparator("/"), "/");
  assert.equal(withTrailingSeparator("C:\\a"), "C:\\a\\");
  assert.equal(withTrailingSeparator("C:"), "C:\\");
  assert.equal(withTrailingSeparator("\\\\server\\share"), "\\\\server\\share\\");
  assert.equal(withTrailingSeparator("relative/dir"), "relative/dir/");
  assert.equal(withTrailingSeparator(""), "");
});
