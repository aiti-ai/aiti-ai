import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { resolveAgentDirectories } from "./agent-directories.ts";

function fixture(options) {
  const dirs = new Set(options.dirs ?? []);
  const files = new Set(options.files ?? []);
  const fileText = new Map(Object.entries(options.fileText ?? {}));
  const bins = options.bins ?? {};
  return {
    exists: (path) => dirs.has(path) || files.has(path),
    isDirectory: (path) => dirs.has(path),
    which: (bin) => bins[bin] ?? null,
    realpath: (path) => path,
    readFile: (path) => {
      const text = fileText.get(path);
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
  };
}

const home = join(process.cwd(), "fixture-home");

test("pi: default dirs, stable order, install package root", () => {
  const agentDir = join(home, ".pi", "agent");
  const cliDir = join(home, "node_modules", "@earendil-works", "pi-coding-agent");
  const cli = join(cliDir, "dist", "cli.js");
  const f = fixture({
    dirs: [agentDir, join(agentDir, "skills"), join(agentDir, "sessions"), join(agentDir, "logs"), cliDir],
    files: [cli, join(cliDir, "package.json")],
  });
  const out = resolveAgentDirectories("pi", {
    home,
    env: { PI_WEB_PI_CLI: cli },
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
    pkgDir: home,
  });
  assert.deepEqual(out, [
    { kind: "config", path: agentDir },
    { kind: "install", path: cliDir },
    { kind: "skills", path: join(agentDir, "skills") },
    { kind: "sessions", path: join(agentDir, "sessions") },
    { kind: "logs", path: join(agentDir, "logs") },
  ]);
});

test("pi: PI_CODING_AGENT_DIR expands ~", () => {
  const agentDir = join(home, "custom-agent");
  const f = fixture({ dirs: [agentDir] });
  const out = resolveAgentDirectories("pi", {
    home,
    env: { PI_CODING_AGENT_DIR: "~/custom-agent" },
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out, [{ kind: "config", path: agentDir }]);
});

test("qodercn: home layout and CLI fallback", () => {
  const cfg = join(home, ".qoder-cn");
  const cliDir = join(cfg, "bin", "qoderclicn");
  const cli = join(cliDir, "qoderclicn");
  const f = fixture({
    dirs: [cfg, join(cfg, "projects"), cliDir],
    files: [cli, join(home, "package.json")],
    bins: { qoderclicn: cli },
  });
  const out = resolveAgentDirectories("qodercn", {
    home,
    env: {},
    platform: process.platform,
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out, [
    { kind: "config", path: cfg },
    { kind: "install", path: cliDir },
    { kind: "sessions", path: join(cfg, "projects") },
  ]);
});

test("claude: CLAUDE_CONFIG_DIR overrides every derived dir", () => {
  const cfg = join(home, "claude-config");
  const f = fixture({ dirs: [cfg, join(cfg, "skills"), join(cfg, "projects"), join(cfg, "debug")] });
  const out = resolveAgentDirectories("claude", {
    home,
    env: { CLAUDE_CONFIG_DIR: cfg },
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out.map((entry) => entry.kind), ["config", "skills", "sessions", "logs"]);
  assert.equal(out[0].path, cfg);
});

test("codex: CODEX_HOME + legacy log dir", () => {
  const cfg = join(home, "codex-home");
  const f = fixture({ dirs: [cfg, join(cfg, "sessions"), join(cfg, "log")] });
  const out = resolveAgentDirectories("codex", {
    home,
    env: { CODEX_HOME: cfg },
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out, [
    { kind: "config", path: cfg },
    { kind: "sessions", path: join(cfg, "sessions") },
    { kind: "logs", path: join(cfg, "log") },
  ]);
});

test("extension data dir is appended last when extId is known", () => {
  const cfg = join(home, ".qoder-cn");
  const data = join(home, "data", "aiti-qoder-agent");
  const f = fixture({ dirs: [cfg, data] });
  const out = resolveAgentDirectories("qodercn", {
    home,
    env: {},
    extId: "aiti-qoder-agent",
    dataRoot: join(home, "data"),
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out, [
    { kind: "config", path: cfg },
    { kind: "data", path: data },
  ]);
});

test("missing directories are hidden", () => {
  const cfg = join(home, ".novel-agent");
  const f = fixture({ dirs: [cfg] });
  const out = resolveAgentDirectories("novel-agent", {
    home,
    env: {},
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out, [{ kind: "config", path: cfg }]);
});

test("duplicate paths keep the first kind", () => {
  const data = join(home, ".local", "share", "devin", "cli");
  const f = fixture({ dirs: [data, join(data, "logs")] });
  const out = resolveAgentDirectories("devin", {
    home,
    env: {},
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out.map((entry) => entry.kind), ["config", "logs"]);
  assert.equal(out.filter((entry) => entry.path === data).length, 1);
});

test("unknown agent never throws and resolves .<agent>", () => {
  const cfg = join(home, ".mystery");
  const f = fixture({ dirs: [cfg] });
  const out = resolveAgentDirectories("mystery", {
    home,
    env: {},
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  assert.deepEqual(out, [{ kind: "config", path: cfg }]);
});

test("windows .cmd shim resolves to the package root", { skip: process.platform !== "win32" }, () => {
  const cliDir = join(home, "npm", "node_modules", "@scope", "agent");
  const shim = join(home, "npm", "agent.cmd");
  const entry = join(cliDir, "cli.js");
  const text = `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\@scope\\agent\\cli.js" %*\r\n)`;
  const f = fixture({
    dirs: [join(home, ".claude"), cliDir],
    files: [shim, entry, join(cliDir, "package.json")],
    fileText: { [shim]: text },
    bins: { claude: shim },
  });
  const out = resolveAgentDirectories("claude", {
    home,
    env: {},
    platform: "win32",
    exists: f.exists,
    isDirectory: f.isDirectory,
    which: f.which,
    realpath: f.realpath,
    readFile: f.readFile,
  });
  const install = out.find((entry) => entry.kind === "install");
  assert.equal(install?.path, cliDir);
});
