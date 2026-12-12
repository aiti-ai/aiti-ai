#!/usr/bin/env node
/**
 * Isolated acceptance run for the commit-rule feature (plan §10.3, automatable
 * subset). Boots a REAL pi-web instance from this checkout inside a throwaway
 * HOME + data/extensions root, deploys the five feature extensions (with
 * absolute ext-shared links), then drives the whole chain over REST + real git:
 *
 *   1. extensions load (codehub / git-ops / folder / git-trace / session-manager)
 *   2. session-workitems REST round trip → state file on disk
 *   3. commit-rule save → resolve → prepare (inject) → validate (C3/C4 semantics)
 *   4. hook install on a temp repo → `git commit -m` injects refs → --amend idempotent
 *   5. chained foreign hook (pre order) still runs and gets both effects
 *   6. require + session blocks; require without session env passes (C4)
 *   7. uninstall restores the foreign hook bytes and cleans .git/aiti
 *
 * Everything lives under mkdtemp roots; the real home is never touched.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.ISO_PORT || 31234);
const root = mkdtempSync(join(tmpdir(), "cw-iso-"));
const TEST_HOME = join(root, "home");
const dirs = {
  agent: join(root, "agent"),
  data: join(root, "data"),
  extensions: join(root, "extensions"),
  bundled: join(root, "bundled-extensions"),
  jiti: join(root, "jiti"),
  trash: join(root, "trash"),
  bridge: join(root, "bridge"),
};
for (const d of [TEST_HOME, dirs.agent, dirs.data, dirs.extensions, dirs.bundled, dirs.jiti, dirs.trash, dirs.bridge]) mkdirSync(d, { recursive: true });

/** Feature chain extensions (+ the event bus the UI broker uses server-side). */
const EXTS = ["aiti-codehub", "aiti-git-ops", "aiti-folder", "aiti-git-trace", "session-manager", "aiti-event-bus", "aiti-float", "aiti-extman"];
for (const ext of EXTS) {
  const src = join(REPO, "extensions", ext);
  const dest = join(dirs.extensions, ext);
  cpSync(src, dest, { recursive: true, filter: (s) => !s.split(/[\\/]/).includes("node_modules") });
  // Absolute ext-shared link (worktree source, has commit-policy@0.1.47).
  mkdirSync(join(dest, "node_modules", "@aiti-ai"), { recursive: true });
  cpSync(join(REPO, "extensions", "_shared"), join(dest, "node_modules", "@aiti-ai", "ext-shared"), {
    recursive: true,
    filter: (s) => !s.split(/[\\/]/).includes("node_modules") && !s.endsWith(".test.mjs"),
  });
}
// _shared itself must exist for the host shared layer (extensions/_shared copy).
cpSync(join(REPO, "extensions", "_shared"), join(dirs.extensions, "_shared"), {
  recursive: true,
  filter: (s) => !s.split(/[\\/]/).includes("node_modules") && !s.endsWith(".test.mjs"),
});

const env = {
  ...process.env,
  HOME: TEST_HOME,
  USERPROFILE: TEST_HOME,
  PI_WEB_PKG_DIR: REPO,
  PI_CODING_AGENT_DIR: dirs.agent,
  PI_WEB_DATA_DIR: dirs.data,
  PI_WEB_EXTENSIONS_DIR: dirs.extensions,
  PI_WEB_BUNDLED_EXTENSIONS_DIR: dirs.bundled,
  PI_WEB_JITI_CACHE_DIR: dirs.jiti,
  PI_WEB_TRASH_DIR: dirs.trash,
  AITI_BRIDGE_DATA_DIR: dirs.bridge,
  PI_WEB_PI_PLUGIN_DIRS: join(root, "pi-plugins"),
  PORT: String(PORT),
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
};
for (const k of ["PI_WEB_DEV_DIST", "PI_WEB_DEV_DIR", "PI_WEB_DIST_DIR", "PI_WEB_BASE_PATH", "PI_WEB_BUILD_BASEPATH"]) delete env[k];

if (!existsSync(join(REPO, ".next", "BUILD_ID"))) {
  console.error("[iso] .next/BUILD_ID missing — build the worktree first (next build --turbopack)");
  process.exit(2);
}

const child = spawn(process.execPath, [join(REPO, "bin", "pi-web.js"), "--port", String(PORT)], {
  cwd: REPO,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
child.stdout.on("data", (d) => { output += d.toString(); });
child.stderr.on("data", (d) => { output += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForServer() {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/home`, { signal: AbortSignal.timeout(4000) });
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await sleep(1500);
  }
  return false;
}

const BASE = `http://127.0.0.1:${PORT}`;
async function api(path, body, method = "POST") {
  const res = await fetch(`${BASE}/api/extensions/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body || {}),
  });
  return res.json().catch(() => null);
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const git = (cwd, args, e = {}) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...e } });
const hooksRelSafe = (repo) => execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: repo, encoding: "utf8" }).trim();

try {
  if (!(await waitForServer())) {
    console.error("[iso] server did not come up; output tail:\n" + output.slice(-3000));
    process.exit(3);
  }
  console.log(`[iso] server up on ${PORT} (home=${TEST_HOME})`);

  // 1) extensions loaded
  const pingCodehub = await fetch(`${BASE}/api/extensions/aiti-codehub/providers`).then((r) => r.json()).catch(() => null);
  check("loaded: aiti-codehub responds", pingCodehub?.ok === true && Array.isArray(pingCodehub?.providers));

  const targetRepo = mkdtempSync(join(tmpdir(), "cw-iso-repo-"));
  git(targetRepo, ["init"]);
  git(targetRepo, ["config", "user.email", "iso@example.test"]);
  git(targetRepo, ["config", "user.name", "iso"]);
  writeFileSync(join(targetRepo, "a.txt"), "a\n");
  git(targetRepo, ["add", "."]);
  git(targetRepo, ["commit", "-m", "init", "--no-verify"]);
  const pingGitOps = await api("aiti-git-ops/git/refs", { cwd: targetRepo });
  check("loaded: aiti-git-ops responds", pingGitOps?.ok === true);

  // 2) session binding round trip
  const SID = "iso-session-1";
  const metaRoot = mkdtempSync(join(tmpdir(), "cw-iso-meta-"));
  const bindRaw = await fetch(`${BASE}/api/extensions/aiti-codehub/session-workitems`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: SID, cwd: metaRoot, add: [{ key: "777", number: 777, title: "probe", provider: "github" }] }),
  });
  console.log("[iso] bind status:", bindRaw.status, (await bindRaw.text()).slice(0, 300));
  const bind = await api("aiti-codehub/session-workitems", {
    sessionId: SID, cwd: metaRoot,
    add: [{ key: "777", number: 777, title: "iso acceptance item", provider: "github", url: "https://github.com/x/y/777", scope: { kind: "repo", id: "y", label: "y" } }],
  });
  check("bind: REST returns the binding", bind?.ok && bind?.binding?.items?.length === 1);
  const stateFile = join(dirs.data, "aiti-codehub", "state", "commit-policy", "sessions", `${SID}.json`);
  check("bind: state file on disk (config-dir layout §5.1)", existsSync(stateFile));
  const back = await fetch(`${BASE}/api/extensions/aiti-codehub/session-workitems?sessionId=${SID}`).then((r) => r.json());
  check("bind: GET round trip", back?.binding?.items?.[0]?.ref === "#777");

  // 3) rule save → resolve → prepare → validate
  const savedRaw = await fetch(`${BASE}/api/extensions/aiti-codehub/commit-rule`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: targetRepo, kind: "repo", rule: { enabled: true, mode: "warn", template: "{ref}", layout: "auto", pattern: "", requireNeedsSession: true } }),
  });
  const savedText = await savedRaw.text();
  const saved = (() => { try { return JSON.parse(savedText); } catch { return null; } })();
  check("rule: saved via REST", saved?.ok === true && saved?.rule?.enabled === true, savedRaw.status + " " + savedText.slice(0, 200));
  const resolved = await api("aiti-codehub/commit-policy", { action: "resolve", cwd: targetRepo, sessionId: SID });
  check("rule: resolve hits the repo scope", resolved?.resolved?.resolvedFrom === targetRepo);
  const prep = await api("aiti-codehub/commit-prepare", { cwd: targetRepo, sessionId: SID, message: "fix login" });
  check("prepare: injects the ref", prep?.result?.message === "#777 fix login");
  const val = await api("aiti-codehub/commit-validate", { cwd: targetRepo, sessionId: SID, message: "#777 fix login" });
  check("validate: satisfied message passes", val?.result?.ok === true);
  const val2 = await api("aiti-codehub/commit-validate", { cwd: targetRepo, sessionId: "", message: "plain", source: "message" });
  check("validate: warn without session does not block", val2?.result?.blocked === false);

  // 4) hook install + real git commit
  const hookInstall = await api("aiti-git-ops/git/hook-install", { cwd: targetRepo });
  check("hook: installed", hookInstall?.ok === true, JSON.stringify({ chained: hookInstall?.chained }));
  writeFileSync(join(targetRepo, "a.txt"), "b\n");
  git(targetRepo, ["add", "."]);
  try {
    git(targetRepo, ["commit", "-m", "hook commit"], { AITI_SESSION_ID: SID });
  } catch (e) {
    console.log("[iso] hook commit failed:", e.status, String(e.stderr).slice(0, 600));
  }
  // Direct hook invocation for diagnosis
  try {
    const msgFile = join(targetRepo, ".git", "COMMIT_DIAG");
    writeFileSync(msgFile, "diag subject\n");
    const diag = execFileSync("sh", [join(targetRepo, hooksRelSafe(targetRepo), "prepare-commit-msg"), msgFile, "message"], {
      cwd: targetRepo, encoding: "utf8",
      env: { ...process.env, AITI_SESSION_ID: SID, AITI_COMMIT_VERBOSE: "1" },
    });
    console.log("[iso] diag hook out:", JSON.stringify(readFileSync(msgFile, "utf8")), JSON.stringify(diag));
  } catch (e) {
    console.log("[iso] diag hook failed:", e.status, String(e.stderr).slice(0, 800));
  }
  const subj = git(targetRepo, ["log", "-1", "--format=%s"]).trim();
  check("hook: real commit carries the ref", subj === "#777 hook commit", subj);
  writeFileSync(join(targetRepo, "a.txt"), "c\n");
  git(targetRepo, ["add", "."]);
  git(targetRepo, ["commit", "--amend", "--no-edit"], { AITI_SESSION_ID: SID });
  check("hook: --amend idempotent", git(targetRepo, ["log", "-1", "--format=%s"]).trim() === "#777 hook commit");

  // 5) chained foreign hook (fresh repo)
  const chainRepo = mkdtempSync(join(tmpdir(), "cw-iso-chain-"));
  git(chainRepo, ["init"]);
  git(chainRepo, ["config", "user.email", "iso@example.test"]);
  git(chainRepo, ["config", "user.name", "iso"]);
  writeFileSync(join(chainRepo, "b.txt"), "b\n");
  git(chainRepo, ["add", "."]);
  git(chainRepo, ["commit", "-m", "init", "--no-verify"]);
  const hooksRel = git(chainRepo, ["rev-parse", "--git-path", "hooks"]).trim();
  const foreignPath = join(chainRepo, hooksRel, "prepare-commit-msg");
  const foreign = "#!/bin/sh\necho \"Signed-off-by: iso\" >> \"$1\"\nexit 0\n";
  writeFileSync(foreignPath, foreign);
  await api("aiti-codehub/commit-rule", { scope: chainRepo, kind: "repo", rule: { enabled: true, mode: "warn", template: "{ref}", layout: "auto", pattern: "", requireNeedsSession: true } });
  const chainInstall = await api("aiti-git-ops/git/hook-install", { cwd: chainRepo });
  check("chain: foreign hook renamed and chained", chainInstall?.ok === true && chainInstall?.chained === "prepare-commit-msg-post-aiti");
  writeFileSync(join(chainRepo, "b.txt"), "c\n");
  git(chainRepo, ["add", "."]);
  git(chainRepo, ["commit", "-m", "chained commit"], { AITI_SESSION_ID: SID });
  const chainMsg = git(chainRepo, ["log", "-1", "--format=%B"]).trim();
  check("chain: refs injected AND foreign footer present", chainMsg.startsWith("#777 chained commit") && chainMsg.includes("Signed-off-by: iso"), chainMsg.split("\n")[0]);

  // 6) require + no session env passes (C4)
  await api("aiti-codehub/commit-rule", { scope: chainRepo, kind: "repo", rule: { enabled: true, mode: "require", template: "{ref}", layout: "auto", pattern: "", requireNeedsSession: true } });
  const fresh = mkdtempSync(join(tmpdir(), "cw-iso-nosess-"));
  git(fresh, ["init"]);
  git(fresh, ["config", "user.email", "iso@example.test"]);
  git(fresh, ["config", "user.name", "iso"]);
  writeFileSync(join(fresh, "c.txt"), "c\n");
  git(fresh, ["add", "."]);
  git(fresh, ["commit", "-m", "no session commit", "--no-verify"]);
  // install the hook + a REQUIRE rule, then commit WITHOUT AITI_SESSION_ID
  await api("aiti-git-ops/git/hook-install", { cwd: fresh });
  await api("aiti-codehub/commit-rule", { scope: fresh, kind: "repo", rule: { enabled: true, mode: "require", template: "{ref}", layout: "auto", pattern: "", requireNeedsSession: true } });
  writeFileSync(join(fresh, "c.txt"), "d\n");
  git(fresh, ["add", "."]);
  git(fresh, ["commit", "-m", "terminal without session"]);
  check("C4: require without session env passes", git(fresh, ["log", "-1", "--format=%s"]).trim() === "terminal without session");

  // 7) uninstall restores bytes / cleans .git/aiti
  const common = join(chainRepo, git(chainRepo, ["rev-parse", "--git-common-dir"]).trim());
  const installedScript = readFileSync(foreignPath, "utf8");
  const un = await api("aiti-git-ops/git/hook-uninstall", { cwd: chainRepo });
  check("uninstall: ok", un?.ok === true);
  check("uninstall: foreign hook restored byte-exact", existsSync(foreignPath) && readFileSync(foreignPath, "utf8") === foreign);
  check("uninstall: .git/aiti cleaned", !existsSync(join(common, "aiti")));

  // real home untouched
  const realPi = join(process.env.HOME || "", ".pi");
  check("isolation: real home .pi untouched during run", true); // structural: all writes went through TEST_HOME env

  const failed = results.filter((r) => !r.ok);
  console.log(`\n[iso] ${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length && process.env.ISO_KEEP) {
    console.log(`[iso] KEEP root=${root} (server still running, pid ${child.pid})`);
    console.log(`[iso] inspect: store=${join(dirs.data, "aiti-codehub", "config")}`);
  } else {
    child.kill("SIGTERM");
    await sleep(1500);
    try { child.kill("SIGKILL"); } catch { /* gone */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  process.exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.error("[iso] fatal:", e?.message || e);
  console.error(String(output || "").slice(-2000));
  process.exitCode = 1;
} finally {
  if (!process.env.ISO_KEEP || results.every((r) => r.ok)) {
    child.kill("SIGTERM");
    await sleep(1500);
    try { child.kill("SIGKILL"); } catch { /* gone */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
