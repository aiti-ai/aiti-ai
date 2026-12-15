/**
 * badge-format.ts tests — the hosting panel's compact strings.
 *
 * The panel shows an agent's start time, uptime, memory and its important directories as
 * one-line chips. These are display rules with real edge cases: a Windows install path
 * arrives with backslashes, a directory may be reported with a trailing separator, an
 * untranslated kind must not leak its key name into the UI, and a start older than a day
 * has to say which day it was. The panel's height cap is pinned too: it must grow with the
 * content and only clamp to the viewport when the content cannot fit.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-agent-badge/client/src/badge-format.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { dirKindLabel, fmtBytes, fmtDuration, lastSegment, panelMaxHeight, startClock } = await import("./badge-format.ts");

test("fmtDuration picks one unit pair and never shows a trailing zero tail", () => {
  assert.equal(fmtDuration(0), "0s");
  assert.equal(fmtDuration(9_400), "9s");
  assert.equal(fmtDuration(5 * 60_000), "5m");
  assert.equal(fmtDuration(2 * 3_600_000 + 5 * 60_000), "2h 5m");
  assert.equal(fmtDuration(3 * 86_400_000 + 4 * 3_600_000 + 59 * 60_000), "3d 4h");
  // A clock skew (start in the future) must not render a negative uptime.
  assert.equal(fmtDuration(-5_000), "0s");
});

test("fmtBytes keeps one decimal in GB and never reports an empty file as 0 MB", () => {
  assert.equal(fmtBytes(0), "1 MB");
  assert.equal(fmtBytes(512 * 1024), "1 MB");
  assert.equal(fmtBytes(120 * 1024 * 1024), "120 MB");
  assert.equal(fmtBytes(1.47 * 1024 ** 3), "1.5 GB");
  assert.equal(fmtBytes(2 * 1024 ** 3), "2.0 GB");
});

test("lastSegment reads both separators and ignores a trailing one", () => {
  assert.equal(lastSegment("/home/me/.qoder-cn"), ".qoder-cn");
  assert.equal(lastSegment("/home/me/.qoder-cn/"), ".qoder-cn");
  // A Windows install path (the badge shows it verbatim on Windows).
  assert.equal(lastSegment("C:\\Users\\me\\AppData\\Local\\Programs\\qoder"), "qoder");
  assert.equal(lastSegment("C:\\Users\\me\\AppData\\Local\\Programs\\qoder\\\\"), "qoder");
  // A drive root has no trailing segment to find; the path itself is the best available label.
  assert.equal(lastSegment("C:\\"), "C:");
  assert.equal(lastSegment("/"), "/");
});

test("dirKindLabel translates a known kind and falls back to the raw kind otherwise", () => {
  const known = (key) => (key === "badge.dir.install" ? "Install directory" : key);
  assert.equal(dirKindLabel("install", known), "Install directory");
  // A host whose dictionary predates the key must not show `badge.dir.logs` in the chip.
  assert.equal(dirKindLabel("logs", known), "logs");
  assert.equal(dirKindLabel("config", () => ""), "config");
});

test("startClock shows the time of day today and the date for an older start", () => {
  const startedAt = new Date(2026, 11, 9, 10, 30).getTime();
  const today = startClock(startedAt, startedAt + 3 * 3_600_000);
  assert.match(today, /\d{2}:\d{2}/);
  assert.doesNotMatch(today.replace(/:\d{2}/, ""), /[\/-]\d{1,2}/, "no date part within the first day");

  const older = startClock(startedAt, startedAt + 3 * 86_400_000);
  assert.match(older, /\d{2}[\/-]\d{2}/, "a start days ago carries its date");
  assert.match(older, /\d{2}:\d{2}/);
});

test("panelMaxHeight grows with the content and only clamps to the viewport when needed", () => {
  // Not measured yet: the panel keeps its static fallback cap.
  assert.equal(panelMaxHeight(0, 900), null);
  // Content fits: the cap is the content height itself, so no scrollbar appears.
  assert.equal(panelMaxHeight(805, 900), 805);
  // Content taller than the viewport: clamp to the viewport minus margins.
  assert.equal(panelMaxHeight(1200, 900), 876);
  // A tiny viewport never collapses the panel below its usable floor.
  assert.equal(panelMaxHeight(1200, 200), 240);
  // Custom margins are honored (mobile sheets use their own inset).
  assert.equal(panelMaxHeight(1200, 900, 0), 900);
});