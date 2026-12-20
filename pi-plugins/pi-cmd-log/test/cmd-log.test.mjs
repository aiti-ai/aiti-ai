/**
 * pi-cmd-log — wrapCommand matrix + store behavior.
 *
 * Run: node --experimental-strip-types --test test/cmd-log.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { wrapCommand } = await import("../src/wrap.ts");

// The load-time duplicate guard is covered by registration-guard.test.mjs; these tests
// exercise the plugin logic itself, so let every copy register.
process.env.AITI_PLUGIN_DUP_FORCE = "1";

const factory = (seq) => `/logs/${seq}.log`;

function wrapped(command) {
  return wrapCommand(command, factory)?.wrapped ?? null;
}

function logs(command) {
  return wrapCommand(command, factory)?.teeLogs ?? [];
}

test("wrap: inserts tee before pipe-fed tail/head", () => {
  assert.equal(wrapped("cat x | tail -10"), "cat x | tee '/logs/0.log' | tail -10");
  assert.equal(wrapped("cat x | head -5"), "cat x | tee '/logs/0.log' | head -5");
  assert.equal(wrapped("cat x | grep y | tail -3"), "cat x | tee '/logs/0.log' | grep y | tail -3");
  assert.equal(wrapped("cat x | tail -f"), "cat x | tee '/logs/0.log' | tail -f");
  assert.equal(wrapped("cat x | tail -n 5"), "cat x | tee '/logs/0.log' | tail -n 5");
});

test("wrap: consecutive filter stages get one tee, at the first", () => {
  const command = "cat x | head -5 | tail -2";
  assert.equal(wrapped(command), "cat x | tee '/logs/0.log' | head -5 | tail -2");
  assert.deepEqual(logs(command), ["/logs/0.log"]);
});

test("wrap: tail before a downstream stage still captures its input", () => {
  assert.equal(wrapped("cat x | tail -10 | grep y"), "cat x | tee '/logs/0.log' | tail -10 | grep y");
});

test("wrap: tee is inserted inside the right and-or branch", () => {
  assert.equal(wrapped("a && b | tail -3"), "a && b | tee '/logs/0.log' | tail -3");
  assert.equal(wrapped("a || b | head -1"), "a || b | tee '/logs/0.log' | head -1");
});

test("wrap: no rewrite for tail/head as pipeline head", () => {
  assert.equal(wrapped("tail -n 5 file"), null);
  assert.equal(wrapped("head -1 file | grep x"), null);
});

test("wrap: no rewrite without tail/head substring", () => {
  assert.equal(wrapped("echo hi"), null);
  assert.equal(wrapped("grep -r foo ."), null);
});

test("wrap: quoted tail/head words are not commands", () => {
  assert.equal(wrapped('echo "tail this"'), null);
  assert.equal(wrapped("echo head"), null);
});

test("wrap: existing tee upstream suppresses insertion", () => {
  assert.equal(wrapped("cat x | tee y | tail -1"), null);
});

test("wrap: command substitution and backticks are rewritten at absolute positions", () => {
  assert.equal(wrapped("echo $(cat x | tail -1)"), "echo $(cat x | tee '/logs/0.log' | tail -1)");
  assert.equal(wrapped("echo `cat x | tail -1`"), "echo `cat x | tee '/logs/0.log' | tail -1`");
  assert.equal(wrapped('echo "$(seq 1 9 | head -2)"'), 'echo "$(seq 1 9 | tee \'/logs/0.log\' | head -2)"');
  assert.equal(wrapped("echo $(echo $(seq 1 9 | tail -1))"), "echo $(echo $(seq 1 9 | tee '/logs/0.log' | tail -1))");
});

test("wrap: process substitution and |& still skip the whole rewrite", () => {
  assert.equal(wrapped("cat <(foo) | tail -2"), null);
  assert.equal(wrapped("cat x |& tail -1"), null);
});

test("wrap: a heredoc does not block a tee that lands outside it", () => {
  // The filter is on the command line, before the body: ordinary code.
  assert.equal(wrapped("cat <<EOF | tail -1\nhi\nEOF"), "cat <<EOF | tee '/logs/0.log' | tail -1\nhi\nEOF");
  // The filter runs after the closing delimiter.
  assert.equal(wrapped("cat <<EOF\nhi\nEOF\nseq 1 9 | head -2"), "cat <<EOF\nhi\nEOF\nseq 1 9 | tee '/logs/0.log' | head -2");
  // A pipeline continued across the body keeps its tee after the delimiter.
  assert.equal(wrapped("cat <<EOF |\nhi\nEOF\nwc -c"), "cat <<EOF |\nhi\nEOF\ntee '/logs/0.log' | wc -c");
  // A quoted delimiter and a body full of shell-looking text: the body stays data.
  assert.equal(
    wrapped("python3 - <<'EOF'\ncat x | tail -1\nEOF\ndocker logs app | grep total"),
    "python3 - <<'EOF'\ncat x | tail -1\nEOF\ndocker logs app | tee '/logs/0.log' | grep total",
  );
});

test("wrap: heredoc variants keep the tee outside the stream", () => {
  // <<- strips leading tabs; the tee still goes on the command line.
  assert.equal(wrapped("cat <<-EOF | tail -1\n\tone\n\tEOF"), "cat <<-EOF | tee '/logs/0.log' | tail -1\n\tone\n\tEOF");
  // Several heredocs on one command line: one tee, before the first filter.
  assert.equal(wrapped("cat <<A <<B | tail -1\nxa\nA\nxb\nB"), "cat <<A <<B | tee '/logs/0.log' | tail -1\nxa\nA\nxb\nB");
  // Inside command substitution: unbash's absolute positions still land right.
  assert.equal(wrapped("echo $(cat <<EOF | tail -1\nx\nEOF\n)"), "echo $(cat <<EOF | tee '/logs/0.log' | tail -1\nx\nEOF\n)");
  // Conservative across several heredocs: a tee between two of them is skipped.
  assert.equal(wrapped("cat <<A\nxa\nA\nseq 3 | tail -1\ncat <<B\nxb\nB"), null);
});

test("wrap: the tee stage comes from the factory (bounded tee)", () => {
  const result = wrapCommand("cat x | tail -1", factory, (logPath) => `btee ${logPath}`);
  assert.equal(result.wrapped, "cat x | btee /logs/0.log | tail -1");
  assert.deepEqual(result.teeLogs, ["/logs/0.log"]);
});

test("wrap: grep and other filters are captured like tail/head", () => {
  assert.equal(wrapped("docker logs app 2>&1 | grep -E 'total'"), "docker logs app 2>&1 | tee '/logs/0.log' | grep -E 'total'");
  assert.equal(wrapped("cat x | sort | uniq | head"), "cat x | tee '/logs/0.log' | sort | uniq | head");
  assert.equal(wrapped("cat x | awk '{print $1}' | wc -l"), "cat x | tee '/logs/0.log' | awk '{print $1}' | wc -l");
  // capture metadata: what the tee holds and which stage it precedes
  assert.deepEqual(wrapCommand("seq 100|grep 1|tail -5", factory).teeCaptures,
    [{ logPath: "/logs/0.log", before: "seq 100|", stage: "grep" }]);
});

test("wrap: every pipeline of one command gets its own capture", () => {
  const command = "sleep 660; docker logs app 2>&1 | grep -E 'total'; docker logs app 2>&1 | grep '^x' | head -10; docker inspect app";
  assert.equal(wrapped(command), "sleep 660; docker logs app 2>&1 | tee '/logs/0.log' | grep -E 'total'; docker logs app 2>&1 | tee '/logs/1.log' | grep '^x' | head -10; docker inspect app");
});

test("wrap: a filter as pipeline head leaves nothing to capture", () => {
  assert.equal(wrapped("grep x file | head"), null);
  assert.equal(wrapped("head -1 file | grep x"), null);
});

test("wrap: grep inside command substitution", () => {
  assert.equal(wrapped("echo $(docker logs app 2>&1 | grep ok)"), "echo $(docker logs app 2>&1 | tee '/logs/0.log' | grep ok)");
});

test("wrap: config adds commands and disables builtins (loaded once)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-cfg-"));
  const cfg = join(dir, "pi-cmd-log.json");
  process.env.PI_CMD_LOG_CONFIG = cfg;
  const config = await import("../src/config.ts");
  try {
    writeFileSync(cfg, JSON.stringify({ extraCommands: ["my-filter"], disabledCommands: ["tail"] }));
    config.resetCaptureCommandsCache();
    assert.equal(wrapped("cat x | tail -1"), null);
    assert.equal(wrapped("cat x | my-filter -1"), "cat x | tee '/logs/0.log' | my-filter -1");
    // malformed file → builtin defaults
    writeFileSync(cfg, "{ not json");
    config.resetCaptureCommandsCache();
    assert.equal(wrapped("cat x | tail -1"), "cat x | tee '/logs/0.log' | tail -1");
  } finally {
    delete process.env.PI_CMD_LOG_CONFIG;
    config.resetCaptureCommandsCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wrap: assignment prefix on the tail stage is skipped", () => {
  assert.equal(wrapped("cat x | FOO=bar tail -1"), null);
});

test("wrap: absolute path tail is not rewritten (conservative)", () => {
  assert.equal(wrapped("cat x | /usr/bin/tail -1"), null);
});

test("wrap: unparsable command returns null", () => {
  assert.equal(wrapCommand("cat x | tail -1 |", factory), null);
});

test("wrap: log path is shell-quoted", () => {
  const result = wrapCommand("cat x | tail -1", () => "/logs/it's here.log");
  assert.equal(result.wrapped, "cat x | tee '/logs/it'\\''s here.log' | tail -1");
});

test("store: index roundtrip tolerates a torn line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    await store.appendIndex({ sessionId: "s1", toolCallId: "t1", command: "c1", wrapped: "c1", ts: "2026-01-01T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, truncated: false, teeLogs: [], outputPreview: "p1" });
    await store.appendIndex({ sessionId: "s1", toolCallId: "t2", command: "c2", wrapped: "c2", ts: "2026-01-01T00:00:01.000Z", cwd: "/", exitCode: 1, isError: true, truncated: false, teeLogs: [], outputPreview: "p2" });
    const indexFile = join(dir, "index", "s1.jsonl");
    writeFileSync(indexFile, `{"torn":`, { flag: "a" });
    const entries = await store.readIndex("s1");
    assert.equal(entries.length, 2);
    assert.equal(entries[0].toolCallId, "t1");
    assert.equal(entries[1].exitCode, 1);
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("store: readback prefers tee, then persisted temp file, then preview", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    await store.ensureDirs();
    const tee = join(dir, "outputs", "tee.log");
    const saved = join(dir, "outputs", "saved.log");
    writeFileSync(tee, "FULL");
    writeFileSync(saved, "PERSISTED");
    const base = { sessionId: "s", toolCallId: "t", command: "c", wrapped: "c", ts: "", cwd: "/", exitCode: 0, isError: false, truncated: true, outputPreview: "PREVIEW" };
    assert.equal((await store.readback({ ...base, teeLogs: [{ path: tee, bytes: 4 }] })).source, "tee");
    assert.equal((await store.readback({ ...base, teeLogs: [], savedOutput: saved })).content, "PERSISTED");
    assert.equal((await store.readback({ ...base, teeLogs: [], savedOutput: join(dir, "missing.log") })).source, "preview");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("store: cleanup drops old index files and trims outputs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    await store.ensureDirs();
    const old = join(dir, "index", "old.jsonl");
    writeFileSync(old, "{}\n");
    const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const { utimesSync } = await import("node:fs");
    utimesSync(old, past, past);
    writeFileSync(join(dir, "outputs", "a.log"), "x".repeat(1024));
    assert.equal(await store.cleanupIfDue(), true);
    assert.equal(await store.cleanupIfDue(), false); // marker: not due again
    assert.throws(() => readFileSync(old));
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cmd_log_list: lists finished and running captures with their paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const ext = (await import("../src/index.ts")).default;
    const tools = {};
    ext({ on() {}, registerTool(t) { tools[t.name] = t; }, registerCommand() {} });
    assert.ok(tools.cmd_log_list, "list tool registered");
    assert.equal(tools.cmd_log_read, undefined, "the read tool is gone");
    await store.ensureDirs();
    const tee = join(dir, "outputs", "x.log");
    writeFileSync(tee, "FULL OUTPUT\n");
    await store.appendIndex({ sessionId: "s1", toolCallId: "call_abc123", command: "seq 1 3 | tail -1", wrapped: "seq 1 3 | tee x | tail -1", ts: "2026-01-01T00:00:00.000Z", cwd: "/", exitCode: 0, isError: false, truncated: false, teeLogs: [{ path: tee, bytes: 12 }], outputPreview: "3" });
    await store.writeLive({ ts: "2026-01-01T00:00:01.000Z", sessionId: "s1", toolCallId: "call_live", command: "sleep 5", wrapped: "sleep 5", teePaths: [] });
    const ctx = { sessionManager: { getSessionId: () => "s1" } };
    const res = await tools.cmd_log_list.execute("t", {}, null, null, ctx);
    const text = res.content[0].text;
    assert.match(text, /captured bash outputs · session s1/);
    assert.match(text, /call_abc123/);
    assert.ok(text.includes(tee), "tee path listed");
    assert.match(text, /call_live[\s\S]*running/);
    assert.match(text, /content after ---|`---` separator/);
    const empty = await tools.cmd_log_list.execute("t", {}, null, null, { sessionManager: { getSessionId: () => "none" } });
    assert.match(empty.content[0].text, /no captured bash outputs/);
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live registry: write, resolve by hash, TTL cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    const id = "call_abc|fc_123";
    await store.writeLive({ ts: "", sessionId: "s1", toolCallId: id, command: "seq 1 9 | tail -2", wrapped: "seq 1 9 | tee x | tail -2", teePaths: ["/tmp/x.log"] });
    const file = join(dir, "live", store.liveFileName(id));
    assert.equal(store.livePath(id), file);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).teePaths[0], "/tmp/x.log");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).toolCallId, id);
    // no explicit removal: the one reclamation path is the TTL cleanup
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(file, past, past);
    await store.cleanupIfDue();
    assert.throws(() => readFileSync(file));
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool_call: tee logs start with a comment header and a separator", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-hdr-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const ext = (await import("../src/index.ts")).default;
    const handlers = {};
    ext({ on(n, f) { (handlers[n] ??= []).push(f); }, registerTool() {}, registerCommand() {} });
    const ctx = { sessionManager: { getSessionId: () => "sess1" }, cwd: "/tmp" };
    const ev = { toolName: "bash", toolCallId: "call_hdr", input: { command: "seq 100|grep 1|tail -5" } };
    await handlers.tool_call[0](ev, ctx);
    assert.match(ev.input.command, /grep 1\|tail -5$/);
    const files = readdirSync(join(dir, "outputs"));
    assert.equal(files.length, 1);
    const lines = readFileSync(join(dir, "outputs", files[0]), "utf8").split("\n");
    assert.match(lines[0], /^# pi-cmd-log · tee #0 · .* · session sess1$/);
    assert.equal(lines[1], "# command: seq 100|grep 1|tail -5");
    assert.equal(lines[2], "# content after --- is the raw output of: seq 100|");
    assert.equal(lines[3], "---");
    assert.equal(lines.slice(4).join("\n"), ""); // payload starts after the separator newline
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("store: bounded tee caps the log but passes the whole stream through", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    await store.ensureDirs();
    const log = join(dir, "outputs", "cap.log");
    const input = Buffer.from(`${"x".repeat(10000)}\ntail\n`);
    const run = spawnSync(process.execPath, [store.teeHelperPath(), log, "1234"], { input });
    assert.equal(run.status, 0);
    assert.deepEqual(run.stdout, input);            // model-visible stream untouched
    assert.equal(readFileSync(log).length, 1234);   // capture capped
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capped tee: UTF-8 boundary backoff keeps the file valid UTF-8", async () => {
  const { spawn } = await import("node:child_process");
  const { writeFileSync, readFileSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const store = await import("../src/store.ts");

  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-cap-"));
  process.env.PI_CMD_LOG_DIR = dir;
  const helper = join(dir, "tee-capped.mjs");
  // the helper is embedded in store.ts — extract it the way ensureDirs writes it
  const src = readFileSync(new URL("../src/store.ts", import.meta.url), "utf8");
  const start = src.indexOf('import { openSync, writeSync, closeSync, statSync } from "node:fs";');
  const helperSrc = src.slice(start, src.indexOf("`;", start));
  writeFileSync(helper, helperSrc, { mode: 0o600 });
  mkdirSync(join(dir, "bin"), { recursive: true });

  // Multibyte-dense payload: a small cap is guaranteed to cut inside a character.
  const payload = Buffer.from("你好世界".repeat(50) + "\u001b[31m红色输出\u001b[0m", "utf8");
  const log = join(dir, "capped.log");
  const max = 100;
  const child = spawn(process.execPath, [helper, log, String(max)], { stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.write(payload);
  child.stdin.end();
  await new Promise((res) => child.on("close", res));

  const buf = readFileSync(log);
  const fatal = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let decodeError = null;
  try { text = fatal.decode(buf); } catch (e) { decodeError = e; }
  assert.equal(decodeError, null, "capped log must be valid UTF-8: " + decodeError);
  assert.ok(buf.length >= max - 3 && buf.length <= max, `cap respected (got ${buf.length})`);
  assert.ok(text.startsWith("你好世界"), "content intact from the start");
  assert.equal(child.exitCode, 0);
  rmSync(dir, { recursive: true, force: true });
});

// ── redirect capture: the command's own `> file` output is a log too ────────
const { redirectTargets } = await import("../src/redirect.ts");

test("redirect: output redirects resolve against cwd, ~ and $HOME", () => {
  const cwd = "/work";
  assert.deepEqual(redirectTargets("make > build.log 2>&1", cwd), ["/work/build.log"]);
  assert.deepEqual(redirectTargets("make > /tmp/a.log", cwd), ["/tmp/a.log"]);
  assert.deepEqual(redirectTargets("make 2>> err.log", cwd), ["/work/err.log"]);
  assert.deepEqual(redirectTargets("make &> all.log", cwd), ["/work/all.log"]);
  assert.deepEqual(redirectTargets("make > ~/x.log", cwd), [join(process.env.HOME || "", "x.log")]);
  assert.deepEqual(redirectTargets('make > "$HOME/y z.log"', cwd), [join(process.env.HOME || "", "y z.log")]);
  assert.deepEqual(redirectTargets("make > 'q.log'", cwd), ["/work/q.log"]);
});

test("redirect: fd dups, devices, inputs and unresolved expansions are skipped", () => {
  assert.deepEqual(redirectTargets("make 2>&1", "/w"), []);
  assert.deepEqual(redirectTargets("make > /dev/null", "/w"), []);
  assert.deepEqual(redirectTargets("make > /dev/stdout 2> /dev/stderr", "/w"), []);
  assert.deepEqual(redirectTargets("cat < in.txt", "/w"), []);
  assert.deepEqual(redirectTargets("cat <<EOF > heredoc.txt\nx\nEOF", "/w"), ["/w/heredoc.txt"]);
  assert.deepEqual(redirectTargets('make > "$OUT/x.log"', "/w"), []);
  assert.deepEqual(redirectTargets("make > `pwd`/x.log", "/w"), []);
  assert.deepEqual(redirectTargets("echo plain", "/w"), []);
  assert.deepEqual(redirectTargets("make > a.log 2> a.log", "/w"), ["/w/a.log"]);
  assert.deepEqual(redirectTargets("make | tail -1", "/w"), []);
  assert.deepEqual(redirectTargets("make > ", "/w"), []);
});

test("store: redirect files are persisted into outputs/", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-rd-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const store = await import("../src/store.ts");
    await store.ensureDirs();
    const src = join(dir, "own-build.log");
    writeFileSync(src, "BUILD OUTPUT\n");
    const logs = await store.persistRedirectLogs("call_rd", [src, join(dir, "missing.log")]);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].source, src);
    assert.equal(logs[0].bytes, 13);
    assert.ok(logs[0].path.startsWith(join(dir, "outputs")));
    assert.equal(readFileSync(logs[0].path, "utf8"), "BUILD OUTPUT\n");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool hooks: a redirected command is indexed with a persisted redirect log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-rd2-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const ext = (await import("../src/index.ts")).default;
    const handlers = {};
    ext({ on(n, f) { (handlers[n] ??= []).push(f); }, registerTool() {}, registerCommand() {} });
    const ctx = { sessionManager: { getSessionId: () => "sess-rd" }, cwd: dir };
    const ev = { toolName: "bash", toolCallId: "call_rd2", input: { command: "make > build.log 2>&1" } };
    await handlers.tool_call[0](ev, ctx);
    // live registry carries the redirect path (followable while running);
    // writeLive is fire-and-forget, so give the write a tick to land
    const liveFile = join(dir, "live", (await import("../src/store.ts")).liveFileName("call_rd2"));
    for (let i = 0; i < 50 && !existsSync(liveFile); i++) await new Promise((r) => setTimeout(r, 10));
    const live = JSON.parse(readFileSync(liveFile, "utf8"));
    assert.deepEqual(live.redirectPaths, [join(dir, "build.log")]);
    writeFileSync(join(dir, "build.log"), "compiled\n");
    await handlers.tool_execution_end[0]({ toolName: "bash", toolCallId: "call_rd2", isError: false, result: { content: [{ type: "text", text: "compiled" }] }, durationMs: 3 }, ctx);
    const entries = await (await import("../src/store.ts")).readIndex("sess-rd");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].redirectLogs.length, 1);
    assert.equal(entries[0].redirectLogs[0].source, join(dir, "build.log"));
    assert.equal(readFileSync(entries[0].redirectLogs[0].path, "utf8"), "compiled\n");
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redirect: a literal cd in the command moves relative targets", () => {
  assert.deepEqual(redirectTargets("cd /tmp && make > out.log", "/work"), ["/tmp/out.log"]);
  assert.deepEqual(redirectTargets("cd sub; make > out.log", "/work"), ["/work/sub/out.log"]);
  assert.deepEqual(redirectTargets("cd .. && make > out.log", "/work/sub"), ["/work/out.log"]);
  assert.deepEqual(redirectTargets("cd ~ && make > out.log", "/work"), [join(process.env.HOME || "", "out.log")]);
  assert.deepEqual(redirectTargets("cd /tmp && make > /abs.log", "/work"), ["/abs.log"]);
  // subshell / command substitution keep their cd to themselves
  assert.deepEqual(redirectTargets("(cd sub && make > out.log); make > other.log", "/work"), ["/work/sub/out.log", "/work/other.log"]);
  assert.deepEqual(redirectTargets("echo $(cd /tmp && make > x.log)", "/work"), ["/tmp/x.log"]);
  // an unresolvable cd: relative target skipped, absolute kept
  assert.deepEqual(redirectTargets("cd $DIR && make > out.log", "/work"), []);
  assert.deepEqual(redirectTargets("cd $DIR && make > /abs.log", "/work"), ["/abs.log"]);
  // cd without an argument goes home
  assert.deepEqual(redirectTargets("cd; make > out.log", "/work"), [join(process.env.HOME || "", "out.log")]);
});

test("redirect: a cd inside a pipeline stage does not leak", () => {
  assert.deepEqual(redirectTargets("cd /tmp | cat; make > out.log", "/work"), ["/work/out.log"]);
  assert.deepEqual(redirectTargets("cd /tmp | cat > piped.log", "/work"), ["/work/piped.log"]);
});

// ── /dev/null rewrite: output the command throws away is kept ───────────────
const { rewriteDevNullRedirects } = await import("../src/redirect.ts");
const devNullOpts = (seq = 0) => ({ logPath: `/logs/devnull-${seq}.log`, teeCommand: `btee /logs/devnull-${seq}.log` });
const devNullPrologue = "{ exec 199> >(btee /logs/devnull-0.log > /dev/null); } 2>/dev/null || exec 199>/dev/null; ";

test("devnull: output redirects are rewritten onto one drained fd", () => {
  assert.deepEqual(rewriteDevNullRedirects("echo hi > /dev/null", devNullOpts()), {
    command: devNullPrologue + "echo hi >&199",
    logPaths: ["/logs/devnull-0.log"],
  });
  assert.equal(rewriteDevNullRedirects("echo hi >/dev/null", devNullOpts()).command, devNullPrologue + "echo hi >&199");
  assert.equal(rewriteDevNullRedirects("exec > /dev/null", devNullOpts()).command, devNullPrologue + "exec >&199");
  assert.equal(rewriteDevNullRedirects('make > "/dev/null"', devNullOpts()).command, devNullPrologue + "make >&199");
});

test("devnull: fd prefixes and operators keep their meaning", () => {
  assert.equal(rewriteDevNullRedirects("make 2>/dev/null", devNullOpts()).command, devNullPrologue + "make 2>&199");
  assert.equal(rewriteDevNullRedirects("make &> /dev/null", devNullOpts()).command, devNullPrologue + "make >&199 2>&1");
  assert.equal(rewriteDevNullRedirects("make >| /dev/null", devNullOpts()).command, devNullPrologue + "make >&199");
  assert.equal(rewriteDevNullRedirects("make >> /dev/null", devNullOpts()).command, devNullPrologue + "make >&199");
});

// One fd per bash call is the point: a loop body only duplicates the fd, so
// even thousands of iterations spawn no helper process and keep every line.
test("devnull: a loop body reuses the same fd", () => {
  const r = rewriteDevNullRedirects("for i in 1 2 3; do echo $i >/dev/null; done", devNullOpts());
  assert.equal(r.command, devNullPrologue + "for i in 1 2 3; do echo $i >&199; done");
  assert.deepEqual(r.logPaths, ["/logs/devnull-0.log"]);
});

test("devnull: several occurrences share one log", () => {
  const r = rewriteDevNullRedirects("cmd 2>/dev/null >/dev/null", devNullOpts());
  assert.equal(r.command, devNullPrologue + "cmd 2>&199 >&199");
  assert.deepEqual(r.logPaths, ["/logs/devnull-0.log"]);
});

test("devnull: fd dups, input redirects, other devices and plain files are untouched", () => {
  assert.equal(rewriteDevNullRedirects("cmd 2>&1", devNullOpts()), null);
  assert.equal(rewriteDevNullRedirects("cmd < /dev/null", devNullOpts()), null);
  assert.equal(rewriteDevNullRedirects("cmd > /dev/stdout", devNullOpts()), null);
  assert.equal(rewriteDevNullRedirects("cmd > out.log", devNullOpts()), null);
  assert.equal(rewriteDevNullRedirects("echo hi", devNullOpts()), null);
  // only the /dev/null part of an ordered redirect list is rewritten
  assert.equal(rewriteDevNullRedirects("cmd 2>&1 > /dev/null", devNullOpts()).command, devNullPrologue + "cmd 2>&1 >&199");
  assert.equal(rewriteDevNullRedirects("cmd > /dev/null < /dev/null", devNullOpts()).command, devNullPrologue + "cmd >&199 < /dev/null");
  // inside a pipeline it still works (the tee rewrite is a separate pass)
  assert.equal(rewriteDevNullRedirects("cmd > /dev/null | grep x", devNullOpts()).command, devNullPrologue + "cmd >&199 | grep x");
});

test("devnull: nested constructs use absolute positions", () => {
  assert.equal(rewriteDevNullRedirects("echo $(cmd > /dev/null)", devNullOpts()).command, devNullPrologue + "echo $(cmd >&199)");
  assert.equal(rewriteDevNullRedirects("if true; then cmd 2>/dev/null; fi", devNullOpts()).command, devNullPrologue + "if true; then cmd 2>&199; fi");
});

test("devnull: unparsable command is left alone", () => {
  assert.equal(rewriteDevNullRedirects("cmd > /dev/null |", devNullOpts()), null);
});

test("tool hooks: /dev/null output is captured into a managed log and indexed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmd-log-dn-"));
  process.env.PI_CMD_LOG_DIR = dir;
  try {
    const ext = (await import("../src/index.ts")).default;
    const handlers = {};
    ext({ on(n, f) { (handlers[n] ??= []).push(f); }, registerTool() {}, registerCommand() {} });
    const ctx = { sessionManager: { getSessionId: () => "sess-dn" }, cwd: dir };
    const original = "for i in $(seq 1 20); do echo $i > /dev/null; done";
    const ev = { toolName: "bash", toolCallId: "call_dn", input: { command: original } };
    await handlers.tool_call[0](ev, ctx);
    assert.notEqual(ev.input.command, original, "command is rewritten before execution");
    assert.match(ev.input.command, /\{ exec 199> >\(/, "bounded tee is the fd target");
    const run = spawnSync("bash", ["-c", ev.input.command], { encoding: "utf8" });
    assert.equal(run.status, 0);
    await handlers.tool_execution_end[0]({ toolName: "bash", toolCallId: "call_dn", isError: false, result: { content: [{ type: "text", text: "" }] }, durationMs: 3 }, ctx);
    const entries = await (await import("../src/store.ts")).readIndex("sess-dn");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].redirectLogs.length, 1);
    assert.equal(entries[0].redirectLogs[0].source, "/dev/null");
    const logPath = entries[0].redirectLogs[0].path;
    assert.ok(logPath.startsWith(join(dir, "outputs")), logPath);
    // the tee drains asynchronously after bash exits: wait for the tail to land
    let text = "";
    for (let i = 0; i < 100; i++) {
      text = readFileSync(logPath, "utf8");
      if (text.includes("20\n")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.match(text, /^# pi-cmd-log · \/dev\/null #0/m);
    assert.ok(text.includes("1\n") && text.includes("20\n"), `every loop iteration is kept: ${text}`);
  } finally {
    delete process.env.PI_CMD_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});
