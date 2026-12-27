/**
 * Extension CLI registration tests (`piWeb.cli` → `pi-web vs ...`).
 *
 * The pi-web launcher lives in the sibling checkout (`../aiti-ai`); the host
 * invocation test skips when it is not available.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import runVs from "../cli/pi-web-cli.mjs";

const EXT_DIR = fileURLToPath(new URL("..", import.meta.url));
const HOST_BIN = process.env.AITI_PI_WEB_BIN || fileURLToPath(new URL("../../../../aiti-ai/bin/pi-web.js", import.meta.url));

test("package.json declares the vs CLI namespace with an existing entry", () => {
  const pkg = JSON.parse(readFileSync(join(EXT_DIR, "package.json"), "utf8"));
  const declared = pkg.piWeb?.cli;
  assert.ok(Array.isArray(declared), "piWeb.cli must be an array");
  const vs = declared.find((item) => item.name === "vs");
  assert.ok(vs, "piWeb.cli declares the vs namespace");
  assert.equal(vs.entry, "./cli/pi-web-cli.mjs");
  assert.ok(existsSync(join(EXT_DIR, vs.entry)), "declared CLI entry exists");
  const extensions = pkg.piWeb?.extensions;
  assert.ok(Array.isArray(extensions) && extensions.some((item) => item.id === "aiti-video-studio"), "piWeb.extensions stays declared (host manifest parser requires it)");
});

test("extension CLI entry maps ctx.dataRoot to the extension data dir", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-piweb-entry-"));
  const webDataRoot = join(root, "web-data");
  const chunks = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const code = await runVs({
      namespace: "vs",
      argv: ["gen-providers", "path", "--json"],
      dataRoot: webDataRoot,
      extension: { id: "aiti-video-studio", dir: EXT_DIR, version: "0.0.0" },
    });
    assert.equal(code, 0);
    const out = JSON.parse(chunks.join("").trim());
    assert.equal(out.path, join(webDataRoot, "aiti-video-studio", "config", "generation-providers.json"));
  } finally {
    process.stdout.write = origWrite;
    rmSync(root, { recursive: true, force: true });
  }
});

test("pi-web launcher discovers the vs namespace and dispatches --help", { skip: !existsSync(HOST_BIN) ? `pi-web launcher not found: ${HOST_BIN}` : false, timeout: 60_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vs-piweb-root-"));
  try {
    const extensions = join(root, "extensions");
    mkdirSync(extensions, { recursive: true });
    symlinkSync(EXT_DIR, join(extensions, "aiti-video-studio"), process.platform === "win32" ? "junction" : "dir");
    const res = spawnSync(process.execPath, [HOST_BIN, "vs", "--root", root, "--help"], {
      env: { ...process.env, AITI_VS_DATA_ROOT: join(root, "data") },
      encoding: "utf8",
      timeout: 50_000,
    });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /pi-web vs record\s+<project-dir\|project-key>/);
    assert.match(res.stdout, /Direct execution \(without the pi-web launcher\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pi-web --help lists the vs namespace when the extension is installed in the root", { skip: !existsSync(HOST_BIN) ? `pi-web launcher not found: ${HOST_BIN}` : false, timeout: 60_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vs-piweb-help-"));
  try {
    const extensions = join(root, "extensions");
    mkdirSync(extensions, { recursive: true });
    symlinkSync(EXT_DIR, join(extensions, "aiti-video-studio"), process.platform === "win32" ? "junction" : "dir");
    const res = spawnSync(process.execPath, [HOST_BIN, "--help"], {
      env: { ...process.env, PI_WEB_EXTENSIONS_DIR: extensions },
      encoding: "utf8",
      timeout: 50_000,
    });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /ext\s+aiti-extman@|demo\s+demo@/);
    assert.match(res.stdout, /vs\s+aiti-video-studio@\d+\.\d+\.\d+\s+Video Studio CLI/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
