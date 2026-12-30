import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { runMcpAdapterDoctor } = await jiti.import("./mcp-adapter-doctor.ts");

test("doctor reports unavailable without the adapter package", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-doctor-missing-"));
  try {
    const result = await runMcpAdapterDoctor({ packageRoot: root, agentDir: join(root, "agent") });
    assert.deepEqual(result, { ok: false, reason: "unavailable" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor runs the adapter CLI, keeps its JSON result and tolerates exit code 1", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-doctor-fake-"));
  const pkg = join(root, "pkg");
  await mkdir(join(pkg, "dist"), { recursive: true });
  await writeFile(join(pkg, "dist", "config.js"), "export {};\n");
  await writeFile(join(pkg, "cli.js"), `
    console.log(JSON.stringify([
      { name: "ok-server", state: "ok", tools: 3, message: null },
      { name: "needs-server", state: "needs-auth", tools: null, message: "sign-in required", ignoredSettings: "old key" },
    ]));
    process.exitCode = 1;
  `);
  try {
    const result = await runMcpAdapterDoctor({ packageRoot: pkg, agentDir: join(root, "agent"), homeDir: root, cwd: root, timeoutMs: 5000 });
    assert.deepEqual(result, {
      ok: true,
      results: [
        { name: "ok-server", state: "ok", tools: 3 },
        { name: "needs-server", state: "needs-auth", tools: null, message: "sign-in required", ignoredSettings: "old key" },
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor kills a hung CLI at its timeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-doctor-hang-"));
  const pkg = join(root, "pkg");
  await mkdir(join(pkg, "dist"), { recursive: true });
  await writeFile(join(pkg, "dist", "config.js"), "export {};\n");
  await writeFile(join(pkg, "cli.js"), "setTimeout(() => {}, 60_000);\n");
  try {
    const result = await runMcpAdapterDoctor({ packageRoot: pkg, agentDir: join(root, "agent"), homeDir: root, cwd: root, timeoutMs: 100 });
    assert.deepEqual(result, { ok: false, reason: "timeout" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
