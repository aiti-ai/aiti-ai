import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALLOW_SCRIPTS,
  MANUAL_COMMAND,
  fetchLatestArchiveRelease,
  npmInstallArgs,
  releaseSources,
  resolveChannelTag,
} from "./pi-web-update.js";

test("npmInstallArgs passes an explicit allow-scripts list after the package spec", () => {
  const args = npmInstallArgs("@aiti-ai/pi-web@0.18.0-aiti.1");
  assert.deepEqual(args, [
    "install",
    "-g",
    "@aiti-ai/pi-web@0.18.0-aiti.1",
    `--allow-scripts=${ALLOW_SCRIPTS}`,
  ]);
  // A bare flag would consume the spec (or the next flag) on npm >=11.16.
  assert.ok(!args.includes("--allow-scripts"));
  assert.ok(args[3].startsWith("--allow-scripts="));
  assert.equal(ALLOW_SCRIPTS, "@aiti-ai/pi-web");
  assert.ok(ALLOW_SCRIPTS.split(",").includes("@aiti-ai/pi-web"));
  assert.ok(MANUAL_COMMAND.includes(`--allow-scripts=${ALLOW_SCRIPTS}`));
});

// ---- staged release channels (aiti.pw/releases.json) ----

const RELEASES_JSON = {
  schemaVersion: 2,
  channels: {
    stable: { tag: "v0.18.0-aiti.3", version: "0.18.0-aiti.3" },
    next: { tag: "v0.19.0-aiti.2", version: "0.19.0-aiti.2" },
  },
  releases: [],
};

const ghRelease = (tag) => ({ tag_name: tag, assets: [{ name: `aiti-web-${tag}-universal.tar.gz`, browser_download_url: "https://example/x" }] });

function fakeFetch(routes) {
  const calls = [];
  return {
    calls,
    fetchJson: async (url) => {
      calls.push(url);
      const hit = routes.find(([prefix]) => url.startsWith(prefix));
      if (!hit) throw new Error(`HTTP 404 for ${url}`);
      const [, respond] = hit;
      return typeof respond === "function" ? respond(url) : respond;
    },
  };
}

test("resolveChannelTag: stable by default, next via AITI_CHANNEL, null when aiti.pw is unreachable", async () => {
  const dep = fakeFetch([["https://aiti.pw/releases.json", RELEASES_JSON]]);
  const stable = await resolveChannelTag({ fetchJson: dep.fetchJson, env: {} });
  assert.deepEqual(stable, { tag: "v0.18.0-aiti.3", channel: "stable" });

  const next = await resolveChannelTag({ fetchJson: dep.fetchJson, env: { AITI_CHANNEL: "next" } });
  assert.deepEqual(next, { tag: "v0.19.0-aiti.2", channel: "next" });

  const down = await resolveChannelTag({
    fetchJson: async () => {
      throw new Error("site down");
    },
    env: {},
  });
  assert.equal(down, null);
});

test("fetchLatestArchiveRelease: stable channel pins the registry query to the resolved tag", async () => {
  const dep = fakeFetch([
    ["https://aiti.pw/releases.json", RELEASES_JSON],
    ["https://api.github.com/repos/aiti-ai/aiti-ai/releases/tags/v0.18.0-aiti.3", ghRelease("v0.18.0-aiti.3")],
  ]);
  const r = await fetchLatestArchiveRelease({ fetchJson: dep.fetchJson, env: {} });
  assert.equal(r.tag, "v0.18.0-aiti.3");
  assert.ok(dep.calls.some((u) => u.includes("/releases/tags/v0.18.0-aiti.3")), "must query releases/tags/<tag>");
  assert.ok(!dep.calls.some((u) => u.includes("/releases/latest")), "must not fall back to latest");
});

test("fetchLatestArchiveRelease: aiti.pw unreachable falls back to the registries' latest", async () => {
  const dep = fakeFetch([
    ["https://api.github.com/repos/aiti-ai/aiti-ai/releases/latest", ghRelease("v0.18.0-aiti.3")],
  ]);
  const r = await fetchLatestArchiveRelease({ fetchJson: dep.fetchJson, env: {} });
  assert.equal(r.tag, "v0.18.0-aiti.3");
  assert.ok(dep.calls.some((u) => u.includes("/releases/latest")));
});

test("fetchLatestArchiveRelease: AITI_MIRROR=gitee keeps working with the channel tag", async () => {
  const dep = fakeFetch([
    ["https://aiti.pw/releases.json", RELEASES_JSON],
    ["https://gitee.com/api/v5/repos/aiti-ai/aiti-ai/releases/tags/v0.18.0-aiti.3", ghRelease("v0.18.0-aiti.3")],
  ]);
  const r = await fetchLatestArchiveRelease({ fetchJson: dep.fetchJson, env: { AITI_MIRROR: "gitee" } });
  assert.equal(r.tag, "v0.18.0-aiti.3");
  assert.ok(r.source.startsWith("Gitee"));
});

test("releaseSources: tag argument switches latest to tags/<tag> on both registries", () => {
  const [gh, ge] = releaseSources({}, "v1.2.3");
  assert.ok(gh.url.endsWith("/releases/tags/v1.2.3"));
  assert.ok(ge.url.endsWith("/releases/tags/v1.2.3"));
  const [ghLatest] = releaseSources({});
  assert.ok(ghLatest.url.endsWith("/releases/latest"));
});
