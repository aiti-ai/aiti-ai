import { test } from "node:test";
import assert from "node:assert/strict";
import { launchCommandAvailable, launchCommandDirs } from "./launch-availability.mjs";

const existsIn = (hit) => (p) => p === hit;

test("launch availability: shared agent npm root", () => {
  const dir = "/a/npm/node_modules/@aiti-ai/pi-subagents/src/slash";
  assert.equal(launchCommandAvailable({ agentDir: "/a", exists: existsIn(`${dir}/launch-command.js`) }), true);
  assert.equal(launchCommandAvailable({ agentDir: "/a", exists: () => false }), false);
});

test("launch availability: local path package in settings", () => {
  const abs = "/repo/pi-subagents/dist-pkg";
  assert.equal(launchCommandAvailable({
    agentDir: "/a",
    settings: { packages: [abs] },
    exists: existsIn(`${abs}/src/slash/launch-command.js`),
  }), true);
  assert.equal(launchCommandAvailable({
    agentDir: "/a",
    settings: { packages: ["../repo/pi-subagents/dist-pkg"] },
    exists: existsIn("/repo/pi-subagents/dist-pkg/src/slash/launch-command.ts"),
  }), true);
});

test("launch availability: non-path package specs are ignored", () => {
  const dirs = launchCommandDirs({
    agentDir: "/a",
    settings: { packages: ["npm:@aiti-ai/pi-subagents@1", "git:github.com/x/y", "https://x/y", "ssh://git@x/y"] },
  });
  assert.equal(dirs.some((d) => d.includes("pi-subagents@1") || d.includes("github.com") || d.includes("https")), false);
});

test("launch availability: directories are deduped and packageDir wins", () => {
  const dirs = launchCommandDirs({
    agentDir: "/a",
    packageDir: "/p",
    settings: { packages: ["/p"] },
  });
  assert.equal(dirs[0], "/p/src/slash");
  assert.equal(dirs.filter((d) => d === "/p/src/slash").length, 1);
});

test("launch availability: legacy extension directory", () => {
  const dir = "/a/extensions/subagent/src/slash";
  assert.equal(launchCommandAvailable({ agentDir: "/a", exists: existsIn(`${dir}/launch-command.js`) }), true);
});
