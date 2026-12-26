import assert from "node:assert/strict";
import test from "node:test";
import { classifyChanges, scrubbedEnv } from "./pre-push-check.mjs";

test("classifies changed files into the checks they trigger", () => {
  const scope = classifyChanges([
    "app/api/x/route.ts",
    "e2e/run.mjs",
    "pi-plugins/pi-web-bridge/src/x.ts",
    "extensions/aiti-cmd/index.ts",
    "docs/README.md",
    "package.json",
  ]);
  assert.deepEqual(scope.lintable, ["app/api/x/route.ts", "e2e/run.mjs"]);
  assert.deepEqual(scope.e2e, ["e2e/run.mjs"]);
  assert.deepEqual(scope.frontend, ["app/api/x/route.ts", "package.json"]);
  assert.equal(scope.plugins, true);
});

test("a docs-only change triggers no extra checks", () => {
  const scope = classifyChanges(["docs/README.zh-CN.md", "README.md"]);
  assert.deepEqual(scope, { lintable: [], e2e: [], frontend: [], plugins: false });
});

test("scrubbedEnv drops the session variables that make tests fail when inherited", () => {
  const env = scrubbedEnv({
    PATH: "/bin",
    HOME: "/home/u",
    PI_WEB_BASE_DOMAIN: "example.com",
    PI_SESSION_ID: "s",
    AITI_BASE_URL: "http://example",
    API_ALLOW_ORIGINS: "https://example",
    __NEXT_PRIVATE_ORIGIN: "http://example",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/u" });
});
