import assert from "node:assert/strict";
import test from "node:test";
import {
  parseElapsedSeconds,
  parseProcBtime,
  parseProcStarttime,
  parsePsProcessLine,
  parseVmRssBytes,
  parseWindowsProcessJson,
  readProcessInfo,
} from "./process-info.ts";

test("parseProcStarttime reads field 22 after the command name", () => {
  const rest = ["S", ...Array.from({ length: 18 }, () => "0"), "12345", "0", "0"];
  const stat = `999 (node (worker)) ${rest.join(" ")}`;
  assert.equal(parseProcStarttime(stat), 12345);
});

test("parseProcStarttime tolerates a malformed line", () => {
  assert.equal(parseProcStarttime(""), undefined);
  assert.equal(parseProcStarttime("1 (a) S"), undefined);
});

test("parseProcBtime", () => {
  assert.equal(parseProcBtime("cpu 1 2 3\nbtime 1700000000\n"), 1700000000);
  assert.equal(parseProcBtime("cpu 1 2 3\n"), undefined);
});

test("parseVmRssBytes converts kB to bytes", () => {
  assert.equal(parseVmRssBytes("Name:\tnode\nVmRSS:\t  412345 kB\n"), 412345 * 1024);
  assert.equal(parseVmRssBytes("Name:\tnode\n"), undefined);
});

test("parseElapsedSeconds accepts all ps etime shapes", () => {
  assert.equal(parseElapsedSeconds("05:09"), 5 * 60 + 9);
  assert.equal(parseElapsedSeconds("02:05:09"), 2 * 3600 + 5 * 60 + 9);
  assert.equal(parseElapsedSeconds("3-02:05:09"), 3 * 86400 + 2 * 3600 + 5 * 60 + 9);
  assert.equal(parseElapsedSeconds("garbage"), undefined);
});

test("parsePsProcessLine derives start time from etime and rss", () => {
  const before = Date.now();
  const info = parsePsProcessLine("2-00:00:00  98765\n");
  const after = Date.now();
  assert.ok(info);
  assert.equal(info.rssBytes, 98765 * 1024);
  const expected = 2 * 86400 * 1000;
  assert.ok(info.startedAt >= before - expected - 1000);
  assert.ok(info.startedAt <= after - expected + 1000);
});

test("parseWindowsProcessJson accepts ISO and /Date(ms)/", () => {
  const iso = parseWindowsProcessJson(JSON.stringify({
    CreationDate: "2026-12-09T10:30:12.123+08:00",
    WorkingSetSize: 432123904,
  }));
  assert.ok(iso);
  assert.equal(iso.rssBytes, 432123904);
  assert.equal(iso.startedAt, Date.parse("2026-12-09T10:30:12.123+08:00"));

  const wrapped = parseWindowsProcessJson(JSON.stringify({
    CreationDate: "/Date(1765000000000)/",
    WorkingSetSize: "1024",
  }));
  assert.deepEqual(wrapped, { startedAt: 1765000000000, rssBytes: 1024 });
});

test("parseWindowsProcessJson handles empty and null output", () => {
  assert.equal(parseWindowsProcessJson(""), undefined);
  assert.equal(parseWindowsProcessJson("null"), undefined);
  assert.equal(parseWindowsProcessJson('{"CreationDate":null,"WorkingSetSize":0}'), undefined);
});

test("readProcessInfo returns this process's start time and RSS", async () => {
  const info = await readProcessInfo(process.pid);
  assert.ok(info);
  assert.ok(info.startedAt > 0);
  assert.ok(info.startedAt <= Date.now());
  assert.ok(info.rssBytes > 0);
});

test("readProcessInfo rejects invalid pids without spawning", async () => {
  assert.equal(await readProcessInfo(0), undefined);
  assert.equal(await readProcessInfo(-1), undefined);
  assert.equal(await readProcessInfo(1.5), undefined);
});
