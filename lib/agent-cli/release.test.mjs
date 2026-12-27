import assert from "node:assert/strict";
import test from "node:test";
import {
  ACP_REGISTRY_LATEST,
  parseAcpRegistry,
  parseGithubLatest,
  parseNpmLatest,
  parseRelease,
  releaseUrl,
} from "./release.ts";

test("release URLs point at the public read-only metadata endpoints", () => {
  assert.equal(releaseUrl({ kind: "npm", package: "@scope/pkg" }), "https://registry.npmjs.org/@scope%2fpkg/latest");
  assert.equal(releaseUrl({ kind: "npm", package: "pkg", tag: "next" }), "https://registry.npmjs.org/pkg/next");
  assert.equal(releaseUrl({ kind: "github", repo: "o/r" }), "https://api.github.com/repos/o/r/releases/latest");
  assert.equal(releaseUrl({ kind: "acp-registry", id: "x" }), ACP_REGISTRY_LATEST);
  assert.equal(releaseUrl({ kind: "none" }), null);
  assert.equal(releaseUrl(undefined), null);
});

test("npm and GitHub answers are normalized and validated", () => {
  assert.equal(parseNpmLatest({ version: "v1.2.3" }), "1.2.3");
  assert.equal(parseNpmLatest({ version: "not-a-version" }), null);
  assert.equal(parseNpmLatest(null), null);
  assert.equal(parseGithubLatest({ tag_name: "v0.9.1" }), "0.9.1");
  assert.equal(parseGithubLatest({ tag_name: "rust-v0.9.1" }, "rust-v"), "0.9.1");
  assert.equal(parseGithubLatest({ tag_name: "rust-v0.9.1" }), null);
  assert.equal(parseGithubLatest({}), null);
});

test("the ACP registry answer is looked up by agent id", () => {
  const json = { agents: [{ id: "a", version: "1.0.0" }, { id: "b", version: "2.1.0" }, { id: "c" }] };
  assert.equal(parseAcpRegistry(json, "b"), "2.1.0");
  assert.equal(parseAcpRegistry(json, "c"), null);
  assert.equal(parseAcpRegistry(json, "missing"), null);
  assert.equal(parseAcpRegistry({}, "b"), null);
});

test("parseRelease dispatches on the source kind", () => {
  assert.equal(parseRelease({ kind: "npm", package: "p" }, { version: "3.2.1" }), "3.2.1");
  assert.equal(parseRelease({ kind: "github", repo: "o/r", tagPrefix: "v" }, { tag_name: "v3.2.1" }), "3.2.1");
  assert.equal(parseRelease({ kind: "acp-registry", id: "x" }, { agents: [{ id: "x", version: "3.2.1" }] }), "3.2.1");
  assert.equal(parseRelease({ kind: "none" }, { version: "3.2.1" }), null);
});
