/**
 * aiti-quickstart · quickstart-logic pure-logic unit tests + manifest/client consistency
 * + full i18n key coverage.
 *
 * Run: node --experimental-strip-types --test pi-web-ext/aiti-quickstart/client/src/quickstart-logic.test.mjs
 *
 * Stub: localStorage (in-memory Map) — installed before any import (same pattern as app-registry.test.mjs).
 * Consistency assertions stop drift: manifest static entries ↔ client registered entries share one
 * source (WIDGET_METAS) ↔ icon/protocol/doc keys.
 * v2 [URL rule]: cwd never enters the URL — the resolveQuickstartCwd source chain is tab/session/recent/home.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { buildShortcutRows } from "./quickstart-logic.ts";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, dirname } from "node:path";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const srcDir = dirname(fileURLToPath(import.meta.url)); // client/src
const extRoot = resolve(srcDir, "..", ".."); // pi-web-ext/aiti-quickstart

const logic = await import("./quickstart-logic.ts");
const manifest = (await import(pathToFileURL(resolve(extRoot, "index.ts")).href)).default;
const pkg = JSON.parse(readFileSync(resolve(extRoot, "package.json"), "utf8"));

/* ── widget metadata ── */

test("WIDGET_METAS: 4 cards, layout matches the plan, sizes inside the host's clamp", () => {
  assert.deepEqual(logic.WIDGET_METAS.map((m) => m.id), ["guide", "shortcuts", "streaming", "examples"]);
  const byId = new Map(logic.WIDGET_METAS.map((m) => [m.id, m]));
  // guide p=-1 + h=1: takes row 1 ahead of builtin:recent (p0) — sharing p0 with a later
  // registration used to push it to rows 2/3; three stacked rows overflowed the top region
  // and clipped the shortcuts card.
  // shortcuts w8 (same full width as guide); areas open in both regions (⚙ can move it across top/bottom)
  // streaming p15: the "while it runs" concept card (icons mirror the host streaming button row; the card is the legend)
  const BOTH = ["top", "bottom"];
  assert.deepEqual(byId.get("guide"), { id: "guide", areas: BOTH, defaultArea: "top", w: 8, h: 1, minH: 168, priority: -1 });
  assert.deepEqual(byId.get("shortcuts"), { id: "shortcuts", areas: BOTH, defaultArea: "top", w: 8, h: 1, minH: 98, priority: 10 });
  assert.deepEqual(byId.get("streaming"), { id: "streaming", areas: BOTH, defaultArea: "top", w: 8, h: 1, minH: 120, priority: 15 });
  assert.deepEqual(byId.get("examples"), { id: "examples", areas: BOTH, defaultArea: "bottom", w: 8, h: 1, minH: 104, priority: 20 });
  for (const m of logic.WIDGET_METAS) {
    assert.ok(m.w >= 1 && m.w <= 8, `w out of range: ${m.id}`);
    assert.ok(m.h >= 1 && m.h <= 3, `h out of range: ${m.id}`);
    assert.ok(m.areas.includes(m.defaultArea), `defaultArea must be inside areas: ${m.id}`);
  }
});

test("RUNTIME_ROWS: 5 rows (fork / side chat / steer / follow-up / continue), descKey paired", () => {
  assert.deepEqual(logic.RUNTIME_ROWS.map((r) => r.key), ["qs.rt.fork", "qs.rt.sideChat", "qs.rt.steer", "qs.rt.followUp", "qs.rt.continue"]);
  for (const r of logic.RUNTIME_ROWS) {
    assert.ok(r.descKey === `${r.key}Desc`, `descKey naming convention: ${r.key}`);
    assert.ok(r.key && r.descKey);
  }
});

test("WIDGET_TITLE_KEYS covers every widget id", () => {
  for (const m of logic.WIDGET_METAS) assert.ok(logic.WIDGET_TITLE_KEYS[m.id], `missing title key: ${m.id}`);
});

/* ── v2: parseGitUrl (clone source parsing, arg-array safe) ── */

test("parseGitUrl: https .git with #branch", () => {
  const p = logic.parseGitUrl("https://github.com/acme/repo.git#dev");
  assert.ok(p);
  assert.equal(p.ref, "https://github.com/acme/repo.git");
  assert.equal(p.branch, "dev");
  assert.equal(p.name, "repo");
  assert.equal(p.local, false);
});

test("parseGitUrl: https github/gitlab without .git (no branch)", () => {
  const p = logic.parseGitUrl("https://github.com/acme/my.repo");
  assert.ok(p);
  assert.equal(p.ref, "https://github.com/acme/my.repo");
  assert.equal(p.branch, undefined);
  assert.equal(p.name, "my.repo");
});

test("parseGitUrl: git@ scp form", () => {
  const p = logic.parseGitUrl("git@github.com:acme/repo.git");
  assert.ok(p);
  assert.equal(p.ref, "git@github.com:acme/repo.git");
  assert.equal(p.name, "repo");
  assert.equal(p.local, false);
});

test("parseGitUrl: git: prefix with #branch", () => {
  const p = logic.parseGitUrl("git:https://example.com/x/repo.git#main");
  assert.ok(p);
  assert.equal(p.ref, "https://example.com/x/repo.git");
  assert.equal(p.branch, "main");
});

test("parseGitUrl: local absolute path / ~ / drive letter (LAN friendly)", () => {
  const p = logic.parseGitUrl("/home/pi/proj");
  assert.ok(p);
  assert.equal(p.ref, "/home/pi/proj");
  assert.equal(p.name, "proj");
  assert.equal(p.branch, undefined);
  assert.equal(p.local, true);
  assert.equal(logic.parseGitUrl("~/work/proj")?.local, true);
  assert.equal(logic.parseGitUrl("~/work/proj")?.name, "proj");
  assert.equal(logic.parseGitUrl("D:\\repos\\proj")?.local, true);
});

test("parseGitUrl: rejects invalid input (empty / unrecognized / option injection / control chars / bad branch)", () => {
  assert.equal(logic.parseGitUrl(""), null);
  assert.equal(logic.parseGitUrl("   "), null);
  assert.equal(logic.parseGitUrl("not a url"), null);
  assert.equal(logic.parseGitUrl("ftp://x/repo.git"), null); // not https / git@ / git: / local
  assert.equal(logic.parseGitUrl("-evil.git"), null);
  assert.equal(logic.parseGitUrl("git:--upload-pack=x"), null);
  assert.equal(logic.parseGitUrl("https://github.com/a/repo.git#-bad"), null);
  assert.equal(logic.parseGitUrl("git@h:x\u0000repo"), null);
});

/* ── v2: splitKbdHint (shortcuts card row layout) ── */

test("splitKbdHint: first space splits kbd/description; single symbols and empty string", () => {
  assert.deepEqual(logic.splitKbdHint("Ctrl+Alt+N New session"), { kbd: "Ctrl+Alt+N", desc: "New session" });
  assert.deepEqual(logic.splitKbdHint("@ Reference files"), { kbd: "@", desc: "Reference files" });
  assert.deepEqual(logic.splitKbdHint("/ Command menu"), { kbd: "/", desc: "Command menu" });
  assert.deepEqual(logic.splitKbdHint("Enter Send message"), { kbd: "Enter", desc: "Send message" });
  assert.deepEqual(logic.splitKbdHint("Shift Shift Open search"), { kbd: "Shift Shift", desc: "Open search" });
  assert.deepEqual(logic.splitKbdHint("@@."), { kbd: "@@.", desc: "" }); // no space
  assert.deepEqual(logic.splitKbdHint("  "), { kbd: "", desc: "" });
  assert.deepEqual(logic.splitKbdHint(undefined), { kbd: "", desc: "" });
});

/* ── v2: pickFinalName never-overwrite suffixing ── */

test("pickFinalName: no conflict unchanged / -2 -3 on conflict / timestamp fallback when everything is taken", () => {
  assert.equal(logic.pickFinalName("repo", () => false), "repo");
  const taken = new Set(["repo", "repo-2"]);
  assert.equal(logic.pickFinalName("repo", (n) => taken.has(n)), "repo-3");
  assert.equal(logic.pickFinalName("repo", () => true).startsWith("repo-"), true);
});

/* ── v2: deriveOnboardingState tri-state ── */

test("deriveOnboardingState: fresh (no cwd, no history) / hasWorkspace (workspace, no model) / full (both ready)", () => {
  assert.equal(logic.deriveOnboardingState({ cwd: null, recentRootCount: 0, modelCount: 0 }), "fresh");
  assert.equal(logic.deriveOnboardingState({ cwd: "  ", recentRootCount: 0, modelCount: 5 }), "fresh");
  assert.equal(logic.deriveOnboardingState({ cwd: "/w", recentRootCount: 0, modelCount: 0 }), "hasWorkspace");
  assert.equal(logic.deriveOnboardingState({ cwd: null, recentRootCount: 3, modelCount: 0 }), "hasWorkspace");
  assert.equal(logic.deriveOnboardingState({ cwd: "/w", recentRootCount: 2, modelCount: 1 }), "full");
});

/* ── v2: mergeWorkspaceHistory (records + scans merged) ── */

test("mergeWorkspaceHistory: records first, root dedupe, scans by time desc after them, truncated to topLimit", () => {
  const recorded = [
    { id: "clone:/a", source: "clone", root: "/a", name: "a", time: 10, url: "u" },
    { id: "upload:/b", source: "upload", root: "/b", name: "b", time: 20 },
  ];
  const merged = logic.mergeWorkspaceHistory(recorded, [
    { root: "/b", time: 999 }, // duplicate → the record wins
    { root: "/c", time: 5 },
    { root: "/d", time: 300 },
  ], 3);
  assert.deepEqual(merged.map((r) => r.root), ["/a", "/b", "/d"]);
  assert.equal(merged[2].source, "scan");
  assert.equal(merged[2].id, "scan:/d");
  assert.equal(merged[2].name, "d");
});

test("mergeWorkspaceHistory: empty / invalid input is safe", () => {
  assert.deepEqual(logic.mergeWorkspaceHistory([], []), []);
  assert.ok(Array.isArray(logic.mergeWorkspaceHistory("x", "y"))); // non-array input does not throw (empty result)
  const m = logic.mergeWorkspaceHistory([{ id: "x", source: "clone", root: "/r", name: "", time: 1 }], []);
  assert.equal(m[0].name, "r"); // default name derived from the root's last segment
});

/* ── manifest ↔ client consistency (anti-drift) ── */

test("manifest static entries match WIDGET_METAS one-to-one", () => {
  const staticWidgets = manifest.ui.newSessionWidgets;
  assert.equal(staticWidgets.length, logic.WIDGET_METAS.length);
  for (const s of staticWidgets) {
    const m = logic.WIDGET_METAS.find((x) => x.id === s.id);
    assert.ok(m, `manifest has an unknown widget: ${s.id}`);
    assert.ok(typeof s.meta.title === "string" && s.meta.title.length > 0, `static entry title missing: ${s.id}`); // zh literal (static-entry convention; the client takes over and uses t())
    assert.deepEqual(s.meta.areas, m.areas);
    assert.equal(s.meta.defaultArea, m.defaultArea);
    assert.equal(s.meta.w, m.w);
    assert.equal(s.meta.h, m.h);
    assert.equal(s.meta.minH, m.minH);
    assert.equal(s.meta.priority, m.priority);
  }
});

test("manifest basics: id / client / icon / protocol / v2 surface", () => {
  assert.equal(manifest.id, logic.EXT_ID);
  assert.equal(manifest.client, "dist/aiti-quickstart-client.mjs");
  // 2026-12-07: sidebar/app-center quickstart entry removed (filler + footer).
  assert.equal(manifest.ui.sidebarFooter, undefined);
  assert.equal(manifest.icon, "icons/rocket.svg");
  assert.ok(existsSync(resolve(extRoot, "..", "_shared", "icons", "rocket.svg")), "_shared/icons/rocket.svg missing");
  assert.equal(pkg.piWeb.protocol, "1.0");
  assert.ok(pkg.name.startsWith("@aiti-ai/aiti-quickstart"));
  // v2: server API (the host registry calls ext.ext.server.api — the server.api form is required) + workspacePickerActions + upload soft dependency
  assert.equal(typeof manifest.server?.api, "function", "manifest.server.api (server endpoints) must be exported");
  assert.equal(manifest.api, undefined, "a top-level api export is not recognized by the host (the registry reads ext.ext.server.api) — no fallback");
  assert.equal(manifest.ui.workspacePickerActions.length, 1);
  assert.equal(manifest.ui.workspacePickerActions[0].id, "acquire");
  assert.ok(Array.isArray(manifest.optionalDependsOn) && manifest.optionalDependsOn.includes("session-manager"));
  assert.ok(Array.isArray(manifest.dependencies) === false); // dependencies live in package.json
  assert.ok(pkg.dependencies?.["@aiti-ai/ext-shared"], "server clone depends on ext-shared (whichBin) and must be declared");
  assert.ok(existsSync(resolve(extRoot, "server", "clone.ts")), "server/clone.ts missing");
  assert.ok(existsSync(resolve(extRoot, "server", "api.ts")), "server/api.ts missing");
  assert.ok(existsSync(resolve(extRoot, "server", "demo-projects.ts")), "server/demo-projects.ts missing");
  assert.ok(pkg.dependencies?.yauzl, "demo zip extraction depends on yauzl and must be declared");
});

/* ── full i18n key coverage (zh-CN / en same set + every key referenced from source is registered) ── */

test("ui.i18n: zh-CN and en key sets match and are non-empty", () => {
  const zh = Object.keys(manifest.ui.i18n["zh-CN"]).sort();
  const en = Object.keys(manifest.ui.i18n.en).sort();
  assert.ok(zh.length > 0);
  assert.deepEqual(zh, en);
});

test("every qs.* key referenced in source is registered in i18n (zh + en)", () => {
  const zh = manifest.ui.i18n["zh-CN"];
  const en = manifest.ui.i18n.en;
  const files = ["quickstart.tsx", "workspace-hub.tsx", "demo-projects.tsx", "entry.tsx", "quickstart-logic.ts"];
  const used = new Set();
  for (const f of files) {
    const p = resolve(srcDir, f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8");
    // collect every "qs.*" literal (direct t() calls and key constant arrays)
    for (const m of text.matchAll(/"(qs\.[^"]+)"/g)) used.add(m[1]);
  }
  assert.ok(used.size >= 25, `too few referenced keys (${used.size}) — the regex probably stopped matching`); // naturally >30 once the hub/ui files land
  const missing = [];
  for (const key of used) {
    if (!(key in zh)) missing.push(`zh-CN missing key: ${key}`);
    if (!(key in en)) missing.push(`en missing key: ${key}`);
  }
  assert.deepEqual(missing, []);
  for (const m of logic.WIDGET_METAS) {
    const tk = logic.WIDGET_TITLE_KEYS[m.id];
    assert.ok(tk in zh && tk in en, `widget title key not registered: ${tk}`);
  }
});

test("isQuickstartWidgetId: composite-id prefix test", () => {
  assert.equal(logic.isQuickstartWidgetId("aiti-quickstart:guide"), true);
  assert.equal(logic.isQuickstartWidgetId("builtin:recent"), false);
  assert.equal(logic.isQuickstartWidgetId("aiti-quickstart"), false);
  assert.equal(logic.isQuickstartWidgetId(""), false);
});

/* ── "Try asking" dynamic assembly (examples-config + assembleExampleChips) ── */

test("normalizeExamplesConfig: defaults / out-of-range / invalid values are clamped", () => {
  assert.deepEqual(logic.normalizeExamplesConfig(null), { mode: "auto", maxChips: 4 });
  assert.deepEqual(logic.normalizeExamplesConfig(undefined), { mode: "auto", maxChips: 4 });
  assert.deepEqual(logic.normalizeExamplesConfig({ mode: "prompts", maxChips: 6 }), { mode: "prompts", maxChips: 6 });
  // clamped range: maxChips 2..8
  assert.equal(logic.normalizeExamplesConfig({ maxChips: 1 }).maxChips, 2);
  assert.equal(logic.normalizeExamplesConfig({ maxChips: 99 }).maxChips, 8);
  assert.equal(logic.normalizeExamplesConfig({ maxChips: "5" }).maxChips, 5);
  assert.equal(logic.normalizeExamplesConfig({ maxChips: NaN }).maxChips, 4);
  // invalid mode falls back to auto
  assert.equal(logic.normalizeExamplesConfig({ mode: "bogus" }).mode, "auto");
});

const POOL = ["Built-in 1", "Built-in 2", "Built-in 3", "Built-in 4", "Built-in 5", "Built-in 6", "Built-in 7", "Built-in 8"];
const PROMPTS = [
  { id: "p1", name: "Plan first", text: "Propose a plan first; write code only after I confirm, do not start implementing" },
  { id: "p2", name: "Run tests", text: "Run the full test suite, fix every failing case and explain the root cause" },
  { id: "short", name: "Too short", text: "Short" },
];

const RAND_STABLE = () => 0.42; // stable pseudo-random: shuffle results are reproducible


test("assembleExampleChips: auto favours favourites + quality filter + built-in top-up", () => {
  const chips = logic.assembleExampleChips({ mode: "auto", maxChips: 4, prompts: PROMPTS, pool: POOL, rand: RAND_STABLE });
  assert.equal(chips.length, 4);
  // too-short favourites (text < 8 chars) are filtered; the two valid favourites come first
  assert.deepEqual(chips.slice(0, 2).map((c) => c.promptId), ["p1", "p2"]);
  assert.equal(chips[0].label, "Plan first");
  // fewer than 4 → the built-in pool tops up at random (promptId null)
  assert.deepEqual(chips.slice(2).map((c) => c.promptId), [null, null]);
  assert.ok(chips.slice(2).every((c) => POOL.includes(c.text)));
});

test("assembleExampleChips: prompts-only source (fewer chips, no built-in top-up)", () => {
  const chips = logic.assembleExampleChips({ mode: "prompts", maxChips: 4, prompts: PROMPTS, pool: POOL, rand: RAND_STABLE });
  assert.equal(chips.length, 2); // short is filtered by the quality gate
  assert.ok(chips.every((c) => c.promptId !== null));
});

test("assembleExampleChips: builtin-only random draw + no-favourites case", () => {
  const chips = logic.assembleExampleChips({ mode: "builtin", maxChips: 3, prompts: PROMPTS, pool: POOL, rand: RAND_STABLE });
  assert.equal(chips.length, 3);
  assert.ok(chips.every((c) => c.promptId === null && POOL.includes(c.text)));
  // no favourites → auto falls back to the built-in pool entirely
  const empty = logic.assembleExampleChips({ mode: "auto", maxChips: 4, prompts: [], pool: POOL, rand: RAND_STABLE });
  assert.equal(empty.length, 4);
  assert.ok(empty.every((c) => c.promptId === null));
});

test("assembleExampleChips: favourite chip label (name fallback to full text) + touch id passthrough", () => {
  const chips = logic.assembleExampleChips({
    mode: "prompts", maxChips: 4,
    prompts: [{ id: "p9", text: "An unnamed favourite must still show and fill correctly" }],
    pool: POOL, rand: RAND_STABLE,
  });
  assert.equal(chips[0].label, chips[0].text); // no name → falls back to the full text
  assert.equal(chips[0].promptId, "p9");
});

test("appendToComposer: fills an empty draft, newline-appends to a non-empty one (never replaces input)", () => {
  // Empty / whitespace-only / missing prev behaves like a plain fill.
  assert.equal(logic.appendToComposer("", "Analyze this project"), "Analyze this project");
  assert.equal(logic.appendToComposer("  \n\t", "Analyze this project"), "Analyze this project");
  assert.equal(logic.appendToComposer(undefined, "Analyze this project"), "Analyze this project");
  assert.equal(logic.appendToComposer(null, "Analyze this project"), "Analyze this project");
  // An existing draft is kept; the chip starts on a new line (examples are standalone instructions).
  assert.equal(logic.appendToComposer("Check the README first", "Analyze this project"), "Check the README first\nAnalyze this project");
  // Trailing whitespace is trimmed so no blank line is left behind.
  assert.equal(logic.appendToComposer("Check the README first\n\n", "Analyze this project"), "Check the README first\nAnalyze this project");
  // Clicking the same chip twice yields two separate instructions (the user can delete one).
  const once = logic.appendToComposer("", "Run the tests");
  assert.equal(logic.appendToComposer(once, "Run the tests"), "Run the tests\nRun the tests");
});

test("shuffle: keeps the element set unchanged", () => {
  const src = [1, 2, 3, 4, 5];
  const out = logic.shuffle(src, RAND_STABLE);
  assert.deepEqual([...out].sort(), src);
  assert.deepEqual(src, [1, 2, 3, 4, 5]); // does not mutate the input
});

test("the shortcuts card appends the live rows only when they can work", () => {
  const base = [{ key: "a", kbd: "Enter", desc: "send" }];
  const all = buildShortcutRows({
    base,
    modelLabel: "Ctrl+Shift+M",
    modelDesc: "Select model",
    moreDesc: "More shortcuts",
    moreRuns: "ext.aiti-hotkeys.manage",
    canManage: true,
  });
  assert.deepEqual(all.map((row) => row.key), ["a", "qs.sc.model", "qs.sc.more"]);
  assert.equal(all[1].kbd, "Ctrl+Shift+M");
  assert.equal(all[2].runs, "ext.aiti-hotkeys.manage");

  // No binding → no model row (never promise a key that does nothing).
  const unbound = buildShortcutRows({ base, modelLabel: null, modelDesc: "Select model", canManage: true, moreDesc: "More", moreRuns: "x" });
  assert.deepEqual(unbound.map((row) => row.key), ["a", "qs.sc.more"]);

  // Shortcut manager disabled → no "more" row.
  const noManager = buildShortcutRows({ base, modelLabel: "Ctrl+Shift+M", modelDesc: "Select model", canManage: false, moreDesc: "More", moreRuns: "x" });
  assert.deepEqual(noManager.map((row) => row.key), ["a", "qs.sc.model"]);
});
