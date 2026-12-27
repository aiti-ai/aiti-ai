import assert from "node:assert/strict";
import test from "node:test";
import { formatArgv, npmPrefixFromRealPath, quoteArg, resolveUpdatePlan } from "./plan.ts";

const tools = { npm: "/usr/bin/npm", bun: "/usr/bin/bun", brew: "/usr/bin/brew" };

test("self updates run the CLI itself, keeping interpreter args", () => {
  assert.deepEqual(
    resolveUpdatePlan({ program: "bun", programArgs: ["/x/omp"], update: { kind: "self", args: ["update"] }, tools }),
    { runnable: true, argv: ["bun", "/x/omp", "update"], command: "bun /x/omp update", source: { kind: "self", args: ["update"] } },
  );
});

test("package-manager updates run only when the tool exists, else give the command", () => {
  assert.deepEqual(
    resolveUpdatePlan({ program: "/x/cli", update: { kind: "npm-global", package: "@scope/pkg" }, tools }).argv,
    ["/usr/bin/npm", "install", "-g", "@scope/pkg@latest"],
  );
  const missing = resolveUpdatePlan({ program: "/x/cli", update: { kind: "npm-global", package: "pkg" }, tools: {} });
  assert.equal(missing.runnable, false);
  assert.equal(missing.command, "npm install -g pkg@latest");
  assert.equal(
    resolveUpdatePlan({ program: "/x/cli", update: { kind: "homebrew", keg: "codex", cask: true }, tools }).argv.join(" "),
    "/usr/bin/brew upgrade --cask codex",
  );
  assert.equal(
    resolveUpdatePlan({ program: "/x/cli", update: { kind: "bun-global", package: "pkg" }, tools: {} }).command,
    "bun install -g pkg@latest",
  );
});

test("manual and none sources never run anything", () => {
  assert.deepEqual(
    resolveUpdatePlan({ program: "/x", update: { kind: "manual", command: "https://example.test/install" }, tools }),
    { runnable: false, command: "https://example.test/install", source: { kind: "manual", command: "https://example.test/install" } },
  );
  assert.equal(resolveUpdatePlan({ program: "/x", update: { kind: "none" }, tools }), null);
  assert.equal(resolveUpdatePlan({ program: "/x", tools }), null);
});

test("npm updates target the prefix that owns the installed CLI", () => {
  assert.equal(
    npmPrefixFromRealPath("/home/u/.npm-global/lib/node_modules/@google/gemini-cli/bundle/gemini.js"),
    "/home/u/.npm-global",
  );
  assert.equal(
    npmPrefixFromRealPath("/home/u/.nvm/versions/node/v24.11.1/lib/node_modules/@openai/codex/bin/codex.js"),
    "/home/u/.nvm/versions/node/v24.11.1",
  );
  assert.equal(
    npmPrefixFromRealPath("C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\pkg\\cli.js"),
    "C:/Users/u/AppData/Roaming/npm",
  );
  assert.equal(npmPrefixFromRealPath(undefined), undefined);
  assert.equal(npmPrefixFromRealPath("/usr/bin/omp"), undefined);
  assert.equal(
    resolveUpdatePlan({
      program: "/x/cli",
      update: { kind: "npm-global", package: "pkg" },
      tools: { npm: "/usr/bin/npm" },
      realPath: "/home/u/.npm-global/lib/node_modules/pkg/cli.js",
    }).argv.join(" "),
    "/usr/bin/npm install -g --prefix /home/u/.npm-global pkg@latest",
  );
});

test("display quoting keeps simple args bare", () => {
  assert.equal(quoteArg("simple-arg"), "simple-arg");
  assert.equal(quoteArg("two words"), '"two words"');
  assert.equal(formatArgv(["npm", "install", "-g", "a b"]), 'npm install -g "a b"');
});
