/**
 * Chained-hook execution (plan §5.2 rev 9 / R33): the renamed foreign hook must
 * actually RUN under both orders, in both success and failure scenarios, and
 * must still run when our runner/store is missing. Uses a real temp repo and
 * executes the installed prepare-commit-msg the way git would.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, chmodSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { after } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "cw-chain-data-"));
process.env.PI_WEB_DATA_DIR = dataDir;

const { hookInstall, hookUninstall } = await import("../commit-hook.ts");

const base = mkdtempSync(join(tmpdir(), "cw-chain-"));
const git = (cwd, args, opts = {}) => execFileSync("git", args, { cwd, encoding: "utf8", ...opts });
const initRepo = (name) => {
  const repo = join(base, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init"]);
  git(repo, ["config", "user.email", "t@example.test"]);
  git(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "f.txt"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init", "--no-verify"]);
  return repo;
};
const hooksDir = (repo) => join(repo, git(repo, ["rev-parse", "--git-path", "hooks"]).trim());
const hookPath = (repo) => join(hooksDir(repo), "prepare-commit-msg");
const runnerPath = (repo) => join(repo, git(repo, ["rev-parse", "--git-common-dir"]).trim(), "aiti", "commit-msg.mjs");

/** Write one rule scope + one session binding into the isolated codehub store
 *  (real host layout: rules in <configDir>/commit-policy, sessions in <stateDir>/commit-policy). */
async function seedPolicy({ scope, rule, sessionId, cwd, items, repos }) {
  const { codehubStore } = await import("../commit-hook.ts");
  const dirs = codehubStore();
  const store = dirs.config;
  const stateStore = dirs.state;
  const { mkdirSync: mk } = await import("node:fs");
  const rulesDir = join(store, "commit-policy", "rules");
  const sessDir = join(stateStore, "commit-policy", "sessions");
  mk(rulesDir, { recursive: true });
  mk(sessDir, { recursive: true });
  const encoded = String(scope).replace(/[/\\:]/g, "-");
  writeFileSync(join(rulesDir, `${encoded}.json`), JSON.stringify({ version: 1, scope, kind: "meta", rule }));
  if (sessionId) {
    writeFileSync(join(sessDir, `${sessionId}.json`), JSON.stringify({ version: 1, sessionId, cwd, items, repos: repos || [] }));
  }
}

const store = () => {
  // commit-hook resolves extDir("aiti-codehub") from PI_WEB_DATA_DIR.
  return join(dataDir, "aiti-codehub", "config");
};

/** Run the installed hook exactly as git would (cwd = repo, args = hook argv). */
function runHook(repo, args, env = {}) {
  return execFileSync("sh", [hookPath(repo), ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

/** Run the hook capturing failure without throwing. */
function tryHook(repo, args, env = {}) {
  try {
    const out = runHook(repo, args, env);
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout || "") + String(e.stderr || "") };
  }
}

after(async () => {
  try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test("pre order: foreign hook generates a footer, our runner adds refs after it", async () => {
  const repo = initRepo("pre");
  const logFile = join(base, "pre.log");
  writeFileSync(hookPath(repo), `#!/bin/sh\necho "Signed-off-by: chained" >> "$1"\necho chained >> ${JSON.stringify(logFile)}\nexit 0\n`);
  chmodSync(hookPath(repo), 0o755);
  const r = await hookInstall(repo);
  assert.equal(r.chained, "prepare-commit-msg-post-aiti");

  await seedPolicy({
    scope: repo, sessionId: "s-pre", cwd: repo,
    items: [{ ref: "#11", key: "11", title: "t" }],
    rule: { enabled: true, mode: "warn", template: "{ref}", layout: "auto", pattern: "", skipSources: ["merge"], requireNeedsSession: true },
  });

  const msgFile = join(repo, ".git", "COMMIT_MSG");
  writeFileSync(msgFile, "subject\n\nbody\n");
  runHook(repo, [msgFile, "message"], { AITI_SESSION_ID: "s-pre" });
  const text = readFileSync(msgFile, "utf8");
  assert.ok(text.startsWith("#11 subject"), "refs injected at the very front: " + JSON.stringify(text));
  assert.ok(text.includes("Signed-off-by: chained"), "foreign hook output preserved (runs first)");
  assert.ok(readFileSync(logFile, "utf8").includes("chained"), "foreign hook actually executed");
});

test("post order: our refs first, foreign hook rewrites them away → warn notes, require blocks", async () => {
  const repo = initRepo("post-warn");
  const rewriter = `#!/bin/sh\n# strip leading refs (simulates a formatting hook dropping refs)\nsed -i 's/^#[0-9][0-9]* //' "$1"\nexit 0\n`;
  writeFileSync(hookPath(repo), rewriter);
  chmodSync(hookPath(repo), 0o755);

  await seedPolicy({
    scope: repo, sessionId: "s-post", cwd: repo,
    items: [{ ref: "#22", key: "22", title: "t" }],
    rule: { enabled: true, mode: "warn", template: "{ref}", layout: "auto", pattern: "", skipSources: [], requireNeedsSession: true },
  });
  const r = await hookInstall(repo, { order: "post" });
  assert.ok(r.ok);

  const msgFile = join(repo, ".git", "COMMIT_MSG");
  writeFileSync(msgFile, "subject\n");
  const res = tryHook(repo, [msgFile, "message"], { AITI_SESSION_ID: "s-post" });
  assert.equal(res.code, 0, "warn never blocks");
  assert.ok(!readFileSync(msgFile, "utf8").startsWith("#22"), "foreign rewrite removed the refs");
  assert.ok(readFileSync(msgFile, "utf8").includes("subject"), "subject survived");

  // require + reinsert=false → blocked with an explanation
  const repo2 = initRepo("post-req");
  writeFileSync(hookPath(repo2), rewriter);
  chmodSync(hookPath(repo2), 0o755);
  await seedPolicy({
    scope: repo2, sessionId: "s-post2", cwd: repo2,
    items: [{ ref: "#23", key: "23", title: "t" }],
    rule: { enabled: true, mode: "require", template: "{ref}", layout: "auto", pattern: "", skipSources: [], requireNeedsSession: true },
  });
  await hookInstall(repo2, { order: "post" });
  const msg2 = join(repo2, ".git", "COMMIT_MSG");
  writeFileSync(msg2, "subject\n");
  const res2 = tryHook(repo2, [msg2, "message"], { AITI_SESSION_ID: "s-post2" });
  assert.equal(res2.code, 1, "require blocks when a chained hook drops the refs");
  assert.ok(res2.out.includes("pattern") || res2.out.includes("require") || res2.out.includes("satisfy"), "explain the block: " + res2.out);
});

test("reinsert: post order puts dropped refs back when rule.reinsert=true", async () => {
  const repo = initRepo("reinsert");
  writeFileSync(hookPath(repo), "#!/bin/sh\nsed -i 's/^#[0-9][0-9]* //' \"$1\"\nexit 0\n");
  chmodSync(hookPath(repo), 0o755);
  await seedPolicy({
    scope: repo, sessionId: "s-ri", cwd: repo,
    items: [{ ref: "#31", key: "31", title: "t" }],
    rule: { enabled: true, mode: "warn", template: "{ref}", layout: "auto", pattern: "", skipSources: [], requireNeedsSession: true, reinsert: true },
  });
  await hookInstall(repo, { order: "post" });
  const msg = join(repo, ".git", "COMMIT_MSG");
  writeFileSync(msg, "subject\n");
  const res = tryHook(repo, [msg, "message"], { AITI_SESSION_ID: "s-ri" });
  assert.equal(res.code, 0);
  assert.ok(readFileSync(msg, "utf8").includes("#31"), "refs re-inserted by the check pass");
});

test("foreign hook exit 1 → commit fails, our injection never happens (pre order)", async () => {
  const repo = initRepo("failpre");
  writeFileSync(hookPath(repo), "#!/bin/sh\nexit 1\n");
  chmodSync(hookPath(repo), 0o755);
  await seedPolicy({
    scope: repo, sessionId: "s-fp", cwd: repo,
    items: [{ ref: "#41", key: "41", title: "t" }],
    rule: { enabled: true, mode: "warn", template: "{ref}", layout: "auto", pattern: "", skipSources: [], requireNeedsSession: true },
  });
  await hookInstall(repo);
  const msg = join(repo, ".git", "COMMIT_MSG");
  writeFileSync(msg, "subject\n");
  const res = tryHook(repo, [msg, "message"], { AITI_SESSION_ID: "s-fp" });
  assert.equal(res.code, 1, "chained failure passes through");
  assert.equal(readFileSync(msg, "utf8"), "subject\n", "no injection on a failed chained hook");
});

test("R33: deleting the runner/store must NOT skip the foreign hook (both orders)", async () => {
  for (const order of ["pre", "post"]) {
    const repo = initRepo(`r33-${order}`);
    const logFile = join(base, `r33-${order}.log`);
    writeFileSync(hookPath(repo), `#!/bin/sh\necho ran >> ${JSON.stringify(logFile)}\nexit 0\n`);
    chmodSync(hookPath(repo), 0o755);
    assert.ok((await hookInstall(repo, { order })).ok);
    rmSync(runnerPath(repo), { force: true }); // sabotage our half
    const msg = join(repo, ".git", "COMMIT_MSG");
    writeFileSync(msg, "subject\n");
    const res = tryHook(repo, [msg, "message"], { AITI_SESSION_ID: "s-r33" });
    assert.equal(res.code, 0);
    assert.ok(readFileSync(logFile, "utf8").includes("ran"), `order=${order}: foreign hook still ran without our runner`);
    if (existsSync(logFile)) unlinkSync(logFile);
  }
  // store missing entirely
  const repo = initRepo("r33-store");
  const logFile = join(base, "r33-store.log");
  writeFileSync(hookPath(repo), `#!/bin/sh\necho ran >> ${JSON.stringify(logFile)}\nexit 0\n`);
  chmodSync(hookPath(repo), 0o755);
  assert.ok((await hookInstall(repo)).ok);
  const msg = join(repo, ".git", "COMMIT_MSG");
  writeFileSync(msg, "subject\n");
  tryHook(repo, [msg, "message"], { AITI_SESSION_ID: "x", AITI_COMMIT_STORE: join(base, "no-such-store") });
  assert.ok(readFileSync(logFile, "utf8").includes("ran"), "foreign hook ran with a missing store");
});

test("C4: require rule without AITI_SESSION_ID never blocks a plain terminal commit", async () => {
  const repo = initRepo("nosession");
  await seedPolicy({
    scope: repo, sessionId: "s-ns", cwd: repo,
    items: [{ ref: "#51", key: "51", title: "t" }],
    rule: { enabled: true, mode: "require", template: "{ref}", layout: "auto", pattern: "", skipSources: [], requireNeedsSession: true },
  });
  await hookInstall(repo);
  const msg = join(repo, ".git", "COMMIT_MSG");
  writeFileSync(msg, "subject\n");
  const res = tryHook(repo, [msg, "message"], {}); // no session env
  assert.equal(res.code, 0);
  assert.equal(readFileSync(msg, "utf8"), "subject\n", "no injection without a session");
});

test("merge source is skipped (no refs, no block)", async () => {
  const repo = initRepo("mergesrc");
  await seedPolicy({
    scope: repo, sessionId: "s-mg", cwd: repo,
    items: [{ ref: "#61", key: "61", title: "t" }],
    rule: { enabled: true, mode: "require", template: "{ref}", layout: "auto", pattern: "", skipSources: ["merge", "squash"], requireNeedsSession: true },
  });
  await hookInstall(repo);
  const msg = join(repo, ".git", "COMMIT_MSG");
  writeFileSync(msg, "Merge branch 'x'\n");
  const res = tryHook(repo, [msg, "merge"], { AITI_SESSION_ID: "s-mg" });
  assert.equal(res.code, 0);
  assert.equal(readFileSync(msg, "utf8"), "Merge branch 'x'\n");
});

test("uninstall restores the foreign hook bytes exactly", async () => {
  const repo = initRepo("restore");
  const original = "#!/bin/sh\necho original >> \"$1\"\nexit 0\n";
  writeFileSync(hookPath(repo), original);
  chmodSync(hookPath(repo), 0o755);
  await hookInstall(repo);
  const u = await hookUninstall(repo);
  assert.ok(u.ok, u.reason);
  assert.equal(readFileSync(hookPath(repo), "utf8"), original);
  assert.ok(!existsSync(join(hooksDir(repo), "prepare-commit-msg-post-aiti")));
});
