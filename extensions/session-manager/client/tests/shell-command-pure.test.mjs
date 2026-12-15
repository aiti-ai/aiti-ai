/**
 * shell-command unit tests: tokenizing, segmenting and picking the executable
 * that a bash command line actually runs.
 *
 * Run: node --experimental-strip-types --test extensions/session-manager/client/tests/shell-command-pure.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { summarizeShellCommand } = await import("../src/running-activity.pure.ts");

const primary = (cmd) => summarizeShellCommand(cmd).primary;

test("simple commands keep their executable", () => {
  assert.equal(primary("scp a keyea@host:D:/x"), "scp");
  assert.equal(primary("ssh keyea@host \"node app.js\""), "ssh");
  assert.equal(primary("node scripts/build.mjs"), "node");
  assert.equal(primary("python3 -m http.server"), "python3");
  assert.equal(primary("git -C dir status"), "git");
  assert.equal(primary("./scripts/build.sh --flag"), "build.sh");
});

test("cd and other scaffolding resolve to the next real command", () => {
  assert.equal(primary("cd /home/demo/workspace/aiti-ai && grep -n foo x"), "grep");
  assert.equal(primary("cd /x; scp a b"), "scp");
  assert.equal(primary("set -e; npm test"), "npm");
  assert.equal(primary("[ -f x ] && echo ok"), "echo");
  assert.equal(primary("cd /x"), "cd");
  assert.equal(primary("export FOO=1"), undefined);
});

test("control flow: for/if/while decide on their body, not their header", () => {
  assert.equal(primary("for f in *.ts; do node $f; done"), "node");
  assert.equal(primary("if [ -f x ]; then npm test; fi"), "npm");
  assert.equal(primary("while read l; do echo \"$l\"; done < f"), "echo");
  assert.equal(primary("for x in do re mi; do node $x; done"), "node");
  assert.equal(primary("if true; then echo a; else echo b; fi"), "echo");
});

test("pipelines, lists and subshells walk in order", () => {
  assert.equal(primary("cat a.log | grep err | head"), "cat");
  assert.equal(primary("(cd x && node y)"), "node");
  assert.equal(primary("! git status"), "git");
  assert.deepEqual(summarizeShellCommand("npm test && npm run build").commands, ["npm"]);
});

test("assignments, wrappers and redirections are peeled", () => {
  assert.equal(primary("FOO=1 BAR=2 sudo -u root systemctl restart x"), "systemctl");
  assert.equal(primary("sudo --user root systemctl status"), "systemctl");
  assert.equal(primary("env -i FOO=1 python x"), "python");
  assert.equal(primary("env -u FOO python x"), "python");
  assert.equal(primary("env -u FOO -u BAR BAZ=1 npm run build"), "npm");
  assert.equal(primary("env -uFOO python x"), "python");
  assert.equal(primary("env --unset=FOO python x"), "python");
  assert.equal(primary("env -C /tmp python x"), "python");
  assert.equal(primary("sudo -uroot systemctl status"), "systemctl");
  assert.equal(primary("/usr/bin/env python x.py"), "python");
  assert.equal(primary("timeout 30 npm test"), "npm");
  assert.equal(primary("timeout -s KILL 30 npm test"), "npm");
  assert.equal(primary("2>/dev/null curl url"), "curl");
  assert.equal(primary("x=$(which node) && $x --version"), "which");
});

test("env value options never leak the variable name as the command", () => {
  // The session build command whose chip read `PI_WEB_DEV_DIST`: -u takes the
  // following NAME, so parsing must continue to the wrapped command.
  const build = "cd ~/workspace/aiti-ai && env -u PI_WEB_DEV_DIST -u PI_WEB_BASE_PATH -u PI_WEB_BUILD_BASEPATH -u PI_WEB_DIST_DIR -u TURBOPACK NODE_ENV=production npm run build > /tmp/aiti-prod-build.log 2>&1; code=$?; tail -40 /tmp/aiti-prod-build.log; echo \"BUILD_EXIT=$code\"; exit $code";
  assert.equal(primary(build), "npm");
});

test("quotes, comments and heredocs hide their contents", () => {
  assert.equal(primary("echo hi # node"), "echo");
  assert.equal(primary("echo \"a;b\" | wc -c"), "echo");
  assert.equal(primary("cat <<EOF\nnode x\nEOF\n"), "cat");
  assert.equal(primary("node <<'EOF'\nconsole.log(1)\nEOF"), "node");
  assert.equal(primary("git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\""), "git");
  assert.equal(primary("bash -lc \"cd /x && node y\""), "bash");
});

test("function headers are not commands", () => {
  assert.equal(primary("name() { echo hi; }"), "echo");
});

test("empty and unparseable input fall back to undefined", () => {
  assert.equal(primary(""), undefined);
  assert.equal(primary("   \n  "), undefined);
  // case bodies are a documented limitation: skipped together with the header
  assert.equal(primary("case x in a) node y;; esac"), undefined);
});

test("commands are deduped and capped in order", () => {
  const summary = summarizeShellCommand("git fetch; git status; npm test");
  assert.deepEqual(summary.commands, ["git", "npm"]);
  assert.equal(summary.primary, "git");
});
