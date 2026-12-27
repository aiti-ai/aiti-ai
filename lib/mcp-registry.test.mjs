import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// Mapping for the official MCP Registry's `/v0/servers` payload: the toolbox
// panel renders the normalized entries and derives the local server name from
// the registry name's last segment.

const jiti = createJiti(import.meta.url);
const { mapMcpRegistryPayload, registryShortName } = await jiti.import("./mcp-registry.ts");

const SERVER = {
  server: {
    name: "ai.alexein/memory",
    title: "Alexein AI",
    description: "Persistent personal memory for AI assistants.",
    version: "1.0.0",
    websiteUrl: "https://docs.alexein.ai",
    repository: { url: "https://github.com/alexein/memory", source: "github" },
    remotes: [{ type: "streamable-http", url: "https://api.alexein.ai/v1/mcp" }],
  },
  _meta: {
    "io.modelcontextprotocol.registry/official": {
      status: "active",
      updatedAt: "2026-11-17T11:27:19.006602Z",
      isLatest: true,
    },
  },
};

test("mapMcpRegistryPayload normalizes name/description/remote/meta", () => {
  const [entry] = mapMcpRegistryPayload({ servers: [SERVER] });
  assert.equal(entry.name, "ai.alexein/memory");
  assert.equal(entry.description, "Persistent personal memory for AI assistants.");
  assert.equal(entry.version, "1.0.0");
  assert.equal(entry.repository, "https://github.com/alexein/memory");
  assert.deepEqual(entry.remote, { type: "streamable-http", url: "https://api.alexein.ai/v1/mcp" });
  assert.equal(entry.status, "active");
  assert.equal(entry.updatedAt, "2026-11-17T11:27:19.006602Z");
  assert.deepEqual(entry.packages, []);
});

test("mapMcpRegistryPayload keeps stdio-only entries as package labels", () => {
  const [entry] = mapMcpRegistryPayload({
    servers: [{
      server: {
        name: "io.github.example/filesystem",
        packages: [
          { registryType: "registry:npm", identifier: "@modelcontextprotocol/server-filesystem", version: "0.6.2" },
          { registry_type: "pypi", identifier: "mcp-server-fs" },
        ],
      },
    }],
  });
  assert.equal(entry.remote, null);
  assert.deepEqual(entry.packages, [
    "npm:@modelcontextprotocol/server-filesystem@0.6.2",
    "pypi:mcp-server-fs",
  ]);
});

test("mapMcpRegistryPayload skips non-server shapes", () => {
  assert.deepEqual(mapMcpRegistryPayload({ servers: [null, {}, { server: {} }, "x"] }), []);
  assert.deepEqual(mapMcpRegistryPayload({}), []);
});

test("registryShortName takes the last segment and sanitizes it", () => {
  assert.equal(registryShortName("ai.alexein/memory"), "memory");
  assert.equal(registryShortName("com.example/web-search"), "web-search");
  assert.equal(registryShortName("weird name//"), "weird-name");
});
