/**
 * commit-policy pure-core vectors (plan §10.1 row 1): layout matrix, idempotency,
 * satisfaction, require×session quadrants, title sanitization, invalid pattern
 * degrade, rule chain and scope-name encoding. The git-ops runner consistency
 * test re-runs the same vectors against the generated hook module.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMMIT_RULE,
  DEFAULT_COMMIT_PATTERN,
  refFor,
  sanitizeTitle,
  commitTemplateVars,
  expandCommitTemplate,
  renderHeader,
  renderLines,
  renderTrailerLine,
  exampleLines,
  exampleCommitMessage,
  SAMPLE_POLICY_ITEM,
  isSatisfied,
  applyCommitPolicy,
  mergeTrailer,
  validateRule,
  buildRuleChain,
  encodeScopePath,
  scopeSuffix,
  scopeFileCandidates,
  encodeSessionId,
  resolveLayout,
} from "./commit-policy.ts";

const item = (ref, extra = {}) => ({ ref, key: ref.replace(/^#/, ""), title: `title ${ref}`, ...extra });

const rule = (over = {}) => ({ ...DEFAULT_COMMIT_RULE, enabled: true, ...over });

/* ── refs (§3.1 platform-native reference) ── */

test("refFor: numeric keys hash, non-numeric keys bare, refStyle overrides", () => {
  assert.equal(refFor(item("#123")), "#123");
  assert.equal(refFor(item("PROJ-123")), "PROJ-123");
  assert.equal(refFor(item("#123"), "key"), "123");
  assert.equal(refFor(item("PROJ-123"), "hash"), "#PROJ-123");
  assert.equal(refFor({ ref: "#9", key: "" }), "#9");
});

/* ── title sanitization (R6) ── */

test("sanitizeTitle strips control chars, newlines, backticks and truncates", () => {
  assert.equal(sanitizeTitle("fix: a`b"), "fix: a'b");
  assert.equal(sanitizeTitle("line1\nline2\r\nline3"), "line1 line2 line3");
  assert.equal(sanitizeTitle("a\u0000b\u001fc"), "a b c");
  assert.equal(sanitizeTitle("   spaced   out   "), "spaced out");
  const long = "x".repeat(200);
  assert.equal(sanitizeTitle(long).length, 80);
  assert.equal(sanitizeTitle(""), "");
});

test("commitTemplateVars only exposes the whitelist and sanitizes values", () => {
  const vars = commitTemplateVars({ ref: "#1", key: "1", title: "a\nb" });
  assert.equal(vars.title, "a b");
  assert.equal(vars.ref, "#1");
  assert.ok(!("description" in vars));
  assert.ok(!("labels" in vars));
});

test("expandCommitTemplate drops unknown variables", () => {
  assert.equal(expandCommitTemplate("{ref} {title} {nope}", { ref: "#1", title: "t" }), "#1 t ");
});

/* ── layout resolution + header rendering (D2: one line each, all at front) ── */

test("resolveLayout auto: single → inline, multi → lines", () => {
  assert.equal(resolveLayout("auto", 1), "inline");
  assert.equal(resolveLayout("auto", 2), "lines");
  assert.equal(resolveLayout(undefined, 3), "lines");
  assert.equal(resolveLayout("trailer", 1), "trailer");
});

test("renderHeader per layout, 1/2/3 items", () => {
  const r = rule();
  assert.equal(renderHeader([item("#123")], r), "#123");
  assert.equal(renderHeader([item("#123"), item("#456")], r), "#123\n#456");
  assert.equal(renderHeader([item("#123"), item("#456"), item("#789")], r), "#123\n#456\n#789");
  assert.equal(renderHeader([item("#123")], rule({ layout: "inline" })), "#123");
  assert.equal(renderHeader([item("#123"), item("#456")], rule({ layout: "inline" })), "#123 #456");
  assert.equal(renderHeader([item("#123"), item("#456")], rule({ layout: "refs" })), "#123\n#456");
  assert.equal(renderHeader([item("#123")], rule({ layout: "trailer" })), "");
  assert.equal(renderHeader([item("#123")], rule({ template: "{ref} {title}" })), "#123 title #123");
});

test("renderLines applies the template per item", () => {
  const lines = renderLines([item("#123", { title: "a", type: "Bug" }), item("#456", { title: "b" })], rule({ template: "{ref} {type}: {title}" }));
  assert.deepEqual(lines, ["#123 Bug: a", "#456 : b"]);
});

test("renderTrailerLine joins bare refs after the key", () => {
  assert.equal(renderTrailerLine([item("#123"), item("#456")], rule()), "Refs: #123 #456");
  assert.equal(renderTrailerLine([item("#123")], rule({ trailerKey: "Work-Item" })), "Work-Item: #123");
});

/* ── satisfaction (C3) ── */

test("isSatisfied: pattern hit on first line satisfies every layout", () => {
  const r = rule();
  assert.ok(isSatisfied("#123 fix login", r, [item("#123")]));
  assert.ok(isSatisfied("PROJ-9 fix login", r, [item("#123")]));
  assert.ok(!isSatisfied("fix login", r, [item("#123")]));
});

test("isSatisfied: any bound ref token on the first line satisfies", () => {
  const r = rule({ pattern: "" }); // empty → derived default pattern
  assert.ok(isSatisfied("fix #456 please", r, [item("#123"), item("#456")]));
  // #4567 itself matches the default pattern (a valid-looking ref)…
  assert.ok(isSatisfied("fix #4567 please", r, [item("#456")]));
  // …but a non-bounded occurrence satisfies nothing
  assert.ok(!isSatisfied("x#456", r, [item("#456")]));
});

test("isSatisfied trailer: trailing Refs line counts, missing one does not", () => {
  const r = rule({ layout: "trailer" });
  assert.ok(isSatisfied("subject\n\nRefs: #123", r, [item("#123")]));
  assert.ok(!isSatisfied("subject\n\nSigned-off-by: x", r, [item("#123")]));
  assert.ok(isSatisfied("refs inline #123 subject", r, [item("#123")])); // pattern on first line
});

/* ── apply: layouts + idempotency ── */

test("apply inline: single item prefixes the subject", () => {
  const out = applyCommitPolicy({ message: "fix login", rule: rule(), items: [item("#123")], hasSession: true });
  assert.equal(out.message, "#123 fix login");
  assert.ok(out.changed);
  assert.ok(!out.blocked);
});

test("apply lines (auto, multi): block + blank line, original body kept", () => {
  const out = applyCommitPolicy({ message: "fix login\n\nbody", rule: rule(), items: [item("#123"), item("#456")], hasSession: true });
  assert.equal(out.message, "#123\n#456\n\nfix login\n\nbody");
});

test("apply refs layout: bare refs block", () => {
  const out = applyCommitPolicy({ message: "fix login", rule: rule({ layout: "refs" }), items: [item("#123"), item("#456")], hasSession: true });
  assert.equal(out.message, "#123\n#456\n\nfix login");
});

test("apply inline: multi refs share the subject line", () => {
  const out = applyCommitPolicy({ message: "fix login", rule: rule({ layout: "inline" }), items: [item("#123"), item("#456")], hasSession: true });
  assert.equal(out.message, "#123 #456 fix login");
});

test("apply trailer: appends one Refs line; idempotent second pass; merges foreign refs (R34)", () => {
  const r = rule({ layout: "trailer" });
  const first = applyCommitPolicy({ message: "subject\n\nbody", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(first.message, "subject\n\nbody\n\nRefs: #123");
  // C3: already satisfied → untouched, never a second Refs line
  const second = applyCommitPolicy({ message: first.message, rule: r, items: [item("#123"), item("#456")], hasSession: true });
  assert.equal(second.message, first.message);
  assert.ok(!second.changed);
  // A foreign trailer block gets our refs merged in as one line, existing refs first
  const merged = applyCommitPolicy({ message: "subject\n\nRefs: #999", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(merged.message, "subject\n\nRefs: #999 #123");
  assert.ok(!merged.message.includes("\nRefs: #999\nRefs:"));
});

test("apply is idempotent for already-satisfied messages (C3)", () => {
  const r = rule();
  const done = "#123 fix login";
  const out = applyCommitPolicy({ message: done, rule: r, items: [item("#123")], hasSession: true });
  assert.equal(out.message, done);
  assert.ok(!out.changed);
});

test("apply skips merge/squash sources and disables cleanly", () => {
  const r = rule();
  const out = applyCommitPolicy({ message: "Merge branch x", rule: r, items: [item("#123")], source: "merge", hasSession: true });
  assert.equal(out.message, "Merge branch x");
  assert.ok(out.note?.includes("merge"));
  const off = applyCommitPolicy({ message: "fix", rule: rule({ enabled: false }), items: [item("#123")], hasSession: true });
  assert.equal(off.message, "fix");
  assert.ok(!off.changed);
});

/* ── require × hasSession quadrants (D3 + C4) ── */

test("require with session blocks unsatisfiable messages, without session never blocks (C4)", () => {
  const r = rule({ mode: "require" });
  const withSession = applyCommitPolicy({ message: "totally unrelated", rule: r, items: [], hasSession: true });
  assert.ok(withSession.blocked);
  assert.ok(withSession.reason);
  const withoutSession = applyCommitPolicy({ message: "totally unrelated", rule: r, items: [], hasSession: false });
  assert.ok(!withoutSession.blocked);
  assert.ok(!withoutSession.changed);
  assert.ok(withoutSession.note);
  const requireAnywhere = applyCommitPolicy({ message: "x", rule: rule({ mode: "require", requireNeedsSession: false }), items: [], hasSession: false });
  assert.ok(requireAnywhere.blocked);
});

test("require with bound items: injection itself satisfies (ref hit); blocks only when nothing to inject", () => {
  const r = rule({ mode: "require", pattern: "^(feat|fix):" });
  // The injected ref makes the first line satisfied by the ref-token branch (§5.3) —
  // require never blocks its own injection.
  const out = applyCommitPolicy({ message: "refactor login", rule: r, items: [item("#123")], hasSession: true });
  assert.ok(!out.blocked);
  assert.equal(out.message, "#123 refactor login");
  // Nothing bound and nothing matching → require blocks (with session context)
  const empty = applyCommitPolicy({ message: "refactor login", rule: r, items: [], hasSession: true });
  assert.ok(empty.blocked);
  assert.ok(empty.reason);
  const warn = applyCommitPolicy({ message: "refactor login", rule: rule({ mode: "warn", pattern: "^(feat|fix):" }), items: [], hasSession: true });
  assert.ok(!warn.blocked);
  assert.ok(warn.reason);
});

/* ── invalid pattern degrades safely ── */

test("invalid pattern: satisfaction falls back to ref matching, apply still injects", () => {
  const r = rule({ pattern: "([" });
  const out = applyCommitPolicy({ message: "fix login", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(out.message, "#123 fix login");
  assert.ok(!out.blocked);
  assert.ok(!isSatisfied("fix login", r, []));
});

/* ── mergeTrailer internals ── */

test("mergeTrailer keeps existing refs first, appends new ones, single line", () => {
  assert.equal(mergeTrailer("s\n\nRefs: #1 #2\nSigned-off-by: a", "Refs", ["#3", "#2"]), "s\n\nRefs: #1 #2 #3\nSigned-off-by: a");
  assert.equal(mergeTrailer("s", "Refs", []), "s");
  assert.equal(mergeTrailer("s", "Work-Item", ["A-1"]), "s\n\nWork-Item: A-1");
  assert.equal(mergeTrailer("", "Refs", ["#1"]), "Refs: #1");
});

/* ── rule validation ── */

test("validateRule: mode/layout/template/pattern checks", () => {
  assert.ok(validateRule(rule()).ok);
  assert.ok(!validateRule({ ...rule(), mode: "hard" }).ok);
  assert.ok(!validateRule({ ...rule(), layout: "floating" }).ok);
  assert.ok(!validateRule({ ...rule(), template: "{ref} {unknown}" }).ok);
  assert.ok(!validateRule({ ...rule(), pattern: "([" }).ok);
  assert.ok(!validateRule({ ...rule(), pattern: "x".repeat(201) }).ok);
  assert.ok(!validateRule(null).ok);
  assert.ok(validateRule({ ...rule(), pattern: "(.*)*" }).errors.join(" ").includes("backtracking"));
});

/* ── rule chain (§6.1) ── */

test("buildRuleChain: repo first, gated meta second, deepest ancestor third", () => {
  const rules = new Set(["/r", "/home/w/acme-repo", "/home/w"]);
  const chain = buildRuleChain({
    repoKey: "/r",
    sessionCwd: "/home/w/acme-repo",
    hasRule: (s) => rules.has(s),
    isManaged: () => true,
  });
  assert.deepEqual(chain, ["/r", "/home/w/acme-repo", "/home/w"]);
});

test("buildRuleChain: meta tier skipped when the repo is not managed (§6.1 gate)", () => {
  const rules = new Set(["/home/w/acme-repo"]);
  const chain = buildRuleChain({ repoKey: "/upstream/clone", sessionCwd: "/home/w/acme-repo", hasRule: (s) => rules.has(s), isManaged: () => false });
  assert.deepEqual(chain, []); // gated off: neither meta nor its ancestors carry a rule for this repo
  const gated = buildRuleChain({ repoKey: "/r", sessionCwd: "/home/w/acme-repo", hasRule: (s) => rules.has(s) || s === "/r", isManaged: () => false });
  assert.deepEqual(gated, ["/r"]);
});

test("buildRuleChain: repo chain fallback walks up from the repo when no session", () => {
  const rules = new Set(["/a/b"]);
  const chain = buildRuleChain({ repoKey: "/a/b/c", hasRule: (s) => rules.has(s) });
  assert.deepEqual(chain, ["/a/b"]);
});

test("buildRuleChain: empty chain when nothing registered", () => {
  assert.deepEqual(buildRuleChain({ repoKey: "/r", sessionCwd: "/s", hasRule: () => false }), []);
});

/* ── scope file naming ── */

test("encodeScopePath / suffix / candidates / session id", () => {
  assert.equal(encodeScopePath("/home/pi/workspace/acme"), "-home-pi-workspace-acme");
  assert.equal(encodeScopePath("C:\\repos\\x"), "C--repos-x");
  const suffix = scopeSuffix("/a");
  assert.match(suffix, /^[0-9a-f]{8}$/);
  assert.deepEqual(scopeFileCandidates("/a"), ["/a".replace(/\//g, "-") + ".json", `-a-${suffix}.json`.replace("//", "/")]);
  assert.equal(encodeSessionId("4f1f5819-abc"), "4f1f5819-abc");
  assert.equal(encodeSessionId("a/b c"), "a-b-c");
});

test("DEFAULT_COMMIT_RULE matches the plan defaults (D2/D3)", () => {
  assert.equal(DEFAULT_COMMIT_RULE.mode, "warn");
  assert.equal(DEFAULT_COMMIT_RULE.layout, "auto");
  assert.equal(DEFAULT_COMMIT_RULE.template, "{ref}");
  assert.equal(DEFAULT_COMMIT_RULE.pattern, DEFAULT_COMMIT_PATTERN);
  assert.deepEqual(DEFAULT_COMMIT_RULE.skipSources, ["merge", "squash"]);
  assert.equal(DEFAULT_COMMIT_RULE.requireNeedsSession, true);
});

/* ── content exemptions (yunxiao enforcement alignment, plan §2.3) ── */

test("allowAutoCommits (default true): Merge/Revert first lines are exempt — no injection, no block", () => {
  const r = rule({ mode: "require" }); // even require does not block an exempt commit
  const merge = applyCommitPolicy({ message: "Merge branch 'x' into master", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(merge.changed, false);
  assert.equal(merge.blocked, false);
  assert.ok(merge.note?.includes("exempt"));
  const revert = applyCommitPolicy({ message: "Revert \"old change\"", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(revert.changed, false);
  // "Merged" / "Mergeable" (not followed by a space) are NOT exempt
  const notMerge = applyCommitPolicy({ message: "Merged stuff manually", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(notMerge.changed, true); // normal injection applies
});

test("allowAutoCommits=false: Merge/Revert are enforced like any other commit", () => {
  const r = rule({ mode: "require", allowAutoCommits: false });
  const out = applyCommitPolicy({ message: "Merge branch 'x'", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(out.message, "#123 Merge branch 'x'");
  assert.equal(out.changed, true);
  const none = applyCommitPolicy({ message: "Merge branch 'x'", rule: r, items: [], hasSession: true });
  assert.equal(none.blocked, true);
});

test("allowPrefixes: first-line prefix hits are exempt; miss still enforced", () => {
  const r = rule({ mode: "require", allowPrefixes: ["release-", "chore(release)"] });
  const rel = applyCommitPolicy({ message: "release-1.2.3: bump versions", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(rel.changed, false);
  assert.equal(rel.blocked, false);
  const chore = applyCommitPolicy({ message: "chore(release): prepare v2", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(chore.changed, false);
  const miss = applyCommitPolicy({ message: "release notes update", rule: r, items: [item("#123")], hasSession: true });
  assert.equal(miss.message, "#123 release notes update"); // not a prefix hit (space after release)
  assert.equal(miss.changed, true);
});

test("exempted commits stay untouched across passes (idempotent with exemptions)", () => {
  const r = rule({ mode: "require", allowPrefixes: ["release-"] });
  const first = applyCommitPolicy({ message: "release-2.0.0", rule: r, items: [item("#9")], hasSession: true });
  const second = applyCommitPolicy({ message: first.message, rule: r, items: [item("#9")], hasSession: true });
  assert.equal(second.message, first.message);
  assert.equal(second.changed, false);
});

test("validateRule checks the new fields", () => {
  assert.ok(validateRule({ ...rule(), allowPrefixes: ["release-"] }).ok);
  assert.ok(!validateRule({ ...rule(), allowPrefixes: "release-" }).ok);
  assert.ok(!validateRule({ ...rule(), allowPrefixes: ["x".repeat(81)] }).ok);
  assert.ok(!validateRule({ ...rule(), allowAutoCommits: "yes" }).ok);
});

test("yunxiao push-rule regex example matches the shapes we exempt/produce (§2.2 alignment)", () => {
  const yunxiao = /^(#\[?[0-9]+\]?|Merge |Revert |release-)/;
  assert.ok(yunxiao.test("#42 fix login"));
  assert.ok(yunxiao.test("Merge branch 'x'"));
  assert.ok(yunxiao.test("Revert \"abc\""));
  assert.ok(yunxiao.test("release-1.2.3 bump"));
  assert.ok(!yunxiao.test("random commit"));
});

/* ── rule-editor examples (generate example: rule + work item) ── */

test("exampleLines follows the layout: template lines, bare refs, trailer line", () => {
  const r = rule({ template: "[{ref}] {title}" });
  assert.deepEqual(exampleLines(r, [item("#123")]), ["[#123] title #123"]);
  assert.deepEqual(exampleLines(r, [item("#123"), item("#456")]), ["[#123] title #123", "[#456] title #456"]);
  assert.deepEqual(exampleLines(rule({ layout: "refs" }), [item("#123"), item("#456")]), ["#123", "#456"]);
  assert.deepEqual(exampleLines(rule({ layout: "trailer" }), [item("#123"), item("#456")]), ["Refs: #123 #456"]);
  assert.deepEqual(exampleLines(r, []), []);
});

test("exampleCommitMessage mirrors the injection per layout", () => {
  const r = rule({ template: "[{ref}] {title}" });
  // auto with one item = inline: header + subject on one line
  assert.equal(exampleCommitMessage(r, [item("#123")], "fix login"), "[#123] title #123 fix login");
  // multiple items = lines: each header line, blank line, then the subject
  assert.equal(exampleCommitMessage(r, [item("#123"), item("#456")], "fix login"), "[#123] title #123\n[#456] title #456\n\nfix login");
  // refs layout: bare refs at the front
  assert.equal(exampleCommitMessage(rule({ layout: "refs" }), [item("#123"), item("#456")], "fix login"), "#123\n#456\n\nfix login");
  // trailer layout: refs at the bottom
  assert.equal(exampleCommitMessage(rule({ layout: "trailer" }), [item("#123"), item("#456")], "fix login"), "fix login\n\nRefs: #123 #456");
  // no items: the subject alone
  assert.equal(exampleCommitMessage(r, [], "fix login"), "fix login");
  // the placeholder produces the documented #123 example
  assert.equal(exampleCommitMessage(r, [SAMPLE_POLICY_ITEM], "fix login"), "[#123] Sample title fix login");
});
