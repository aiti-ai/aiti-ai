import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { outstandingToolCalls } from "./run-in-flight.ts";

function withTranscript(lines, fn) {
  const dir = mkdtempSync(join(tmpdir(), "pi-run-in-flight-"));
  try {
    const file = join(dir, "session.jsonl");
    writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Relative timestamps: a fixed date would age out of the in-flight window and break
// this suite tomorrow.
const NOW = Date.now();
const userEntry = { type: "message", timestamp: new Date(NOW - 20 * 60_000).toISOString(), message: { role: "user", content: "跑发布" } };
const toolCallEntry = {
  type: "message",
  timestamp: new Date(NOW - 10 * 60_000).toISOString(),
  message: {
    role: "assistant",
    stopReason: "toolUse",
    timestamp: NOW - 10 * 60_000,
    content: [{ type: "toolCall", id: "call_123", name: "bash", arguments: { command: "gh run watch" } }],
  },
};
const toolResultEntry = {
  type: "message",
  timestamp: new Date(NOW - 9 * 60_000).toISOString(),
  message: { role: "toolResult", toolCallId: "call_123", toolName: "bash", content: [{ type: "text", text: "done" }] },
};

test("an unfinished assistant tool call is reported as in flight", () => {
  withTranscript([userEntry, toolCallEntry], (file) => {
    assert.deepEqual(outstandingToolCalls(file), [{ id: "call_123", name: "bash", startedAt: NOW - 10 * 60_000 }]);
  });
});

test("a tool result after the call means the tool is no longer in flight", () => {
  withTranscript([userEntry, toolCallEntry, toolResultEntry], (file) => {
    assert.deepEqual(outstandingToolCalls(file), []);
  });
});

test("a finished assistant turn and a user-only tail are idle", () => {
  withTranscript([{ ...toolCallEntry, message: { ...toolCallEntry.message, stopReason: "stop" } }], (file) => {
    assert.deepEqual(outstandingToolCalls(file), []);
  });
  withTranscript([userEntry], (file) => {
    assert.deepEqual(outstandingToolCalls(file), []);
  });
});

test("non-message entries after the tool call (custom/compaction/queue) do not hide it", () => {
  withTranscript([
    userEntry,
    toolCallEntry,
    { type: "custom", customType: "note", data: {} },
    { type: "session_info", name: "release" },
  ], (file) => {
    assert.deepEqual(outstandingToolCalls(file).map((call) => call.id), ["call_123"]);
  });
});

test("multiple tool calls in the newest message are all reported", () => {
  withTranscript([{
    ...toolCallEntry,
    message: {
      ...toolCallEntry.message,
      content: [
        { type: "toolCall", id: "call_a", name: "bash", arguments: {} },
        { type: "toolCall", id: "call_b", name: "read", arguments: {} },
      ],
    },
  }], (file) => {
    assert.deepEqual(outstandingToolCalls(file).map((call) => call.id), ["call_a", "call_b"]);
  });
});

test("a tail window that starts before the newest message still reads it", () => {
  withTranscript([userEntry, { ...userEntry, message: { role: "user", content: "x".repeat(20_000) } }, toolCallEntry], (file) => {
    // The tail window cuts the huge middle message; the newest entry is still complete.
    assert.deepEqual(outstandingToolCalls(file, 4096).map((call) => call.id), ["call_123"]);
  });
});

test("an unparseable newest line (mid-write) is unknown, not busy", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-run-in-flight-"));
  try {
    const file = join(dir, "session.jsonl");
    writeFileSync(file, JSON.stringify(userEntry) + "\n" + JSON.stringify(toolCallEntry) + "\n" + '{"type":"message","message":{"role":"assis');
    assert.deepEqual(outstandingToolCalls(file), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dangling call older than the in-flight window is a leftover, not a live run", () => {
  withTranscript([{ ...toolCallEntry, message: { ...toolCallEntry.message, timestamp: NOW - 3 * 60 * 60_000 } }], (file) => {
    assert.deepEqual(outstandingToolCalls(file), []);
  });
});

test("missing or empty files are idle", () => {
  assert.deepEqual(outstandingToolCalls(undefined), []);
  assert.deepEqual(outstandingToolCalls("/nonexistent/never.jsonl"), []);
});