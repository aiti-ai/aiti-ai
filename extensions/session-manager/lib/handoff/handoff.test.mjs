/**
 * lib/handoff tests: JSONL shape, deterministic summary, prompt bounds and
 * package retention.
 * Run: node --experimental-strip-types --test lib/handoff/handoff.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { buildHandoffJsonl } = await import("./handoff-jsonl.ts");
const { buildHandoffSummary, HANDOFF_MAX_SUMMARY_CHARS } = await import("./handoff-summary.ts");
const { buildHandoffPrompt } = await import("./handoff-prompt.ts");
const { writeHandoffPackage, sweepHandoffPackages, handoffRoot } = await import("./handoff-package.ts");
const { readHandoffSettings, HANDOFF_FEATURE_IDS, HANDOFF_DEFAULTS } = await import("./handoff-config.ts");

function parsedFixture(overrides = {}) {
  return {
    meta: {
      path: "/x/claude.jsonl",
      id: "src-1",
      cwd: "/tmp/proj",
      created: "2026-01-01T00:00:00Z",
      modified: "2026-01-01T01:00:00Z",
      messageCount: 4,
      firstMessage: "fix the bug",
      lastMessage: "done",
      ...overrides,
    },
    messages: [
      { entryId: "1", role: "user", ts: "2026-01-01T00:00:01Z", text: "fix the bug in src/a.ts" },
      {
        entryId: "2", role: "assistant", ts: "2026-01-01T00:00:02Z", text: "reading it",
        thinking: "need the file first", model: "claude-x",
        tool: { callID: "c1", name: "Read", input: { file_path: "src/a.ts" }, output: "export const a = 1" },
      },
      {
        entryId: "3", role: "assistant", ts: "2026-01-01T00:00:03Z", text: "🛠 Edit(a.ts)",
        tool: { callID: "c2", name: "Edit", input: { file_path: "src/a.ts" }, output: "ok" },
      },
      { entryId: "4", role: "user", ts: "2026-01-01T00:00:04Z", text: "thanks", images: [{ mime: "image/png", dataUrl: "data:image/png;base64,AAA" }] },
    ],
  };
}

const source = { agentId: "claude", sourceSid: "sid-1", sourcePath: "/x/claude.jsonl", generatedAt: "2026-01-02T00:00:00Z" };

test("jsonl: meta first, tool rows separate, fallback text skipped, images degraded", () => {
  const { lines, counts, bytes } = buildHandoffJsonl(parsedFixture(), source);
  const rows = lines.map((l) => JSON.parse(l));
  assert.equal(rows[0].type, "meta");
  assert.equal(rows[0].source.agent, "claude");
  assert.equal(rows[0].cwd, "/tmp/proj");
  assert.ok(bytes > 0);
  assert.equal(counts.tool, 2);
  // The 🛠 fallback row duplicates its tool row and is not written again.
  assert.equal(rows.filter((r) => r.type === "message" && r.text.includes("🛠")).length, 0);
  const imageRow = rows.find((r) => r.imageCount === 1);
  assert.ok(imageRow);
  assert.ok(!JSON.stringify(rows).includes("data:image/png"));
  assert.ok(imageRow.text.includes("1 image(s) omitted"));
  const read = rows.find((r) => r.type === "tool" && r.name === "Read");
  assert.equal(read.input.file_path, "src/a.ts");
  assert.equal(read.output, "export const a = 1");
});

test("jsonl: oversized text is clipped with a marker", () => {
  const parsed = parsedFixture();
  parsed.messages = [{ entryId: "1", role: "user", ts: null, text: "x".repeat(40_000) }];
  const rows = buildHandoffJsonl(parsed, source).lines.map((l) => JSON.parse(l));
  assert.ok(rows[1].text.length < 40_000);
  assert.ok(rows[1].text.includes("[truncated"));
});

test("summary: metadata, latest state, key files, schema and rules stay within budget", () => {
  const jsonl = buildHandoffJsonl(parsedFixture(), source);
  const summary = buildHandoffSummary({
    parsed: parsedFixture(), agentId: "claude", counts: jsonl.counts,
    transcriptPath: "/state/handoff/s1/transcript.jsonl", transcriptLines: jsonl.lines.length, transcriptBytes: jsonl.bytes,
  });
  assert.ok(summary.includes("# Session handoff summary"));
  assert.ok(summary.includes("Source agent: claude"));
  assert.ok(summary.includes("Last user message: thanks"));
  assert.ok(summary.includes("Last tool: Edit"));
  assert.ok(summary.includes("`src/a.ts` (edits 1 / reads 1)"));
  assert.ok(summary.includes("## JSONL schema"));
  assert.ok(summary.includes("## Reading rules"));
  assert.ok(summary.includes("transcript.jsonl"));
  assert.ok(summary.length <= HANDOFF_MAX_SUMMARY_CHARS);
});

test("prompt: carries the summary and the path, never the full record", () => {
  const jsonl = buildHandoffJsonl(parsedFixture(), source);
  const summary = buildHandoffSummary({
    parsed: parsedFixture(), agentId: "claude", counts: jsonl.counts,
    transcriptPath: "/state/handoff/s1/transcript.jsonl", transcriptLines: jsonl.lines.length, transcriptBytes: jsonl.bytes,
  });
  const prompt = buildHandoffPrompt({
    summary, summaryPath: "/state/handoff/s1/summary.md",
    transcriptPath: "/state/handoff/s1/transcript.jsonl", tail: "``` inside the tail",
  });
  assert.ok(prompt.includes(summary.trim()));
  assert.ok(prompt.includes("/state/handoff/s1/transcript.jsonl"));
  assert.ok(prompt.includes("/state/handoff/s1/summary.md"));
  assert.ok(prompt.includes("Bounded recent excerpt"));
  assert.ok(!prompt.includes('"type":"tool"'));
  // The tail's own backticks cannot close the fence.
  assert.ok(prompt.includes("````text"));
});

test("config: feature values override defaults, invalid values fall back", () => {
  assert.deepEqual(readHandoffSettings(), HANDOFF_DEFAULTS);
  const values = new Map([[HANDOFF_FEATURE_IDS.maxMb, "10"], [HANDOFF_FEATURE_IDS.tailChars, "0"]]);
  assert.deepEqual(readHandoffSettings((id) => values.get(id)), { maxBytes: 10 * 1024 * 1024, tailChars: 0 });
  const invalid = readHandoffSettings((id) => (id === HANDOFF_FEATURE_IDS.maxMb ? "nope" : "-5"));
  assert.equal(invalid.maxBytes, HANDOFF_DEFAULTS.maxBytes);
  assert.equal(invalid.tailChars, 0); // clamped to the minimum, not the fallback
});

test("package: writes 0600 files and sweeps the oldest packages over the cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-handoff-"));
  try {
    const stateDir = join(dir, "state");
    const root = handoffRoot(stateDir);
    // Two old packages, 4 KB each, well past the freshness window.
    for (const name of ["old-a", "old-b"]) {
      const packageDir = join(root, name);
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, "transcript.jsonl"), "x".repeat(4096));
      const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
      utimesSync(packageDir, twoHoursAgo, twoHoursAgo);
    }
    const result = writeHandoffPackage({
      stateDir, sessionId: "fresh-session", parsed: parsedFixture(), agentId: "claude", sourceSid: "sid-1",
      maxBytes: 5000, tailChars: 1000,
    });
    assert.ok(existsSync(result.summaryPath));
    assert.ok(existsSync(result.transcriptPath));
    assert.equal(statSync(result.transcriptPath).mode & 0o777, 0o600);
    assert.equal(statSync(result.dir).mode & 0o777, 0o700);
    assert.ok(result.removedPackages >= 1);
    assert.ok(existsSync(result.dir));
    const total = ["old-a", "old-b"].filter((n) => existsSync(join(root, n))).length;
    assert.ok(total <= 1);
    assert.ok(readFileSync(result.summaryPath, "utf8").includes("Session handoff summary"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweep: a freshly written package is never removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-handoff-"));
  try {
    const root = join(dir, "handoff");
    const fresh = join(root, "fresh");
    mkdirSync(fresh, { recursive: true });
    writeFileSync(join(fresh, "transcript.jsonl"), "x".repeat(4096));
    const removed = sweepHandoffPackages({ root, maxBytes: 10, protectDirs: [fresh] });
    assert.equal(removed, 0);
    assert.ok(existsSync(fresh));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweep: a package still referenced by a live import survives even when old", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-handoff-"));
  try {
    const root = join(dir, "handoff");
    const inUse = join(root, "in-use");
    const orphan = join(root, "orphan");
    for (const packageDir of [inUse, orphan]) {
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, "transcript.jsonl"), "x".repeat(4096));
      const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
      utimesSync(packageDir, twoHoursAgo, twoHoursAgo);
    }
    const removed = sweepHandoffPackages({ root, maxBytes: 10, protectDirs: [inUse] });
    assert.equal(removed, 1);
    assert.ok(existsSync(inUse));
    assert.ok(!existsSync(orphan));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
