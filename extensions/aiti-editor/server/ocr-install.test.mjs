/**
 * aiti-editor · OCR auto-install plan/job tests.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/server/ocr-install.test.mjs
 *
 * The install endpoint must be safe and predictable on every platform, so the whole
 * decision matrix is a pure function and is tested without touching the machine:
 * which package manager, whether sudo is prefixed, when only language data is needed,
 * and when automation must stop and hand over to the AI helper.
 */
import assert from "node:assert/strict";
import test from "node:test";

const mod = await import("./ocr-install.ts");
const { planOcrInstall, runOcrInstall } = mod;

const base = {
  platform: "linux",
  uid: 1000,
  canSudo: true,
  hasBin: false,
  hasChiSim: false,
  mcpConfigured: false,
  packageManagers: ["apt-get"],
  hasBrew: false,
  hasWinget: false,
};

const cmdSteps = (plan) => plan.steps.filter((s) => s.kind === "cmd");
const argvOf = (step) => [step.cmd, ...step.args].join(" ");

test("plan: apt with passwordless sudo refreshes lists then installs tesseract", () => {
  const plan = planOcrInstall({ ...base });
  assert.equal(plan.error, undefined);
  assert.deepEqual(plan.steps.map((s) => s.id), ["apt-update", "engine", "lang-data"]);
  assert.equal(plan.steps[0].fatal, false); // a failed update must not stop the install
  assert.match(argvOf(cmdSteps(plan)[0]), /^sudo apt-get update/);
  assert.match(argvOf(cmdSteps(plan)[1]), /^sudo apt-get install -y --no-install-recommends tesseract-ocr$/);
});

test("plan: root runs the package manager directly (no sudo)", () => {
  const plan = planOcrInstall({ ...base, uid: 0 });
  assert.match(argvOf(cmdSteps(plan)[0]), /^apt-get update/);
  assert.match(argvOf(cmdSteps(plan)[1]), /^apt-get install/);
});

test("plan: without passwordless sudo it stops and hands over a manual command", () => {
  const plan = planOcrInstall({ ...base, canSudo: false });
  assert.match(String(plan.error), /privileges|sudo/i);
  assert.equal(plan.steps.length, 0);
  assert.match(plan.manual[0], /apt-get install .*tesseract-ocr/);
});

test("plan: missing language data only needs the privilege-free lang-data step", () => {
  const plan = planOcrInstall({ ...base, hasBin: true, canSudo: false });
  assert.equal(plan.error, undefined);
  assert.deepEqual(plan.steps.map((s) => s.id), ["lang-data"]);
});

test("plan: already usable / MCP configured → nothing to run", () => {
  assert.match(String(planOcrInstall({ ...base, hasBin: true, hasChiSim: true }).hint), /already/i);
  const mcp = planOcrInstall({ ...base, mcpConfigured: true });
  assert.equal(mcp.steps.length, 0);
  assert.match(String(mcp.hint), /MCP/);
});

test("plan: every Linux package manager maps to its own engine command", () => {
  const cases = {
    "apt-get": /apt-get install/,
    dnf: /^sudo dnf install -y tesseract/,
    yum: /^sudo yum install -y tesseract/,
    pacman: /^sudo pacman -S --noconfirm --needed tesseract/,
    apk: /^sudo apk add --no-cache tesseract-ocr/,
    zypper: /^sudo zypper --non-interactive install tesseract-ocr/,
  };
  for (const [pm, re] of Object.entries(cases)) {
    const plan = planOcrInstall({ ...base, packageManagers: [pm] });
    const engine = cmdSteps(plan).find((s) => s.id === "engine");
    assert.ok(engine, pm + " has an engine step");
    assert.match(argvOf(engine), re, pm);
  }
});

test("plan: macOS uses brew, Windows uses winget, unknown platforms stop", () => {
  const mac = planOcrInstall({ ...base, platform: "darwin", hasBrew: true, packageManagers: [] });
  assert.match(argvOf(cmdSteps(mac)[0]), /^brew install tesseract$/);
  const win = planOcrInstall({ ...base, platform: "win32", hasWinget: true, packageManagers: [] });
  assert.match(argvOf(cmdSteps(win)[0]), /^winget install --id UB-Mannheim\.TesseractOCR/);
  const other = planOcrInstall({ ...base, platform: "aix", packageManagers: [] });
  assert.match(String(other.error), /Unsupported platform/);
});

test("windows: candidate paths cover machine-wide and per-user installs", () => {
  const paths = mod.windowsTesseractCandidates({ ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" });
  assert.deepEqual(paths, [
    "C:\\PF\\Tesseract-OCR\\tesseract.exe",
    "C:\\PF86\\Tesseract-OCR\\tesseract.exe",
    "C:\\Users\\u\\AppData\\Local\\Programs\\Tesseract-OCR\\tesseract.exe",
  ]);
});

test("job: streams steps and finishes ok when status turns available", async () => {
  const events = [];
  const done = await runOcrInstall("/tmp/x", (ev) => events.push(ev), {
    probeEnv: async () => ({ ...base, hasBin: true }),
    runCmd: async () => ({ code: 0 }),
    ensureLangData: async () => ({ ok: true }),
    status: async () => ({ available: true, provider: "tesseract", langs: ["chi_sim", "eng"], mcpConfigured: false, bin: "/usr/bin/tesseract" }),
  });
  assert.equal(done.ok, true);
  assert.equal(events[0].type, "open");
  assert.ok(events.some((e) => e.type === "step" && e.id === "lang-data"));
  assert.equal(events.at(-1).type, "done");
});

test("job: a fatal command failure ends the job with its exit code", async () => {
  const done = await runOcrInstall("/tmp/x", () => {}, {
    probeEnv: async () => ({ ...base }),
    runCmd: async () => ({ code: 1 }),
    ensureLangData: async () => ({ ok: true }),
    status: async () => ({ available: false, provider: "none", langs: [], mcpConfigured: false, bin: null }),
  });
  assert.equal(done.ok, false);
  assert.match(String(done.error), /failed \(exit 1\)/);
});

test("job: a non-fatal step failure keeps going", async () => {
  let calls = 0;
  const done = await runOcrInstall("/tmp/x", () => {}, {
    probeEnv: async () => ({ ...base }),
    runCmd: async () => { calls++; return calls === 1 ? { code: 100 } : { code: 0 }; },
    ensureLangData: async () => ({ ok: true }),
    status: async () => ({ available: true, provider: "tesseract", langs: ["chi_sim"], mcpConfigured: false, bin: "/usr/bin/tesseract" }),
  });
  assert.equal(done.ok, true);
  assert.equal(calls, 2); // apt-update failed, engine still ran
});

test("job: language-data failure is reported as its own reason", async () => {
  const done = await runOcrInstall("/tmp/x", () => {}, {
    probeEnv: async () => ({ ...base, hasBin: true }),
    runCmd: async () => ({ code: 0 }),
    ensureLangData: async () => ({ ok: false, error: "download failed" }),
    status: async () => ({ available: true, provider: "tesseract", langs: ["eng"], mcpConfigured: false, bin: "/usr/bin/tesseract" }),
  });
  assert.equal(done.ok, false);
  assert.match(String(done.error), /download failed/);
});

test("job: a plan hard stop logs the manual command", async () => {
  const events = [];
  const done = await runOcrInstall("/tmp/x", (ev) => events.push(ev), {
    probeEnv: async () => ({ ...base, canSudo: false }),
    runCmd: async () => ({ code: 0 }),
    ensureLangData: async () => ({ ok: true }),
    status: async () => ({ available: false, provider: "none", langs: [], mcpConfigured: false, bin: null }),
  });
  assert.equal(done.ok, false);
  assert.ok(events.some((e) => e.type === "log" && /Manual: .*apt-get install/.test(e.line)));
});
