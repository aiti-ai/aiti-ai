import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  mcpRecommendedFromResponse,
  mcpRecommendedInstalledServer,
  mcpRecommendedInstallSourceKey,
  mcpRecommendedPrimaryAction,
} = await jiti.import("./mcp-recommended-helpers.ts");

const item = {
  id: "dbhub",
  name: "dbhub",
  title: { en: "DBHub" },
  description: { en: "DBHub" },
  install: { kind: "npm" },
  server: { command: "npx", args: ["-y", "@bytebase/dbhub@2.9.0"] },
};

test("response becomes a loaded state", () => {
  const state = mcpRecommendedFromResponse({
    schemaVersion: 1,
    updatedAt: "2026-12-29",
    items: [item],
    fetchedAt: "2026-12-29T00:00:00.000Z",
    stale: true,
    installSource: { mode: "cn", npmRegistry: "https://registry.npmmirror.com/", source: "probe:mirror" },
  });
  assert.equal(state.state, "loaded");
  assert.equal(state.stale, true);
  assert.equal(state.updatedAt, "2026-12-29");
  assert.equal(state.installSource.mode, "cn");
  assert.equal(state.items.length, 1);
});

test("installed servers match by name across scopes", () => {
  const servers = [
    { name: "github", scope: "global" },
    { name: "dbhub", scope: "project" },
  ];
  assert.equal(mcpRecommendedInstalledServer(item, servers).scope, "project");
  assert.equal(mcpRecommendedInstalledServer({ name: "other" }, servers), undefined);
});

test("install-source label and primary action reflect the entry", () => {
  assert.equal(mcpRecommendedInstallSourceKey(item, { mode: "cn", source: "probe:mirror" }), "mcp.recommended.sourceCn");
  assert.equal(mcpRecommendedInstallSourceKey(item, { mode: "official", source: "probe:npmjs" }), "mcp.recommended.sourceOfficial");
  assert.equal(mcpRecommendedInstallSourceKey(item, { mode: "official", source: "unavailable" }), "mcp.recommended.sourceUnavailable");
  assert.equal(
    mcpRecommendedInstallSourceKey({ install: { kind: "http" } }, { mode: "cn", source: "probe:mirror" }),
    "mcp.recommended.sourceHttp",
  );
  assert.equal(mcpRecommendedPrimaryAction(true, false), "show");
  assert.equal(mcpRecommendedPrimaryAction(false, true), "configure");
  assert.equal(mcpRecommendedPrimaryAction(false, false), "add");
});
