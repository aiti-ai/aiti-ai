import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_NAME_DEFAULT,
  DESKTOP_NAME_MAX,
  desktopNameFileIn,
  normalizeDesktopName,
  readDesktopName,
  withDesktopName,
  writeDesktopName,
} from "../src/desktop-name.mjs";

test("normalize: trimmed, collapsed, capped; empty means the default", () => {
  assert.equal(normalizeDesktopName("  wind   pc  "), "wind pc");
  assert.equal(normalizeDesktopName(""), DESKTOP_NAME_DEFAULT);
  assert.equal(normalizeDesktopName(null), DESKTOP_NAME_DEFAULT);
  assert.equal(normalizeDesktopName("x".repeat(100)).length, DESKTOP_NAME_MAX);
});

test("read/write roundtrip; a junk file falls back instead of throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-name-"));
  const file = desktopNameFileIn(dir);
  assert.equal(readDesktopName(file), DESKTOP_NAME_DEFAULT, "missing file = default");
  assert.equal(writeDesktopName(file, "wind-pc"), "wind-pc");
  assert.equal(readDesktopName(file), "wind-pc");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).name, "wind-pc");
  writeFileSync(file, "not json");
  assert.equal(readDesktopName(file), DESKTOP_NAME_DEFAULT);
});

test("withDesktopName only touches loopback URLs and keeps existing params", () => {
  for (const url of ["http://127.0.0.1:30142/dev/", "http://localhost:30141/", "http://[::1]:30141/"]) {
    assert.match(withDesktopName(url, "wind-pc"), /aiti-desktop-name=wind-pc/, url);
  }
  assert.equal(withDesktopName("https://pi.example.com:8443/dev/", "wind-pc"), "https://pi.example.com:8443/dev/");
  const kept = withDesktopName("http://127.0.0.1:30142/?pair=1", "wind-pc");
  assert.match(kept, /pair=1/);
  assert.match(kept, /aiti-desktop-name=wind-pc/);
  assert.equal(withDesktopName("not a url", "wind-pc"), "not a url");
});
