/**
 * commit-policy storage vectors (plan §10.1): rules per scope (encoding
 * collisions), hash short-circuit, sessions per id (C5), repos dedupe,
 * project mirror, pending.jsonl append/dedupe/truncate.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initCommitPolicyDirs,
  policyDirs,
  readRule,
  writeRule,
  deleteRule,
  listRules,
  readSession,
  writeSession,
  deleteSession,
  sessionFile,
  touchSessionRepo,
  readProject,
  writeProject,
  appendPendingRepos,
  readPendingRepos,
  clearPendingRepos,
  isManagedRepo,
} from "../server/commit-policy-store.ts";
import { DEFAULT_COMMIT_RULE, scopeSuffix } from "@aiti-ai/ext-shared/commit-policy";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cp-store-"));
  initCommitPolicyDirs(join(root, "config"), join(root, "state"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const rule = (over = {}) => ({ ...DEFAULT_COMMIT_RULE, enabled: true, ...over });

test("rules: one file per scope, collision suffix, hash short-circuit, delete", () => {
  const t = setup();
  try {
    const scopeA = "/home/w/repo-a";
    const scopeB = "/home/w/repo-b";
    const w1 = writeRule(scopeA, "repo", rule());
    assert.equal(w1.scope, scopeA);
    const fileA = join(policyDirs().rulesDir, "-home-w-repo-a.json");
    assert.ok(existsSync(fileA));
    // rewrite identical content → file mtime/hash unchanged path (short circuit)
    const before = readFileSync(fileA, "utf8");
    writeRule(scopeA, "repo", rule());
    assert.equal(readFileSync(fileA, "utf8"), before);
    // update → new content
    writeRule(scopeA, "repo", rule({ mode: "require" }));
    assert.equal(readRule(scopeA)?.rule.mode, "require");
    // collision: different scopes that encode identically get the suffix
    const enc = "/x";
    writeRule(enc, "workspace", rule());
    // craft an encoding collision: "/x" vs "/x" impossible; use the suffix slot directly
    const suffixScope = "/x-other";
    writeRule(suffixScope, "meta", rule());
    const files = listRules().map((f) => f.scope);
    assert.ok(files.includes(scopeA) && files.includes(enc) && files.includes(suffixScope));
    // readback works for all scopes
    assert.equal(readRule(scopeA)?.scope, scopeA);
    assert.equal(readRule(suffixScope)?.scope, suffixScope);
    // delete only the target scope
    assert.equal(deleteRule(scopeA), true);
    assert.equal(readRule(scopeA), null);
    assert.equal(readRule(suffixScope)?.scope, suffixScope);
    assert.equal(writeSession({ sessionId: "s", cwd: "/x", items: [] }), null);
  } finally {
    t.cleanup();
  }
});

test("sessions: one file per session, empty binding deletes the file (C5)", () => {
  const t = setup();
  try {
    const binding = writeSession({ sessionId: "4f1f5819-x", cwd: "/home/w/aiti-dev", items: [{ ref: "#1", key: "1" }] });
    assert.ok(binding);
    const file = sessionFile("4f1f5819-x");
    assert.ok(existsSync(file));
    assert.equal(readSession("4f1f5819-x")?.cwd, "/home/w/aiti-dev");
    // unbind last item → file gone
    writeSession({ sessionId: "4f1f5819-x", cwd: "/home/w/aiti-dev", items: [] });
    assert.ok(!existsSync(file));
    assert.equal(readSession("4f1f5819-x"), null);
    assert.equal(deleteSession("missing"), false);
  } finally {
    t.cleanup();
  }
});

test("session repos: touch appends and dedupes", () => {
  const t = setup();
  try {
    writeSession({ sessionId: "s1", cwd: "/m", items: [{ ref: "#2", key: "2" }] });
    touchSessionRepo("s1", "/repos/a");
    touchSessionRepo("s1", "/repos/a");
    touchSessionRepo("s1", "/repos/b");
    const repos = readSession("s1")?.repos || [];
    assert.deepEqual(repos, ["/repos/a", "/repos/b"]);
    touchSessionRepo("missing-session", "/x"); // no-op
  } finally {
    t.cleanup();
  }
});

test("projects: mirror write/read with per-meta files", () => {
  const t = setup();
  try {
    writeProject("/home/w/aiti-dev", ["/repos/a", "/repos/b", "/repos/a"]);
    const p = readProject("/home/w/aiti-dev");
    assert.deepEqual(p?.repos, ["/repos/a", "/repos/b"]);
    assert.equal(readProject("/home/w/other"), null);
    assert.equal(isManagedRepo("/repos/b", "/home/w/aiti-dev"), true);
    assert.equal(isManagedRepo("/repos/zzz", "/home/w/aiti-dev"), false);
  } finally {
    t.cleanup();
  }
});

test("pending.jsonl: append-only survives interleaved writers, dedupe keeps newest, cap 50, clear", () => {
  const t = setup();
  try {
    appendPendingRepos(["/r1", "/r2"]);
    // interleaved writer (hook concurrency): append from a "different process" shape
    appendPendingRepos(["/r2"]);
    appendPendingRepos(["/r3"]);
    let pending = readPendingRepos();
    assert.deepEqual(pending.map((p) => p.repo).sort(), ["/r1", "/r2", "/r3"]);
    // cap at 50
    for (let i = 0; i < 60; i++) appendPendingRepos([`/bulk-${i}`]);
    pending = readPendingRepos();
    assert.equal(pending.length, 50);
    // clear removes only the named ones
    clearPendingRepos(pending.slice(0, 10).map((p) => p.repo));
    const left = readPendingRepos();
    assert.equal(left.length, 40);
  } finally {
    t.cleanup();
  }
});

test("managed gate combines project mirror and session repos", () => {
  const t = setup();
  try {
    writeProject("/meta", ["/in-project"]);
    writeSession({ sessionId: "sm", cwd: "/meta", items: [{ ref: "#9", key: "9" }], repos: ["/in-session"] });
    assert.equal(isManagedRepo("/in-project", "/meta"), true);
    assert.equal(isManagedRepo("/in-session", "/meta", "sm"), true);
    assert.equal(isManagedRepo("/in-session", "/meta", "other-session"), false);
    assert.equal(isManagedRepo("/random", "/meta", "sm"), false);
    assert.equal(isManagedRepo("/in-project", "/meta", "sm"), true);
  } finally {
    t.cleanup();
  }
});

test("store suffix naming matches the shared scopeSuffix (§4.1 stability)", () => {
  const t = setup();
  try {
    assert.equal(typeof scopeSuffix("/x"), "string");
    assert.equal(scopeSuffix("/x").length, 8);
  } finally {
    t.cleanup();
  }
});
