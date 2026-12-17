/**
 * Session-file header guard: a headerless .jsonl is invisible to pi's discovery, so the fallback
 * prepends one — but only for files nobody is writing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureSessionHeader,
  parseSessionHeaderLine,
  repairSessionHeaders,
  sessionIdFromFileName,
} from "./session-file-header.ts";

const ID = "01a26056-4985-716f-ab5e-fd2bdec6568e";
const MINUTE = 60_000;

const dirs = [];
function workdir() {
  const dir = mkdtempSync(join(tmpdir(), "session-header-"));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A file that is old enough to be considered idle. */
function agedFile(path, body) {
  writeFileSync(path, body);
  const old = (Date.now() - 10 * MINUTE) / 1000;
  utimesSync(path, old, old);
  return path;
}

test("a session header is recognised, a message or title is not", () => {
  assert.deepEqual(parseSessionHeaderLine(JSON.stringify({ type: "session", version: 3, id: ID, cwd: "/tmp" })), { id: ID, cwd: "/tmp" });
  assert.equal(parseSessionHeaderLine(JSON.stringify({ type: "message", id: "x" })), null);
  assert.equal(parseSessionHeaderLine(JSON.stringify({ type: "title", title: "hi" })), null);
  assert.equal(parseSessionHeaderLine("not json"), null);
  assert.equal(parseSessionHeaderLine(JSON.stringify({ type: "session" })), null);
});

test("the session id comes from the file name, and only when it is there", () => {
  assert.equal(sessionIdFromFileName(`/s/2026-12-10T14-23-17-381Z_${ID}.jsonl`), ID);
  assert.equal(sessionIdFromFileName("/s/2026-12-10T14-23-17-381Z.jsonl"), null);
  assert.equal(sessionIdFromFileName("/s/notes.jsonl"), null);
});

test("a file that already starts with a header is left untouched", () => {
  const file = join(workdir(), `2026-12-10T14-23-17-381Z_${ID}.jsonl`);
  const body = `${JSON.stringify({ type: "session", version: 3, id: ID })}\n{"type":"message"}\n`;
  agedFile(file, body);
  const before = statSync(file).mtimeMs;
  assert.equal(ensureSessionHeader(file), "ok");
  assert.equal(readFileSync(file, "utf8"), body);
  assert.equal(statSync(file).mtimeMs, before);
});

test("a headerless file gets one prepended and keeps every original byte", () => {
  const file = join(workdir(), `2026-12-10T14-23-17-381Z_${ID}.jsonl`);
  const body = '{"type":"message","id":"a"}\n{"type":"message","id":"b"}\n';
  agedFile(file, body);
  assert.equal(ensureSessionHeader(file), "repaired");

  const lines = readFileSync(file, "utf8").split("\n");
  const header = parseSessionHeaderLine(lines[0]);
  assert.equal(header?.id, ID);
  assert.match(lines[0], /"type":"session"/);
  // Nothing was dropped: the body follows the header, byte for byte.
  assert.equal(lines.slice(1).join("\n"), body);
});

test("a file written moments ago is left alone (a live writer owns the inode)", () => {
  const file = join(workdir(), `2026-12-10T14-23-17-381Z_${ID}.jsonl`);
  const body = '{"type":"message","id":"a"}\n';
  writeFileSync(file, body);
  assert.equal(ensureSessionHeader(file), "skipped-live");
  assert.equal(readFileSync(file, "utf8"), body);
});

test("the idle window is configurable and the clock is injectable", () => {
  const file = join(workdir(), `2026-12-10T14-23-17-381Z_${ID}.jsonl`);
  const body = '{"type":"message","id":"a"}\n';
  agedFile(file, body); // 10 minutes old
  assert.equal(ensureSessionHeader(file, { minIdleMs: 60 * MINUTE }), "skipped-live");
  assert.equal(ensureSessionHeader(file, { minIdleMs: MINUTE }), "repaired");
});

test("an empty idle file becomes a header-only session", () => {
  const file = join(workdir(), `2026-12-10T14-23-17-381Z_${ID}.jsonl`);
  agedFile(file, "");
  assert.equal(ensureSessionHeader(file), "repaired");
  const lines = readFileSync(file, "utf8").split("\n");
  assert.equal(parseSessionHeaderLine(lines[0])?.id, ID);
  assert.deepEqual(lines.slice(1), [""]);
});

test("the replacement keeps the file mode pi wrote", () => {
  const file = join(workdir(), `2026-12-10T14-23-17-381Z_${ID}.jsonl`);
  agedFile(file, '{"type":"message"}\n');
  chmodSync(file, 0o644);
  assert.equal(ensureSessionHeader(file), "repaired");
  assert.equal(statSync(file).mode & 0o777, 0o644);
});

test("a symlinked session file is left alone", () => {
  const dir = workdir();
  const target = join(dir, "real.jsonl");
  const link = join(dir, `2026-12-10T14-23-17-381Z_${ID}.jsonl`);
  agedFile(target, '{"type":"message"}\n');
  symlinkSync(target, link);
  assert.equal(ensureSessionHeader(link), "skipped-symlink");
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(target, "utf8"), '{"type":"message"}\n');
});

test("no id in the name means nothing to write; a missing file is not an error", () => {
  const file = join(workdir(), "2026-12-10T14-23-17-381Z.jsonl");
  agedFile(file, '{"type":"message"}\n');
  assert.equal(ensureSessionHeader(file), "skipped-unknown-id");
  assert.equal(ensureSessionHeader(join(workdir(), "nope.jsonl")), "missing");
});

test("a directory walk repairs only the headerless, idle files", () => {
  const root = workdir();
  const project = join(root, "--home-wind-workspace-aiti-dev--");
  mkdirSync(project, { recursive: true });
  const ok = join(project, `2026-12-10T10-00-00-000Z_${ID}.jsonl`);
  const brokenIdle = join(project, "2026-12-10T11-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl");
  const brokenLive = join(project, "2026-12-10T12-00-00-000Z_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
  // mkdir via a write in the same directory
  writeFileSync(ok, `${JSON.stringify({ type: "session", version: 3, id: ID })}\n`);
  agedFile(brokenIdle, '{"type":"message"}\n');
  writeFileSync(brokenLive, '{"type":"message"}\n');
  writeFileSync(join(root, "not-a-dir.jsonl"), "");
  // subagent artifact: nested, named session.jsonl — not ours to repair
  const subagent = join(project, "2026-12-10T09-00-00-000Z_99999999-8888-7777-6666-555555555555", "run-0");
  mkdirSync(subagent, { recursive: true });
  agedFile(join(subagent, "session.jsonl"), '{"type":"message"}\n');

  const report = repairSessionHeaders(root);
  assert.deepEqual(report.repaired, [brokenIdle]);
  assert.equal(report.skippedLive, 1);
  assert.deepEqual(report.failed, []);
  assert.match(readFileSync(brokenIdle, "utf8"), /"type":"session"/);
  assert.equal(readFileSync(brokenLive, "utf8"), '{"type":"message"}\n');
});

test("a capped pass continues where the last one stopped instead of rescanning the head", () => {
  const root = workdir();
  const project = join(root, "--p--");
  mkdirSync(project, { recursive: true });
  const names = ["01", "02", "03", "04", "05"].map(
    (n) => `2026-12-10T1${n[1]}-00-00-000Z_${n}${"0".repeat(6)}-1111-2222-3333-444444444444.jsonl`,
  );
  for (const name of names) agedFile(join(project, name), '{"type":"message"}\n');
  const cursorFile = join(root, ".cursor");

  const seen = new Set();
  for (let round = 0; round < 3; round++) {
    const report = repairSessionHeaders(root, { limit: 2, cursorFile });
    for (const file of report.repaired) seen.add(file.split("/").pop());
  }
  // Two files per pass, wrapping: three passes must have covered every file.
  assert.deepEqual([...seen].sort(), [...names].sort());
});

test("the walk is bounded and tolerates a missing root", () => {
  const root = workdir();
  const project = join(root, "--p--");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `2026-12-10T10-00-00-000Z_${ID}.jsonl`), "");
  const report = repairSessionHeaders(root, { limit: 0 });
  assert.equal(report.scanned, 0);
  assert.deepEqual(repairSessionHeaders(join(root, "absent")), { scanned: 0, repaired: [], skippedLive: 0, failed: [] });
});