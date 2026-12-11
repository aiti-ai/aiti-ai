/**
 * Tests for the Bun-native PTY shim (lib/pty-bun.ts).
 *
 * `node --test` only checks the capability probe: the shim is inert off Bun, where
 * lib/terminal-manager.ts keeps loading node-pty. To exercise the real PTY path:
 *
 *   bun test lib/pty-bun.test.mjs
 *
 * Bun's PTY is openpty() on Linux/macOS and ConPTY on Windows, so the same cases run on all three.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isBunPtyAvailable, spawnBunPty } from "./pty-bun.ts";

const bunPtyAvailable = isBunPtyAvailable();
const bunOnly = bunPtyAvailable
  ? {}
  : { skip: "Bun's native PTY (Bun.Terminal) only exists when the process runs on Bun" };

/** Shell that behaves predictably when spawned without arguments. */
function shell() {
  return process.platform === "win32"
    ? { file: process.env.ComSpec ?? "cmd.exe", args: [] }
    : { file: process.env.SHELL || "/bin/sh", args: [] };
}

function record(pty) {
  const state = { output: "", exit: null, writes: 0, resizes: 0 };
  pty.onData((data) => {
    state.output += data;
  });
  pty.onExit((event) => {
    state.exit = event;
  });
  return {
    state,
    async waitFor(predicate, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) await delay(50);
    },
    async waitForOutput(text, timeoutMs = 10_000) {
      await this.waitFor(() => state.output.includes(text), timeoutMs);
    },
  };
}

test("isBunPtyAvailable is true only when Bun exposes Bun.Terminal", () => {
  const bun = globalThis.Bun;
  const expected = typeof bun === "object" && bun !== null && typeof bun.Terminal === "function" && typeof bun.spawn === "function";
  assert.equal(bunPtyAvailable, expected);
});

test("the shim streams a shell's output and reports its exit code", bunOnly, async () => {
  const marker = `PTY-OUTPUT-${randomUUID().slice(0, 8)}`;
  const target = shell();
  const command = process.platform === "win32" ? ["/c", `echo ${marker}`] : ["-c", `echo ${marker}`];
  const pty = spawnBunPty(target.file, command, { cols: 80, rows: 24, env: { ...process.env } });
  const recorder = record(pty);
  await recorder.waitFor(() => recorder.state.exit !== null);
  assert.ok(recorder.state.output.includes(marker), `expected ${marker} in output, got: ${JSON.stringify(recorder.state.output.slice(-200))}`);
  assert.equal(recorder.state.exit?.exitCode, 0);
});

test("writing to the shim reaches the shell", bunOnly, async () => {
  const file = join(tmpdir(), `pty-shim-${randomUUID().slice(0, 8)}.txt`);
  if (existsSync(file)) rmSync(file);
  const pty = spawnBunPty(shell().file, [], { cols: 80, rows: 24, env: { ...process.env } });
  const recorder = record(pty);
  await delay(500);
  // Writing a file from the shell proves the bytes arrived, without depending on the locale
  // of whatever banner the shell prints.
  pty.write(`echo ok> "${file}"\r`);
  await recorder.waitFor(() => existsSync(file), 10_000);
  const created = existsSync(file);
  pty.kill("SIGKILL");
  if (created) rmSync(file);
  assert.ok(created, `shell never wrote ${file}; output was: ${JSON.stringify(recorder.state.output.slice(-200))}`);
});

test("resize reaches the terminal (POSIX stty)", { ...bunOnly, skip: bunOnly.skip ?? (process.platform === "win32" ? "cmd.exe has no portable size query; ConPTY resize is covered by the Windows smoke run" : false) }, async () => {
  const pty = spawnBunPty(shell().file, [], { cols: 80, rows: 24, env: { ...process.env } });
  const recorder = record(pty);
  await delay(500);
  pty.resize(132, 40);
  await delay(200);
  pty.write("stty size\r");
  await recorder.waitForOutput("40 132");
  pty.kill("SIGKILL");
  assert.ok(recorder.state.output.includes("40 132"), `stty size did not see the resize: ${JSON.stringify(recorder.state.output.slice(-200))}`);
});

test("kill terminates the shell and fires onExit once", bunOnly, async () => {
  const pty = spawnBunPty(shell().file, [], { cols: 80, rows: 24, env: { ...process.env } });
  const recorder = record(pty);
  let exitEvents = 0;
  pty.onExit(() => {
    exitEvents += 1;
  });
  await delay(400);
  pty.kill("SIGKILL");
  await recorder.waitFor(() => recorder.state.exit !== null, 10_000);
  assert.ok(recorder.state.exit !== null, "onExit never fired after kill");
  const after = exitEvents;
  await delay(300);
  assert.equal(exitEvents, after, "onExit fired more than once");
});
// Bun resolves `exited` a millisecond or two before the terminal's last data callback, so the
// shim drains before closing the PTY. Without that, short-lived commands lost their tail.
const posixOnly = bunOnly.skip ?? (process.platform === "win32" ? "the ordering probe relies on POSIX sh output buffering" : false);

test("onExit never fires before the shell's last bytes arrive", { ...bunOnly, skip: posixOnly }, async () => {
  for (let round = 0; round < 15; round++) {
    const marker = `TAIL${round}END`;
    const pty = spawnBunPty("/bin/sh", ["-c", `printf AAAA; printf BBBB; printf ${marker}`], { cols: 80, rows: 24, env: { ...process.env } });
    const recorder = record(pty);
    await recorder.waitFor(() => recorder.state.exit !== null);
    assert.ok(
      recorder.state.output.includes(marker),
      `round ${round}: output was truncated at exit: ${JSON.stringify(recorder.state.output)}`,
    );
  }
});

test("a finished terminal releases its file descriptors", { ...bunOnly, skip: posixOnly ?? (existsSync("/proc/self/fd") ? false : "needs /proc") }, async () => {
  const countFds = () => readdirSync("/proc/self/fd").length;
  const before = countFds();
  for (let round = 0; round < 12; round++) {
    const pty = spawnBunPty("/bin/sh", ["-c", "true"], { cols: 80, rows: 24, env: { ...process.env } });
    await new Promise((resolve) => pty.onExit(() => resolve()));
  }
  await delay(200);
  const grown = countFds() - before;
  assert.ok(grown < 4, `12 finished terminals leaked ${grown} file descriptors`);
});

test("a spawn failure closes the PTY and surfaces the error", { ...bunOnly, skip: posixOnly ?? (existsSync("/proc/self/fd") ? false : "needs /proc") }, async () => {
  const before = readdirSync("/proc/self/fd").length;
  assert.throws(
    () => spawnBunPty("/definitely-not-a-shell", [], { cols: 80, rows: 24, env: { ...process.env } }),
    /ENOENT|no such file/i,
  );
  await delay(200);
  const grown = readdirSync("/proc/self/fd").length - before;
  assert.ok(grown < 4, `a failed spawn leaked ${grown} file descriptors`);
});
