import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { referenceTitle, sessionCatalogue, sessionReferenceToken } from "./server/session-reference.mjs";

// The host reads tokens with /\[([^\]\r\n]*)\]\(#session:<uuid>\)/, so the link text must stay
// on one line and must not carry brackets — a `]` would end the token early and it would never
// expand into the quoted transcript at send time.

test("referenceTitle flattens whitespace and drops brackets", () => {
  assert.equal(referenceTitle("  Fix   the\n sidebar  ", "id-1"), "Fix the sidebar");
  assert.equal(referenceTitle("[draft] plan", "id-1"), " draft  plan");
  assert.equal(referenceTitle("", "12345678-aaaa-bbbb-cccc-1234567890ab"), "12345678");
  assert.equal(referenceTitle("   ", "abcdefgh"), "abcdefgh");
});

test("sessionReferenceToken writes the compact token the host expands", () => {
  assert.equal(
    sessionReferenceToken("9f2f0d1a-1111-2222-3333-444455556666", "Upstream merge notes"),
    "[Upstream merge notes](#session:9f2f0d1a-1111-2222-3333-444455556666)",
  );
});

test("sessionReferenceToken avoids brackets and line breaks inside the link text", () => {
  const token = sessionReferenceToken("id-1", "line one\nline ] two");
  assert.equal(token, "[line one line   two](#session:id-1)");
  assert.match(token, /^\[[^\]\r\n]*\]\(#session:[^)]+\)$/);
});

test("sessionCatalogue ranks the composer's project first, then newest", async () => {
  const sessions = [
    { id: "a", cwd: "/w/other", firstMessage: "older other", modified: "2026-11-01T00:00:00.000Z", messageCount: 2 },
    { id: "b", cwd: "/w/mine", firstMessage: "newer mine", modified: "2026-11-03T00:00:00.000Z", messageCount: 5 },
    { id: "c", cwd: "/w/mine", firstMessage: "older mine", modified: "2026-11-02T00:00:00.000Z", messageCount: 1 },
    { id: "d", cwd: "/w/other", firstMessage: "newest other", modified: "2026-11-04T00:00:00.000Z", messageCount: 3 },
  ];
  const rows = await sessionCatalogue({ listSessions: async () => sessions }, "", "/w/mine");
  assert.deepEqual(rows.map((r) => r.id), ["b", "c", "d", "a"]);
  assert.equal(rows[0].title, "newer mine");
  assert.equal(rows[0].messageCount, 5);
});

test("sessionCatalogue filters by title and project basename", async () => {
  const sessions = [
    { id: "a", cwd: "/w/mine", firstMessage: "sidebar rework", modified: "2026-11-01T00:00:00.000Z" },
    { id: "b", cwd: "/w/mine", firstMessage: "proxy settings", modified: "2026-11-02T00:00:00.000Z" },
    { id: "c", cwd: "/w/other-project", firstMessage: "sidebar note", modified: "2026-11-03T00:00:00.000Z" },
  ];
  const byTitle = await sessionCatalogue({ listSessions: async () => sessions }, "SIDEBAR", "/w/mine");
  // The composer's own project ranks first: `a` before the other project's `c`.
  assert.deepEqual(byTitle.map((r) => r.id), ["a", "c"]);
  const byProject = await sessionCatalogue({ listSessions: async () => sessions }, "other-project", "/w/mine");
  assert.deepEqual(byProject.map((r) => r.id), ["c"]);
  assert.equal(byProject[0].title, "sidebar note");
});

test("sessionCatalogue caps the picker at 20 rows", async () => {
  const sessions = Array.from({ length: 30 }, (_, i) => ({
    id: `id-${i}`,
    cwd: "/w/mine",
    firstMessage: `session ${i}`,
    modified: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
  }));
  const rows = await sessionCatalogue({ listSessions: async () => sessions }, "", "/w/mine");
  assert.equal(rows.length, 20);
});

test("sessionCatalogue survives an unavailable catalogue", async () => {
  assert.deepEqual(await sessionCatalogue({ listSessions: async () => { throw new Error("offline"); } }, "", ""), []);
  assert.deepEqual(await sessionCatalogue({ listSessions: async () => null }, "", ""), []);
  assert.deepEqual(await sessionCatalogue({ listSessions: async () => [{ id: 1 }, null, "x"] }, "", ""), []);
});

// Wiring watchdog: the upstream 0.19.0 merge dropped the composer's `#` entry point once
// (the picker API and the host expander survived as orphans). These assertions watch the
// client wiring itself — if a future merge locks the picker out again, this goes red.

const logicSource = await readFile(new URL("./client/src/logic.ts", import.meta.url), "utf8");

test("# picker is wired into the composer suggest pipeline", () => {
  assert.match(logicSource, /import \{ sessionReferenceToken \} from "\.\.\/\.\.\/server\/session-reference\.mjs"/);
  // sugWordAt recognizes a `#` token at line start / after whitespace.
  assert.match(logicSource, /kind: "session", word: query/);
  // The trigger branch fetches the extension's catalogue endpoint.
  assert.match(logicSource, /api\/extensions\/aiti-ai-input\/sessions/);
  // Applying a session candidate inserts the token.
  assert.match(logicSource, /function sugApplySession\(it\)/);
  assert.match(logicSource, /sessionReferenceToken\(it\.id, it\.name\)/);
});

test("# picker keeps the host's reference limits", () => {
  assert.match(logicSource, /MAX_SESSION_REFERENCES = 8/);
  assert.match(logicSource, /value\.includes\(`\]\(#session:\$\{it\.id\}\)`\)/);
  assert.match(logicSource, /used >= MAX_SESSION_REFERENCES/);
});
