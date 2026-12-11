// Tests for scripts/check-docs.mjs — link, path, private-surface and count guards.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  brokenRelativeLinks,
  bundledExtensionCount,
  deadRepoPaths,
  isCoreDoc,
  localLinkTarget,
  markerMismatches,
  privateSurfaceHits,
  structureWarnings,
} from "./check-docs.mjs";

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "check-docs-"));
  for (const [path, content] of Object.entries(files)) {
    const abs = join(root, path);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

test("localLinkTarget ignores external, anchor and absolute links", () => {
  assert.equal(localLinkTarget("https://example.com/x.md"), null);
  assert.equal(localLinkTarget("mailto:a@b"), null);
  assert.equal(localLinkTarget("#section"), null);
  assert.equal(localLinkTarget("/docs/x.md"), null);
  assert.equal(localLinkTarget("./b.md#why"), "./b.md");
  assert.equal(localLinkTarget("./a%20b.md"), "./a b.md");
  assert.equal(localLinkTarget("<./c.md> \"title\""), "./c.md");
});

test("brokenRelativeLinks reports missing targets only, outside code fences", () => {
  const root = fixture({
    "docs/a.md": "[ok](./b.md)\n[bad](./missing.md)\n```\n[fenced](./also-missing.md)\n```\n",
    "docs/b.md": "# b\n",
  });
  const errors = brokenRelativeLinks(root, ["docs/a.md", "docs/b.md"]);
  assert.deepEqual(errors.map((e) => e.message), ["broken relative link: ./missing.md"]);
  rmSync(root, { recursive: true, force: true });
});

test("deadRepoPaths checks core docs, accepts file-relative and allowlisted paths", () => {
  const root = fixture({
    "docs/a.md": "`lib/found.ts` `lib/missing.ts` `extensions/mcp/cli.js`\n",
    "lib/found.ts": "export {};\n",
    "extensions/deep/README.md": "`lib/missing.ts`\n",
    "packages/p/README.md": "`bin/p.mjs`\n",
    "packages/p/bin/p.mjs": "#!/usr/bin/env node\n",
  });
  const errors = deadRepoPaths(root, ["docs/a.md", "extensions/deep/README.md", "packages/p/README.md"]);
  assert.deepEqual(errors.map((e) => e.message), ["dead repository path: lib/missing.ts"]);
  assert.equal(isCoreDoc("README.md"), true);
  assert.equal(isCoreDoc("docs/index.md"), true);
  assert.equal(isCoreDoc("docker/README.zh-CN.md"), true);
  assert.equal(isCoreDoc("extensions/x/README.md"), false);
  rmSync(root, { recursive: true, force: true });
});

test("privateSurfaceHits flags addresses, host home directories and core-only context", () => {
  const root = fixture({
    "docs/a.md": "host 192.168.5.24\npath /home/wind/workspace/x\nlabel `~/.aiti/store.json`\nthe private source workspace\n",
    "docs/b.md": "container /home/node/.pi/agent and /home/aiti/app\n",
    "extensions/x/README.md": "label `~/.aiti/store.json`\n",
  });
  const messages = privateSurfaceHits(root, ["docs/a.md", "docs/b.md", "extensions/x/README.md"], []).map((e) => e.message);
  assert.ok(messages.some((m) => m.includes("192.168.5.24")));
  assert.ok(messages.some((m) => m.includes("/home/wind/")));
  assert.ok(messages.some((m) => m.includes("~/.aiti")));
  assert.ok(messages.some((m) => m.includes("private source workspace")));
  assert.ok(!messages.some((m) => m.includes("/home/node/")));
  assert.ok(!messages.some((m) => m.includes("/home/aiti/")));
  rmSync(root, { recursive: true, force: true });
});

test("bundledExtensionCount follows package.json files exclusions", () => {
  const root = fixture({
    "package.json": JSON.stringify({ files: ["extensions", "!extensions/demo", "!extensions/demo/**", "!extensions/node_modules"] }),
    "extensions/one/package.json": JSON.stringify({ name: "one", piWeb: { protocol: "1.0" } }),
    "extensions/two/package.json": JSON.stringify({ name: "two", piWeb: { protocol: "1.0" } }),
    "extensions/demo/package.json": JSON.stringify({ name: "demo", piWeb: { protocol: "1.0" } }),
    "extensions/_shared/package.json": JSON.stringify({ name: "shared" }),
  });
  assert.equal(bundledExtensionCount(root), 2);
  rmSync(root, { recursive: true, force: true });
});

test("markerMismatches compares every marker with the shipped count", () => {
  const root = fixture({
    "docs/extensions.md": "<!-- bundled-extensions: 77 -->\n",
    "docs/extensions.zh-CN.md": "<!-- bundled-extensions: 76 -->\n",
  });
  const errors = markerMismatches(root, ["docs/extensions.md", "docs/extensions.zh-CN.md"], 77);
  assert.deepEqual(errors.map((e) => e.file), ["docs/extensions.zh-CN.md"]);
  rmSync(root, { recursive: true, force: true });
});

test("structureWarnings compares heading counts of paired documents", () => {
  const root = fixture({
    "README.md": "## A\n### B\n",
    "docs/README.zh-CN.md": "## A\n",
  });
  const warnings = structureWarnings(root, [["README.md", "docs/README.zh-CN.md"]]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /heading count 1 differs from README.md \(2\)/);
  rmSync(root, { recursive: true, force: true });
});
