#!/usr/bin/env node
/**
 * Local pre-push checks: what CI runs, run before the push instead of after it.
 *
 * Installed as .git/hooks/pre-push by `--install`; git feeds the pushed refs on
 * stdin, so only the pushed range decides what runs. Checks run against the
 * working tree, with a warning when it is dirty (that is not exactly the pushed
 * commit).
 *
 * Steps:
 *   - docs markers/links        always
 *   - eslint                    changed files only (a full-repo run needs more
 *                               memory than a dev machine has: it OOMs on Node 24)
 *   - tsc --noEmit              always
 *   - unit tests               always; PI_* / AITI_* are scrubbed from the child env
 *                               because inherited session values make some tests
 *                               fail for reasons that have nothing to do with code
 *   - plugin pins               when pi-plugins/ or package.json changed (network)
 *   - e2e                       when e2e/ or frontend code changed, and only when
 *                               .next is at least as new as every changed build
 *                               input (a stale build tests old code)
 *
 * Usage:
 *   node scripts/pre-push-check.mjs --install     write .git/hooks/pre-push
 *   node scripts/pre-push-check.mjs --all         check origin/main..HEAD now
 *   node scripts/pre-push-check.mjs --no-e2e      skip the e2e suite
 *   node scripts/pre-push-check.mjs --no-tests    skip the unit suite
 *   node scripts/pre-push-check.mjs --no-pins     skip the plugin pin check
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LINTABLE = /\.[cm]?[jt]sx?$/;
// Directories eslint's flat config ignores (eslint.config.mjs): they are not linted.
const LINT_EXCLUDED = ["extensions/", "pi-plugins/", "packages/", "integrations/", "bin/", "tools/", "vendor/", ".claude/"];
const FRONTEND_DIR = /^(?:app|components|hooks|lib|public)\//;
const FRONTEND_ROOT = /^(?:next\.config\.[cm]?[jt]s|package\.json|tsconfig\.json|postcss\.config\.[cm]?[jt]s)$/;

/** Which checks a set of changed files triggers. Pure, so it is testable. */
export function classifyChanges(files) {
  const list = [...files];
  return {
    lintable: list.filter((file) => LINTABLE.test(file) && !LINT_EXCLUDED.some((prefix) => file.startsWith(prefix))),
    e2e: list.filter((file) => file.startsWith("e2e/")),
    frontend: list.filter((file) => FRONTEND_DIR.test(file) || FRONTEND_ROOT.test(file)),
    plugins: list.some((file) => file.startsWith("pi-plugins/")) || list.includes("package.json"),
  };
}

/**
 * The child environment for tests: the pi session's own variables leak into
 * test processes and flip origin/allow-list assertions (API_ALLOW_ORIGINS,
 * PI_WEB_BASE_DOMAIN, ...) even though the code is fine.
 */
export function scrubbedEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (key.startsWith("PI_") || key.startsWith("AITI_") || key === "API_ALLOW_ORIGINS" || key === "__NEXT_PRIVATE_ORIGIN") {
      delete out[key];
    }
  }
  return out;
}

function main() {
  const flags = new Set(process.argv.slice(2));
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (root.status !== 0) {
    console.error("pre-push: not inside a git repository");
    process.exit(1);
  }
  process.chdir(root.stdout.trim());

  const git = (...args) => {
    const result = spawnSync("git", args, { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const hasCommit = (sha) => spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`]).status === 0;

  if (flags.has("--install")) {
    const hooksDir = git("rev-parse", "--path-format=absolute", "--git-path", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, "pre-push");
    if (existsSync(hookPath) && !flags.has("--force")) {
      console.error(`pre-push: ${hookPath} already exists; pass --force to replace it`);
      process.exit(1);
    }
    writeFileSync(hookPath, [
      "#!/bin/sh",
      "# Installed by scripts/pre-push-check.mjs --install",
      'exec node "$(git rev-parse --show-toplevel)/scripts/pre-push-check.mjs" "$@"',
      "",
    ].join("\n"));
    chmodSync(hookPath, 0o755);
    console.log(`pre-push: installed ${hookPath}`);
    process.exit(0);
  }

  const ZERO = /^0+$/;
  const ranges = [];
  if (flags.has("--all") || process.stdin.isTTY) {
    const base = git("merge-base", "HEAD", "origin/main") ?? git("rev-parse", "HEAD~1");
    if (base) ranges.push([base, "HEAD"]);
  } else {
    for (const line of readFileSync(0, "utf8").split("\n")) {
      const [localRef, localSha, , remoteSha] = line.trim().split(/\s+/);
      if (!localRef?.startsWith("refs/heads/") || !localSha || ZERO.test(localSha)) continue;
      const base = remoteSha && !ZERO.test(remoteSha) && hasCommit(remoteSha)
        ? remoteSha
        : git("merge-base", localSha, "origin/main") ?? git("rev-parse", `${localSha}~1`);
      if (base) ranges.push([base, localSha]);
    }
  }
  if (ranges.length === 0) {
    console.log("pre-push: nothing to check (no pushed branch)");
    process.exit(0);
  }

  const changed = new Set();
  for (const [base, head] of ranges) {
    const out = git("diff", "--name-only", base, head);
    if (out === null) continue;
    for (const file of out.split("\n").filter(Boolean)) changed.add(file);
  }
  console.log(`pre-push: ${ranges.length} ref(s), ${changed.size} changed file(s)`);
  if ((git("status", "--porcelain", "--untracked-files=no") ?? "").trim()) {
    console.warn("pre-push: warning: uncommitted changes present; checks run against the working tree, not exactly the pushed commits");
  }

  const scope = classifyChanges(changed);
  const failed = [];
  const step = (name, command, args, env = process.env) => {
    console.log(`\n=== ${name}\n$ ${command} ${args.join(" ")}`);
    const result = spawnSync(command, args, { stdio: "inherit", env, shell: process.platform === "win32" });
    if (result.status !== 0) {
      failed.push(name);
      console.error(`\n--- ${name} failed (exit ${result.status ?? result.signal})`);
    }
    return result.status === 0;
  };

  step("docs", process.execPath, ["scripts/check-docs.mjs"]);

  const lintable = scope.lintable.filter((file) => existsSync(file));
  const eslintBin = join("node_modules", "eslint", "bin", "eslint.js");
  if (lintable.length === 0) {
    console.log("\n=== eslint: no changed lintable files");
  } else if (existsSync(eslintBin)) {
    step("eslint (changed files)", process.execPath, [eslintBin, "--no-warn-ignored", ...lintable]);
  } else {
    console.warn("\n=== eslint: skipped (node_modules/eslint is not installed)");
  }

  const tscBin = join("node_modules", "typescript", "bin", "tsc");
  if (existsSync(tscBin)) step("types", process.execPath, [tscBin, "--noEmit"]);
  else console.warn("\n=== types: skipped (node_modules/typescript is not installed)");

  if (!flags.has("--no-tests")) step("unit tests", "npm", ["test"], scrubbedEnv());
  else console.log("\n=== unit tests: skipped (--no-tests)");

  if (flags.has("--no-pins")) console.log("\n=== plugin pins: skipped (--no-pins)");
  else if (scope.plugins) step("plugin pins", process.execPath, ["scripts/check-pi-plugin-pins.mjs"]);
  else console.log("\n=== plugin pins: not needed for this range");

  const wantsE2e = scope.e2e.length > 0 || scope.frontend.length > 0;
  if (flags.has("--no-e2e")) {
    console.log("\n=== e2e: skipped (--no-e2e)");
  } else if (!wantsE2e) {
    console.log("\n=== e2e: not needed for this range");
  } else if (!existsSync(join(".next", "BUILD_ID"))) {
    console.log("\n=== e2e: skipped (no .next build; run `npm run build` first)");
  } else {
    const built = statSync(join(".next", "BUILD_ID")).mtimeMs;
    const newest = scope.frontend
      .filter((file) => existsSync(file))
      .reduce((max, file) => Math.max(max, statSync(file).mtimeMs), 0);
    if (newest > built) {
      console.log("\n=== e2e: skipped (.next is older than the changed frontend code; rebuild, then `E2E_SERVER_MODE=start node e2e/run.mjs`)");
    } else {
      step("e2e", process.execPath, ["e2e/run.mjs"], { ...process.env, E2E_SERVER_MODE: "start" });
    }
  }

  if (failed.length > 0) {
    console.error(`\npre-push: FAILED: ${failed.join(", ")}`);
    process.exit(1);
  }
  console.log("\npre-push: all checks passed");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
