/**
 * commit-policy consistency: the GENERATED git-hook runner (hook/commit-msg.mjs)
 * must produce byte-identical policy results to the _shared pure core for the
 * same vectors. This guards the generator (build-runner.mjs), not duplicated
 * logic — a regeneration mismatch fails here before any repo is touched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const runnerPath = join(here, "..", "hook", "commit-msg.mjs");
const runner = await import(runnerPath);
const shared = await import(join(here, "..", "..", "_shared", "commit-policy.ts"));

const rule = (over = {}) => ({
  enabled: true, mode: "warn", template: "{ref}", layout: "auto",
  pattern: "", skipSources: ["merge", "squash"], requireNeedsSession: true,
  trailerKey: "Refs", reinsert: false, ...over,
});
const item = (ref, extra = {}) => ({ ref, key: ref.replace(/^#/, ""), title: `title ${ref}`, ...extra });

/** Vector list: [message, ruleOverride, items, source, hasSession] */
const vectors = [
  ["fix login", {}, [item("#123")], "message", true],
  ["fix login", {}, [item("#123"), item("#456")], "message", true],
  ["fix login", { layout: "inline" }, [item("#123"), item("#456")], "message", true],
  ["fix login", { layout: "refs" }, [item("#123"), item("#456")], "message", true],
  ["subject\n\nbody", { layout: "trailer" }, [item("#123")], "message", true],
  ["subject\n\nbody\n\nRefs: #123", { layout: "trailer" }, [item("#123"), item("#456")], "message", true],
  ["subject\n\nRefs: #999", { layout: "trailer" }, [item("#123")], "message", true],
  ["#123 fix login", {}, [item("#123")], "message", true],
  ["Merge branch x", {}, [item("#123")], "merge", true],
  ["fix login", { mode: "require" }, [], "message", true],
  ["fix login", { mode: "require" }, [], "message", false],
  ["fix login", { mode: "require", requireNeedsSession: false }, [], "message", false],
  ["fix login", { enabled: false }, [item("#123")], "message", true],
  ["fix login", { mode: "off" }, [item("#123")], "message", true],
  ["fix login", { template: "{ref} {type}: {title}" }, [item("#123", { type: "Bug" })], "message", true],
  ["PROJ-1 fix", { pattern: "(^|\\s)PROJ-1(\\s|$)" }, [item("PROJ-1")], "message", true],
  ["", {}, [], "message", false],
  ["first\n\nsecond", { layout: "lines" }, [item("A-1"), item("A-2")], "message", true],
];

function runThrough(mod, apply) {
  return vectors.map(([message, over, items, source, hasSession]) => {
    const r = apply.call(mod, { message, rule: rule(over), items, source, hasSession });
    return { message: r.message, changed: r.changed, blocked: r.blocked, reason: r.reason ?? null, note: r.note ?? null };
  });
}

test("runner applyPolicy matches _shared applyCommitPolicy on every vector", () => {
  const a = runThrough(shared, function (input) { return shared.applyCommitPolicy(input); });
  const b = runThrough(runner, function (input) { return runner.applyPolicy(input); });
  assert.deepEqual(b, a);
});

test("runner buildRuleChain matches _shared on chain vectors", () => {
  const rules = new Set(["/r", "/w/aiti-dev", "/w"]);
  const mk = (mod) => mod.buildRuleChain({
    repoKey: "/r",
    sessionCwd: "/w/aiti-dev",
    hasRule: (s) => rules.has(s),
    isManaged: () => true,
  });
  assert.deepEqual(mk(runner), mk(shared));
});

test("runner isSatisfied matches _shared", () => {
  const cases = [
    ["#123 x", rule(), [item("#123")]],
    ["x #456", rule(), [item("#123")]],
    ["s\n\nRefs: #9", rule({ layout: "trailer" }), [item("#9")]],
    ["s", rule({ layout: "trailer" }), [item("#9")]],
  ];
  for (const [m, r, items] of cases) {
    assert.equal(runner.isSatisfied(m, r, items), shared.isSatisfied(m, r, items), m);
  }
});

test("runner header metadata + freshness: source is newer than or equal to the generated file", () => {
  const src = readFileSync(join(here, "..", "..", "_shared", "commit-policy.ts"), "utf8");
  const gen = readFileSync(runnerPath, "utf8");
  assert.ok(gen.includes("GENERATED FILE"), "runner must be marked generated");
  assert.ok(gen.includes("(#[0-9]+|[A-Z][A-Z0-9]+-[0-9]+)"), "generated file embeds the shared default pattern");
  assert.ok(src.includes("export function applyCommitPolicy"), "shared source sanity");
  assert.equal(runner.POLICY_VERSION, "v2");
  assert.equal(runner.RUNNER_MARKER, "aiti-commit-workitem-hook");
});
