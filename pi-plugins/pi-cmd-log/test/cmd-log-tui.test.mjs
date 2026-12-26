/**
 * pi-cmd-log — /cmd-log human channel: view helpers and command dispatch.
 *
 * Run: node --experimental-strip-types --test test/cmd-log-tui.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.AITI_PLUGIN_DUP_FORCE = "1";

const KEY = { "tui.select.up": "\x1b[A", "tui.select.down": "\x1b[B", "tui.select.cancel": "\x1b" };

function mockCtx(overrides = {}) {
  const state = { notifications: [], selects: [], editors: [], customs: [], renders: 0, done: false };
  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: { getSessionId: () => "s1" },
    ui: {
      notify: (text, kind) => state.notifications.push({ text, kind }),
      select: async (title, choices) => { state.selects.push({ title, choices }); return undefined; },
      editor: async (title, text) => { state.editors.push({ title, text }); return text; },
      custom: async (factory) => { state.customs.push(factory); return undefined; },
    },
    tui: { requestRender: () => { state.renders++; } },
    theme: { fg: (_kind, text) => text },
    keybindings: { matches: (data, name) => data === KEY[name] },
    ...overrides,
  };
  return { ctx, state };
}

/** Build the component a ctx.ui.custom(factory) captured, plus a done() handle. */
function mountCustom(state) {
  assert.ok(state.customs.length, "ui.custom was called");
  const factory = state.customs[state.customs.length - 1];
  const component = factory(state.tui ?? { requestRender() {} }, { fg: (_k, t) => t }, { matches: (d, n) => d === KEY[n] }, () => { state.done = true; });
  return component;
}

/** Re-render across async-load ticks until the view shows the wanted text. */
async function renderUntil(component, want, tries = 50) {
  let lines = [];
  for (let i = 0; i < tries; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    lines = component.render(120);
    if (lines.some(want)) return lines;
  }
  return lines;
}

test("view: collectRows numbers finished rows in index order and sorts newest first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-view-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const { collectRows } = await import("../src/view.ts");
    await store.ensureDirs();
    await store.appendIndex({ sessionId: "s1", toolCallId: "c1", command: "first", wrapped: "first", ts: "2026-01-01T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, truncated: false, teeLogs: [{ path: "/logs/1.log", bytes: 5 }], outputPreview: "" });
    await store.appendIndex({ sessionId: "s1", toolCallId: "c2", command: "second", wrapped: "second", ts: "2026-01-02T00:00:00.000Z", cwd: "/", exitCode: 1, isError: true, truncated: false, teeLogs: [], outputPreview: "" });
    await store.writeLive({ ts: "2026-01-03T00:00:00.000Z", sessionId: "s1", toolCallId: "c3", command: "running now", wrapped: "running now", teePaths: ["/logs/3.log"] });
    const rows = await collectRows("s1", 10);
    assert.deepEqual(rows.map((r) => [r.index, r.running, r.command]), [[null, true, "running now"], [2, false, "second"], [1, false, "first"]]);
    assert.deepEqual(await collectRows("s1", 2).then((r) => r.length), 2, "limit applies");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("view: resolveRow, existingLogs rank and labels", async () => {
  const { resolveRow, orderedLogs, formatRowLabel, formatRowList } = await import("../src/view.ts");
  const rows = [
    { index: 1, running: false, ts: "t1", toolCallId: "a", command: "first cmd", exitCode: 0, logs: [{ path: "/a.log", kind: "tee" }] },
    { index: 2, running: false, ts: "t2", toolCallId: "b", command: "second cmd", exitCode: 2, durationMs: 1500, logs: [
      { path: "/r.log", bytes: 9, source: "/dev/null", kind: "redirect" },
      { path: "/t.log", bytes: 1, kind: "tee" },
      { path: "/p.temp", kind: "pi-temp" },
      { path: "/s.copy", kind: "saved" },
    ] },
    { index: null, running: true, ts: "t3", toolCallId: "c", command: "live cmd", exitCode: null, logs: [{ path: "/live.log", kind: "tee" }] },
  ];
  assert.equal(resolveRow(undefined, rows), rows[0], "no ref → newest row");
  assert.equal(resolveRow("latest", rows), rows[0]);
  assert.equal(resolveRow("2", rows), rows[1], "number → stable index");
  assert.equal(resolveRow("99", rows), undefined);
  assert.equal(resolveRow("abc", rows), undefined);
  assert.deepEqual(orderedLogs(rows[1]).map((l) => l.path), ["/t.log", "/s.copy", "/p.temp", "/r.log"], "tee > saved > pi-temp > redirect");
  assert.match(formatRowLabel(rows[1]), /^#2 exit 2 1\.5s {2}second cmd$/);
  assert.match(formatRowLabel(rows[2]), /^· running {2}live cmd$/);
  const listText = formatRowList(rows.slice(0, 2));
  assert.match(listText.split("\n")[0], /^#1 exit 0  first cmd$/);
  assert.match(listText.split("\n")[1], /^#2 exit 2 1\.5s {2}second cmd$/);
});

test("view: displaySafe strips ANSI/OSC and escapes control bytes", async () => {
  const { displaySafe } = await import("../src/view.ts");
  assert.equal(displaySafe("\x1b[31mred\x1b[0m"), "red");
  assert.equal(displaySafe("\x1b]0;title\x07ok"), "ok");
  assert.equal(displaySafe("a\u0000b\u0007c"), "a\\x00b\\x07c");
  assert.equal(displaySafe("tab\tkept\nnl"), "tab\tkept\nnl");
  assert.equal(displaySafe("lone\uD800surrogate"), "lone?surrogate");
});

test("view: readTailView keeps the last window and flags truncation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-tail-"));
  try {
    const path = join(dir, "x.log");
    writeFileSync(path, "A".repeat(40) + "\n" + "B".repeat(40));
    const { readTailView, tailLines, clipToWidth } = await import("../src/view.ts");
    const view = await readTailView(path, 20);
    assert.equal(view.totalBytes, 81);
    assert.equal(view.truncated, true, "window cut the head");
    assert.match(view.text, /^B{20}$/s, "kept exactly the tail-side window");
    assert.equal(readFileSync(path, "utf8").length, 81, "source untouched");
    const full = await readTailView(path);
    assert.equal(full.truncated, false);
    const rendered = tailLines(full, { width: 200, viewport: 4, offset: 0 });
    assert.equal(rendered.atEnd, true);
    assert.deepEqual(rendered.lines.filter((l) => l !== "").map((l) => l.slice(0, 2)), ["AA", "BB"], "empty pad + both content lines");
    const scrolled = tailLines(full, { width: 200, viewport: 1, offset: 1 });
    assert.equal(scrolled.atEnd, false);
    assert.deepEqual(scrolled.lines, ["A".repeat(40)], "offset 1 shows the first line");
    const clamped = tailLines(full, { width: 200, viewport: 1, offset: 99 });
    assert.deepEqual(clamped.lines, [""], "offset clamps to the line count");
    assert.equal(clipToWidth("abcdef", 4), "abc…");
    assert.equal(clipToWidth("ab", 10), "ab");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("view: editorContent caps from the end and notes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-edit-"));
  try {
    const path = join(dir, "x.log");
    writeFileSync(path, "head\n" + "T".repeat(100));
    const { editorContent } = await import("../src/view.ts");
    const capped = await editorContent(path, 20);
    assert.match(capped, /^# \[pi-cmd-log\] showing the last 20 bytes of 105/);
    assert.ok(capped.endsWith("T".repeat(20)));
    const full = await editorContent(path);
    assert.equal(full, "head\n" + "T".repeat(100), "no note under the cap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmd-log: registers, helps and lists via notify", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-cmd-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const ext = (await import("../src/index.ts")).default;
    const commands = {};
    const handlers = {};
    ext({ on(n, f) { (handlers[n] ??= []).push(f); }, registerTool() {}, registerCommand(name, opts) { commands[name] = opts; } });
    const cmd = commands["cmd-log"];
    assert.ok(cmd, "/cmd-log registered");
    assert.ok(Array.isArray(handlers.session_shutdown) && handlers.session_shutdown.length, "follow-view watcher sweep registered on session_shutdown");
    await store.ensureDirs();

    const { ctx, state } = mockCtx();
    await cmd.handler("help", ctx);
    assert.match(state.notifications[0].text, /^Usage: \/cmd-log/);

    await cmd.handler("list", ctx);
    assert.match(state.notifications[1].text, /no captured bash outputs in this session yet/);

    const tee = join(dir, "outputs", "a.log");
    writeFileSync(tee, "# header\n---\nfull output\n");
    await store.appendIndex({ sessionId: "s1", toolCallId: "call_1", command: "git status | tail -5", wrapped: "git status | tee a | tail -5", ts: "2026-01-01T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, durationMs: 900, truncated: false, teeLogs: [{ path: tee, bytes: 27 }], outputPreview: "full output" });

    await cmd.handler("list", ctx);
    assert.match(state.notifications[2].text, /#1 exit 0 0\.9s {2}git status \| tail -5/);
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmd-log: the argument menu completes the verbs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-args-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const ext = (await import("../src/index.ts")).default;
    const commands = {};
    ext({ on() {}, registerTool() {}, registerCommand(name, opts) { commands[name] = opts; } });
    const cmd = commands["cmd-log"];
    assert.ok(cmd?.getArgumentCompletions, "/cmd-log declares an argument menu");
    assert.deepEqual(cmd.getArgumentCompletions("").map((item) => item.value), ["list", "tail", "open", "path", "help"]);
    assert.deepEqual(cmd.getArgumentCompletions("pa").map((item) => item.value), ["path"]);
    assert.match(cmd.getArgumentCompletions("ta")[0].label, /^tail — /);
    assert.equal(cmd.getArgumentCompletions("zzz"), null);
    assert.equal(cmd.getArgumentCompletions("tail "), null, "an entry number is not a static menu");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmd-log: tail mounts a follow view that renders, reloads and closes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-follow-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const ext = (await import("../src/index.ts")).default;
    const commands = {};
    ext({ on() {}, registerTool() {}, registerCommand(name, opts) { commands[name] = opts; } });
    const cmd = commands["cmd-log"];
    await store.ensureDirs();
    const tee = join(dir, "outputs", "f.log");
    writeFileSync(tee, "# pi-cmd-log header\n---\nline one\nline two\n");
    await store.appendIndex({ sessionId: "s1", toolCallId: "call_9", command: "seq 2", wrapped: "seq 2", ts: "2026-01-01T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, truncated: false, teeLogs: [{ path: tee, bytes: 33 }], outputPreview: "" });

    const { ctx, state } = mockCtx();
    await cmd.handler("tail 1", ctx);
    assert.equal(state.notifications.length, 0, "no error notifications");
    const component = mountCustom(state);
    const lines = await renderUntil(component, (l) => l.includes("line two"));
    assert.ok(lines[0].includes("pi-cmd-log · tail"), "header names the file");
    assert.ok(lines.some((l) => l.includes("line two")), "body shows the log tail");
    assert.ok(lines[lines.length - 1].includes("following"), "starts at the following end");

    // grow the file, then manual reload: the new tail shows up
    writeFileSync(tee, "# pi-cmd-log header\n---\nline one\nline two\nline three (grown)\n");
    component.handleInput("r");
    const grown = await renderUntil(component, (l) => l.includes("line three (grown)"));
    assert.ok(grown.some((l) => l.includes("line three (grown)")), "reload picked up the new tail");

    component.handleInput("\x1b[A"); // scroll back
    const scrolled = component.render(120);
    assert.ok(scrolled[scrolled.length - 1].includes("scrolled back"), "footer shows the scroll offset");
    component.handleInput("q");
    assert.equal(state.done, true, "q closes the view");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmd-log: open passes the log body to the editor; path lists files; guards work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-open-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const ext = (await import("../src/index.ts")).default;
    const commands = {};
    ext({ on() {}, registerTool() {}, registerCommand(name, opts) { commands[name] = opts; } });
    const cmd = commands["cmd-log"];
    await store.ensureDirs();
    const tee = join(dir, "outputs", "o.log");
    writeFileSync(tee, "# header\n---\nbody text\n");
    await store.appendIndex({ sessionId: "s1", toolCallId: "call_o", command: "make", wrapped: "make", ts: "2026-01-01T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, truncated: false, teeLogs: [{ path: tee, bytes: 21 }], outputPreview: "" });

    const { ctx, state } = mockCtx();
    await cmd.handler("open 1", ctx);
    assert.equal(state.editors.length, 1, "editor opened");
    assert.ok(state.editors[0].title.includes("o.log"));
    assert.ok(state.editors[0].text.includes("body text"), "editor got the log content");

    await cmd.handler("path 1", ctx);
    assert.match(state.notifications.at(-1).text, new RegExp(`tee: ${tee.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}`));

    // tail outside the TUI is refused with an error, not a crash
    const rpc = mockCtx({ mode: "rpc" });
    await cmd.handler("tail 1", rpc.ctx);
    assert.match(rpc.state.notifications.at(-1).text, /requires the interactive TUI/);

    // unknown entry → warning
    await cmd.handler("open 42", ctx);
    assert.match(state.notifications.at(-1).text, /no entry #42/);

    // unknown verb → usage
    await cmd.handler("frobnicate", ctx);
    assert.match(state.notifications.at(-1).text, /^Usage: \/cmd-log/);
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmd-log: pickLogPath filters reclaimed logs out of the menu", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-pick-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const ext = (await import("../src/index.ts")).default;
    const commands = {};
    ext({ on() {}, registerTool() {}, registerCommand(name, opts) { commands[name] = opts; } });
    const cmd = commands["cmd-log"];
    await store.ensureDirs();
    const live = join(dir, "outputs", "live.log");
    writeFileSync(live, "content\n");
    await store.appendIndex({ sessionId: "s1", toolCallId: "call_p", command: "two tees", wrapped: "two tees", ts: "2026-01-01T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, truncated: false, teeLogs: [{ path: join(dir, "outputs", "gone.log"), bytes: 3 }, { path: live, bytes: 8 }], outputPreview: "" });

    const tui = mockCtx();
    const picks = ["Tail (follow)"]; // entry #1 is preset by the bare-number arg
    let call = 0;
    tui.ctx.ui.select = async (title, choices) => {
      tui.state.selects.push({ title, choices });
      return picks[call++];
    };
    await cmd.handler("1", tui.ctx);
    assert.ok(tui.state.customs.length, "follow view mounted directly (single surviving log, no picker)");
    const component = mountCustom(tui.state);
    const lines = await renderUntil(component, (l) => l.includes("pi-cmd-log · tail"));
    assert.ok(lines.some((l) => l.includes("live.log")), "follows the surviving tee");
    assert.ok(!lines.some((l) => l.includes("gone.log")), "reclaimed tee not offered");
    component.handleInput("q");
    assert.equal(tui.state.done, true, "q closes the view (watcher reclaimed)");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

 test("cmd-log: interactive menu falls back to the plain list outside the TUI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-menu-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const ext = (await import("../src/index.ts")).default;
    const commands = {};
    ext({ on() {}, registerTool() {}, registerCommand(name, opts) { commands[name] = opts; } });
    const cmd = commands["cmd-log"];
    await store.ensureDirs();
    await store.writeLive({ ts: "2026-01-01T00:00:00.000Z", sessionId: "s1", toolCallId: "call_m", command: "sleep 1", wrapped: "sleep 1", teePaths: [] });

    const { ctx, state } = mockCtx({ mode: "rpc" });
    await cmd.handler("", ctx);
    assert.equal(state.selects.length, 0, "no dialog in rpc mode");
    assert.match(state.notifications.at(-1).text, /1 entries \(newest first\)/);
    assert.match(state.notifications.at(-1).text, /· running {2}sleep 1/);

    // bare number presets the finished entry, straight to the action menu (TUI)
    await store.appendIndex({ sessionId: "s1", toolCallId: "call_n", command: "make", wrapped: "make", ts: "2026-01-02T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, truncated: false, teeLogs: [{ path: join(dir, "outputs", "n.log"), bytes: 4 }], outputPreview: "" });
    writeFileSync(join(dir, "outputs", "n.log"), "built\n");
    const tui = mockCtx();
    const picks = ["Show paths"]; // entry preset; first select is the action menu
    let call = 0;
    tui.ctx.ui.select = async (title, choices) => {
      tui.state.selects.push({ title, choices });
      return picks[call++];
    };
    await cmd.handler("1", tui.ctx);
    assert.ok(tui.state.selects.length >= 1, "action dialog opened without the entry picker");
    assert.equal(tui.state.selects[0].title, "cmd-log: action", "entry picker skipped for a preset number");
    assert.match(tui.state.notifications.at(-1).text, /n\.log/, "show-paths names the entry's log");

    // an unknown preset number falls back to the entry picker (no dead end)
    const missing = mockCtx();
    await cmd.handler("42", missing.ctx);
    assert.equal(missing.state.selects.length, 1);
    assert.equal(missing.state.selects[0].title, "cmd-log: pick an entry");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});
