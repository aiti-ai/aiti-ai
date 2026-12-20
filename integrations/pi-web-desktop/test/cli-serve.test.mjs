// End-to-end plumbing of the service flags through the real CLI parser and
// lifecycle modules, with a fake pi-web (no Next.js, no pi data directory).
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/cli.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

test("--serve start -> status -> stop through the CLI", async (t) => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-cli-"));
  const fixture = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "fake-pi-web.mjs");
  const previousState = process.env.PI_WEB_DESKTOP_STATE_DIR;
  const previousFake = process.env.FAKE_PI_WEB_DIR;
  process.env.PI_WEB_DESKTOP_STATE_DIR = dir;
  process.env.FAKE_PI_WEB_DIR = dir;
  t.after(() => {
    const pidFile = join(dir, `server-${port}.pid`);
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    if (previousState === undefined) delete process.env.PI_WEB_DESKTOP_STATE_DIR;
    else process.env.PI_WEB_DESKTOP_STATE_DIR = previousState;
    if (previousFake === undefined) delete process.env.FAKE_PI_WEB_DIR;
    else process.env.FAKE_PI_WEB_DIR = previousFake;
  });

  const common = ["--serve-port", String(port), "--pi-web-cli", fixture, "--runtime", "auto", "--wait", "5"];
  assert.equal(await run(["--serve", "start", "--no-window", "--url", `http://127.0.0.1:${port}/`, ...common]), 0);

  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(await run(["--serve", "status", ...common]), 0);
  } finally {
    console.log = original;
  }
  assert.match(lines.join("\n"), new RegExp(`127\\.0\\.0\\.1:${port}.*up`));

  assert.equal(await run(["--serve", "stop", ...common]), 0);
  // The stop went through pi-web's own `stop` (which removes the fixture's pid
  // file); a silent fallback to killing the pid would leave the file behind.
  assert.equal(existsSync(join(dir, `server-${port}.pid`)), false, "pi-web stop must be tried first");
  // Nothing is left to stop: the second stop must say so with its exit code.
  assert.equal(await run(["--serve", "stop", ...common]), 1);
  assert.equal(readFileSync(join(dir, "servers.json"), "utf8").includes(String(port)), false);
});

test("--home is one window per title: a second run hands off and exits 0", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-home-"));
  const previous = process.env.PI_WEB_DESKTOP_STATE_DIR;
  process.env.PI_WEB_DESKTOP_STATE_DIR = dir;
  const previousShell = process.env.PI_WEB_DESKTOP_UNDER_SHELL;
  process.env.PI_WEB_DESKTOP_UNDER_SHELL = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_DESKTOP_STATE_DIR;
    else process.env.PI_WEB_DESKTOP_STATE_DIR = previous;
    if (previousShell === undefined) delete process.env.PI_WEB_DESKTOP_UNDER_SHELL;
    else process.env.PI_WEB_DESKTOP_UNDER_SHELL = previousShell;
  });
  const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "pi-web-desktop.mjs");
  // The env marker says "spawned by the shell": bare runs would detach the
  // shell instead of serving the home UI.
  const first = spawn(process.execPath, [bin, "--home"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PI_WEB_DESKTOP_UNDER_SHELL: "1" },
  });
  const lines = [];
  const seen = new Promise((resolve) => {
    createInterface({ input: first.stdout }).on("line", (line) => {
      lines.push(line);
      if (/"t":"launcher"/.test(line)) resolve();
    });
  });
  t.after(() => { const ok = first.kill("SIGKILL"); console.error("DIAG-KILL pid=" + first.pid + " ok=" + ok); });
  await seen;
  assert.match(lines.join("\n"), /"t":"launcher"/);
  // The second run finds the slot taken: it hands "show" over and returns 0.
  const errors = [];
  const original = console.error;
  console.error = (line) => errors.push(String(line));
  try {
    assert.equal(await run(["--home"]), 0);
  } finally {
    console.error = original;
  }
  assert.match(errors.join("\n"), /already open/);
});
