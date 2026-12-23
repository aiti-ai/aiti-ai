import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { runCommand } from "../src/exec.mjs";
import { installCommand, installPiWeb, npmGlobalPrefix, userLocalBin } from "../src/install.mjs";

/** A backoff sleep that only ever ends through the abort signal. */
function abortableSleep(sleeps) {
  return (ms, _value, { signal }) =>
    new Promise((_resolve, reject) => {
      sleeps.push(ms);
      const stop = () => reject(Object.assign(new Error("AbortError"), { name: "AbortError" }));
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
}

test("Ctrl-C during the backoff cancels the install loop instead of retrying forever", async () => {
  const controller = new AbortController();
  const sleeps = [];
  let attempts = 0;
  const run = installPiWeb({
    manager: "npm",
    retries: Infinity,
    run: async () => {
      attempts += 1;
      return { code: 1, stderr: "npm ERR! network unreachable" };
    },
    sleepFn: abortableSleep(sleeps),
    log: () => {},
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(run, /cancelled/);
  assert.equal(attempts, 1);
  assert.deepEqual(sleeps, [1000]);
});

test("an already-cancelled signal stops before the first attempt", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    installPiWeb({
      manager: "bun",
      run: async () => {
        throw new Error("must not run");
      },
      sleepFn: async () => {},
      log: () => {},
      signal: controller.signal,
    }),
    /cancelled/,
  );
});

test("without a signal the loop still honours the retry budget", async () => {
  const sleeps = [];
  let attempts = 0;
  await assert.rejects(
    installPiWeb({
      manager: "npm",
      retries: 3,
      run: async () => {
        attempts += 1;
        return { code: 1 };
      },
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
    }),
    /failed after 3 attempt/,
  );
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
});

test("npm installs redirect to a user prefix when the global one is not writable", () => {
  assert.deepEqual(installCommand("npm", { prefix: "/home/u/.local", registry: "https://r.example" }), {
    cmd: "npm",
    args: ["install", "-g", "--prefix", "/home/u/.local", "@aiti-ai/pi-web@latest", "--registry", "https://r.example"],
  });
  assert.deepEqual(installCommand("npm"), { cmd: "npm", args: ["install", "-g", "@aiti-ai/pi-web@latest"] });
  const bun = installCommand("bun", { prefix: "/home/u/.local" });
  assert.ok(!bun.args.includes("--prefix"), "bun's global dir is per-user already");
});

test("npmGlobalPrefix reads the last line of `npm prefix -g`; userLocalBin follows XDG", async () => {
  assert.equal(await npmGlobalPrefix({ run: async () => ({ code: 0, stdout: "\n/usr\n" }) }), "/usr");
  assert.equal(await npmGlobalPrefix({ run: async () => ({ code: 1, stdout: "" }) }), null);
  assert.equal(userLocalBin({ env: {}, home: "/home/u" }), join("/home/u", ".local", "bin"));
  assert.equal(userLocalBin({ env: { XDG_DATA_HOME: "/d" }, home: "/home/u" }), join("/d", "bin"));
});

test("runCommand never rejects, even for a spawn that throws synchronously", async () => {
  const missing = await runCommand("definitely-not-a-command-xyz", ["--version"]);
  assert.equal(missing.code, -1);
  assert.match(String(missing.stderr), /ENOENT|not recognized|EINVAL/);
});

test("runCommand forwards an explicit verbatim flag and wraps a .cmd shim in cmd.exe", async () => {
  const seen = [];
  const fake = (cmd, args, options) => {
    seen.push({ cmd, args, options });
    const { EventEmitter } = require("node:events");
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => child.emit("exit", 0));
    return child;
  };
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  await runCommand("C:\\n\\pi-web.cmd", ["stop"], { spawnFn: fake, windowsVerbatimArguments: true });
  assert.equal(seen[0].options.windowsVerbatimArguments, true);
  assert.ok(seen[0].cmd.toLowerCase().endsWith("cmd.exe"), seen[0].cmd);
  assert.equal(seen[0].args[3], '"C:\\n\\pi-web.cmd stop"');
  await runCommand("/bin/true", [], { spawnFn: fake });
  assert.equal(seen[1].options.windowsVerbatimArguments, false);
});

test("install progress mirrors each attempt for the status window", async () => {
  const phases = [];
  await assert.rejects(
    installPiWeb({
      manager: "npm",
      retries: 2,
      run: async () => ({ code: 1, stderr: "boom" }),
      sleepFn: async () => {},
      log: () => {},
      onProgress: (patch) => phases.push(patch.phase),
    }),
    /failed after 2 attempt/,
  );
  assert.deepEqual(phases, ["installing", "retrying", "installing", "failed"]);
  const ok = [];
  await installPiWeb({ manager: "npm", run: async () => ({ code: 0 }), sleepFn: async () => {}, log: () => {}, onProgress: (patch) => ok.push(patch.phase) });
  assert.deepEqual(ok, ["installing", "done"]);
});
