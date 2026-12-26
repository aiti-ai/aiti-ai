import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = new URL("../cli/aiti-video-studio.mjs", import.meta.url).pathname;

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI gen-providers path/set/list work on an isolated data root", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-cli-genprov-"));
  const env = { AITI_VS_DATA_ROOT: root };

  const path = await run(["gen-providers", "path", "--json"], env);
  assert.equal(path.code, 0, path.stderr);
  const registryPath = JSON.parse(path.stdout.trim()).path;
  assert.match(registryPath, /generation-providers\.json$/);

  const file = join(root, "registry.json");
  writeFileSync(file, JSON.stringify({
    version: 1,
    providers: {
      mock: { models: [{ id: "card", kind: "image", adapter: "mock" }] },
      zhipu: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKeyVault: "zhipu-key", models: [{ id: "cogview-3-flash", kind: "image" }] },
    },
  }));

  const set = await run(["gen-providers", "set", file, "--json"], env);
  assert.equal(set.code, 0, set.stderr);
  const afterSet = JSON.parse(set.stdout.trim());
  assert.equal(afterSet.providers, 2);
  assert.equal(afterSet.models, 2);

  const list = await run(["gen-providers", "list", "--json"], env);
  assert.equal(list.code, 0, list.stderr);
  const rows = JSON.parse(list.stdout.trim()).models;
  assert.deepEqual(rows.map((r) => r.ref).sort(), ["mock/card", "zhipu/cogview-3-flash"]);
  const zhipu = rows.find((r) => r.ref === "zhipu/cogview-3-flash");
  assert.equal(zhipu.apiKeyVault, "zhipu-key");
});
