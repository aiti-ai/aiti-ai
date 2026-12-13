import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  PI_RUNTIME_ENV_VAR,
  buildPiRuntimeStatus,
  bundledPiCliCandidates,
  readPiRuntimeVersion,
  resolveBundledPiCli,
  resolveHostPiVersion,
  resolvePiRuntimeCli,
  supportedPiRange,
} = await jiti.import("./pi-runtime.ts");

const CLI_REL = join("@earendil-works", "pi-coding-agent", "dist", "cli.js");

function fakeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "pi-runtime-"));
  return {
    root,
    /** Create <root>/<prefix>/node_modules/... and return the CLI path. */
    cli(prefix = "") {
      const cli = join(root, prefix, "node_modules", CLI_REL);
      const pkgDir = join(root, prefix, "node_modules", "@earendil-works", "pi-coding-agent");
      mkdirSync(join(pkgDir, "dist"), { recursive: true });
      writeFileSync(join(pkgDir, "dist", "cli.js"), "// cli\n");
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0" }));
      writeFileSync(join(root, prefix, "package.json"), JSON.stringify({ name: "@aiti-ai/pi-web", version: "0.21.0-aiti.4" }));
      return cli;
    },
  };
}

test("candidate list matches aiti-pi-agent's bundledCli tiers (source parity)", () => {
  const source = readFileSync(new URL("../extensions/aiti-pi-agent/pi-handle.ts", import.meta.url), "utf8");
  const block = source.slice(source.indexOf("bundledCli() {"), source.indexOf("commands: PI_COMMANDS"));
  // The extension builds the same relative path and probes the same two roots:
  // <pkgDir>/node_modules/... and <pkgDir>/../../...
  assert.match(block, /join\("@earendil-works", "pi-coding-agent", "dist", "cli.js"\)/);
  assert.match(block, /join\(pkgDir, "node_modules", rel\)/);
  assert.match(block, /join\(pkgDir, "\.\.", "\.\.", rel\)/);
  assert.match(block, /join\(pkgDir, "\.next", "standalone", "node_modules", rel\)/);
  assert.match(block, /join\(dirname\(process\.argv\[1\]\), "node_modules", rel\)/);
  // npm install layout: <root>/node_modules/@aiti-ai/pi-web → hoisted dep two levels up.
  const npmInstall = "/srv/node_modules/@aiti-ai/pi-web";
  assert.deepEqual(bundledPiCliCandidates(npmInstall).map(toSlash), [
    "/srv/node_modules/@aiti-ai/pi-web/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    "/srv/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    "/srv/node_modules/@aiti-ai/pi-web/.next/standalone/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  ]);
  // The running server entry (Docker: node .../.next/standalone/server.js) is the
  // last pkgDir-independent fallback, in both implementations.
  assert.deepEqual(
    bundledPiCliCandidates("/app", "/opt/aiti/app/.next/standalone/server.js").map(toSlash).at(-1),
    "/opt/aiti/app/.next/standalone/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  );
});

function toSlash(value) {
  return value.replaceAll("\\", "/");
}

test("bundled CLI: the Docker standalone tree and the server entry are candidates too", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "pi-runtime-standalone-"));
  const cli = join(sandbox, "app", ".next", "standalone", "node_modules", CLI_REL);
  mkdirSync(join(cli, ".."), { recursive: true });
  writeFileSync(cli, "// cli\n");
  assert.equal(resolveBundledPiCli(join(sandbox, "app")), cli);
});

test("bundled CLI: first existing candidate wins, absent tree resolves to null", () => {
  const sandbox = fakeSandbox();
  const cli = sandbox.cli();
  assert.equal(resolveBundledPiCli(sandbox.root), cli);
  assert.equal(resolveBundledPiCli(join(sandbox.root, "elsewhere")), null);
  const npmInstall = join(sandbox.root, "node_modules", "@aiti-ai", "pi-web");
  mkdirSync(npmInstall, { recursive: true });
  const nested = join(sandbox.root, "node_modules", CLI_REL);
  mkdirSync(join(sandbox.root, "node_modules", "@earendil-works", "pi-coding-agent", "dist"), { recursive: true });
  writeFileSync(nested, "// cli\n");
  assert.equal(resolveBundledPiCli(npmInstall), nested);
});

test("runtime resolution order: env override → bundled → PATH → missing", () => {
  const sandbox = fakeSandbox();
  const cli = sandbox.cli();
  const envCli = join(sandbox.root, "custom", "pi-cli.js");
  mkdirSync(join(sandbox.root, "custom"), { recursive: true });
  writeFileSync(envCli, "// custom\n");

  assert.deepEqual(
    resolvePiRuntimeCli({ pkgDir: sandbox.root, env: { [PI_RUNTIME_ENV_VAR]: envCli } }),
    { cliPath: envCli, source: "env" },
  );
  // An explicit path that does not exist falls through instead of failing the spawn later.
  assert.deepEqual(resolvePiRuntimeCli({ pkgDir: sandbox.root, env: { [PI_RUNTIME_ENV_VAR]: "/nope" } }), { cliPath: cli, source: "bundled" });

  const empty = mkdtempSync(join(tmpdir(), "pi-runtime-empty-"));
  assert.deepEqual(
    resolvePiRuntimeCli({ pkgDir: empty, env: {}, which: () => "/usr/bin/pi" }),
    { cliPath: "/usr/bin/pi", source: "path" },
  );
  assert.deepEqual(resolvePiRuntimeCli({ pkgDir: empty, env: {}, which: () => undefined }), { cliPath: null, source: "missing" });
});

test("runtime version comes from the package manifest next to the CLI", () => {
  const sandbox = fakeSandbox();
  const cli = sandbox.cli();
  assert.equal(readPiRuntimeVersion(cli), "1.8.0");
  // A bin shim (npm's `pi` script) is not next to the manifest → unknown here, the
  // caller falls back to a `--version` probe.
  assert.equal(readPiRuntimeVersion(join(sandbox.root, "bin", "pi")), null);
  // A package.json that is not the pi package does not count either.
  const other = join(sandbox.root, "other", "dist", "cli.js");
  mkdirSync(join(sandbox.root, "other", "dist"), { recursive: true });
  writeFileSync(other, "");
  writeFileSync(join(sandbox.root, "other", "package.json"), JSON.stringify({ name: "not-pi", version: "9.9.9" }));
  assert.equal(readPiRuntimeVersion(other), null);
});

test("host SDK version: read from the tree the host resolves, pkgDir-anchored", () => {
  const sandbox = fakeSandbox();
  sandbox.cli();
  // The <pkgDir>/node_modules hit (npm install, source checkout, Docker all share it).
  assert.equal(resolveHostPiVersion(sandbox.root), "1.8.0");
  // A second install root must report its own SDK, not the first one's.
  const other = fakeSandbox();
  other.cli();
  const manifest = join(other.root, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
  writeFileSync(manifest, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "2.0.0" }));
  assert.equal(resolveHostPiVersion(other.root), "2.0.0");
});

test("status assembly: update availability and the supported band", () => {
  const base = {
    currentVersion: "1.8.0",
    source: "bundled",
    cliPath: "/app/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    hostVersion: "1.8.0",
  };

  const upToDate = buildPiRuntimeStatus({ ...base, latestVersion: "1.8.0" });
  assert.equal(upToDate.updateAvailable, false);
  assert.equal(upToDate.latestOutsideSupported, false);
  assert.equal(upToDate.policy, "follow-app");
  assert.equal(upToDate.supported, "~1.8.0");

  const patch = buildPiRuntimeStatus({ ...base, latestVersion: "1.8.1" });
  assert.equal(patch.updateAvailable, true);
  assert.equal(patch.latestOutsideSupported, false);

  const minor = buildPiRuntimeStatus({ ...base, latestVersion: "1.9.0" });
  assert.equal(minor.updateAvailable, true);
  assert.equal(minor.latestOutsideSupported, true);

  const unknown = buildPiRuntimeStatus({
    currentVersion: null,
    source: "missing",
    cliPath: null,
    hostVersion: null,
    latestVersion: null,
  });
  assert.equal(unknown.updateAvailable, false);
  assert.equal(unknown.supported, null);
  assert.equal(unknown.latestOutsideSupported, false);

  const failure = buildPiRuntimeStatus({ ...base, latestVersion: null, error: "registry down" });
  assert.equal(failure.updateAvailable, false);
  assert.equal(failure.error, "registry down");
});

test("supported band is derived from the host SDK, not hard-coded", () => {
  assert.equal(supportedPiRange("1.8.0"), "~1.8.0");
  assert.equal(supportedPiRange(null), null);
});
