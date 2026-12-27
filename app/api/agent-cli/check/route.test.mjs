import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const home = mkdtempSync(join(tmpdir(), "agent-cli-check-"));
process.env.PI_WEB_AGENT_CLI_DIR = join(home, "shared");
process.env.PI_WEB_DATA_DIR = join(home, "data");

const counter = join(home, "probe-count");
const script = join(home, "fake-cli.mjs");
writeFileSync(
  script,
  `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(counter)}, "x");\nconsole.log("fake-cli 1.2.3");\n`,
);

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { POST } = await jiti.import("./route.ts");

globalThis.__sessionProviders ??= new Map();
globalThis.__sessionProviders.set("test/fake", {
  type: "test/fake",
  label: "Fake",
  maxCapabilities: {},
  cli: {
    program: process.execPath,
    programArgs: [script],
    versionArgs: [],
    release: { kind: "none" },
    update: { kind: "self", args: ["update"] },
  },
});

const req = (body) =>
  new Request("http://127.0.0.1/api/agent-cli/check", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });

const probes = () => {
  try {
    return readFileSync(counter, "utf8").length;
  } catch {
    return 0;
  }
};

test.after(() => rmSync(home, { recursive: true, force: true }));

test("a check probes the declared CLI once and reports its version and plan", async () => {
  const res = await POST(req());
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.clis.length, 1);
  const [cli] = data.clis;
  assert.equal(cli.installedVersion, "1.2.3");
  assert.equal(cli.state, "unknown");
  assert.equal(cli.update.runnable, true);
  assert.match(cli.update.command, /update$/);
  assert.equal(probes(), 1);
});

test("an unchanged CLI is served from cache and force probes again", async () => {
  await POST(req({}));
  assert.equal(probes(), 1);
  await POST(req({ force: true }));
  assert.equal(probes(), 2);
});

test("provider filtering keeps unrelated backends out", async () => {
  const res = await POST(req({ providerTypes: ["no/such"] }));
  const data = await res.json();
  assert.deepEqual(data.clis, []);
  assert.equal(probes(), 2);
});

test("a single-backend check does not make a full check look fresh", async () => {
  // A second, distinct executable (missing on purpose): grouping is per
  // executable, so sharing process.execPath would merge the two providers.
  globalThis.__sessionProviders.set("test/other", {
    type: "test/other",
    label: "Other",
    maxCapabilities: {},
    cli: { program: "/nonexistent/other-cli", release: { kind: "none" } },
  });
  try {
    await POST(req({ providerTypes: ["test/fake"], force: true }));
    const res = await POST(req({}));
    const data = await res.json();
    // A partial cache would answer with the one CLI it already knows.
    assert.equal(data.clis.length, 2);
    assert.ok(data.clis.some((c) => c.providerTypes.includes("test/other")));
  } finally {
    globalThis.__sessionProviders.delete("test/other");
  }
});

test("the check endpoint requires JSON", async () => {
  const res = await POST(new Request("http://127.0.0.1/api/agent-cli/check", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "text/plain" },
    body: "{}",
  }));
  assert.equal(res.status, 415);
});
