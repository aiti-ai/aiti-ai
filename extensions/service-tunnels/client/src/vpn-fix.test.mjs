/**
 * Client VPN fix helpers: extract the `tailscale …` commands suggested in a CLI
 * failure message and pick the preferred one (the one-time --operator grant).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runEsbuild } from "@aiti-ai/ext-shared/esbuild-bin";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "st-vpn-fix-"));
const esbuildBin = join(here, "..", "..", "node_modules", "esbuild", "bin", "esbuild");
const outfile = join(tmp, "vpn-fix.mjs");
await runEsbuild(esbuildBin, [join(here, "vpn-fix.ts"), "--bundle", "--format=esm", "--platform=neutral",
  "--outfile=" + outfile, "--log-level=error"]);
const mod = await import(pathToFileURL(outfile));

const denied = "tailscale up failed: Access denied: checkprefs access denied Use 'sudo tailscale up --timeout=15s'. To not require root, use 'sudo tailscale set --operator=$USER' once.";

test("fixCommandsFromText extracts quoted tailscale commands without duplicates", () => {
  assert.deepEqual(mod.fixCommandsFromText(denied), [
    "sudo tailscale up --timeout=15s",
    "sudo tailscale set --operator=$USER",
  ]);
  assert.deepEqual(mod.fixCommandsFromText(denied + " Again: 'sudo tailscale up --timeout=15s'"), [
    "sudo tailscale up --timeout=15s",
    "sudo tailscale set --operator=$USER",
  ]);
  assert.deepEqual(mod.fixCommandsFromText("other failure 'foo bar'"), []);
  assert.deepEqual(mod.fixCommandsFromText(""), []);
  assert.deepEqual(mod.fixCommandsFromText("VPN 操作失败: tailscale up failed: " + denied), [
    "sudo tailscale up --timeout=15s",
    "sudo tailscale set --operator=$USER",
  ]);
  // Only commands the server accepts may surface as Run fix suggestions
  assert.deepEqual(mod.fixCommandsFromText("Use 'sudo tailscale up --force-reauth'. Then 'tailscale down'."), []);
  assert.deepEqual(mod.fixCommandsFromText("Use 'sudo tailscale up --force-reauth' or 'sudo tailscale set --operator=$USER'."), [
    "sudo tailscale set --operator=$USER",
  ]);
});

test("pickFixCommand prefers the one-time --operator grant", () => {
  assert.equal(mod.pickFixCommand(["sudo tailscale up --timeout=15s", "sudo tailscale set --operator=$USER"]), "sudo tailscale set --operator=$USER");
  assert.equal(mod.pickFixCommand(["sudo tailscale up --timeout=15s"]), "sudo tailscale up --timeout=15s");
  assert.equal(mod.pickFixCommand([]), null);
});

test("openExternalUrl opens links in a new window and leaves modified clicks alone", () => {
  const calls = [];
  let prevented = 0;
  mod.openExternalUrl({ preventDefault: () => { prevented++; }, button: 0 }, "https://login.tailscale.com/a/x", (u, t, f) => calls.push([u, t, f]));
  assert.equal(prevented, 1);
  assert.deepEqual(calls, [["https://login.tailscale.com/a/x", "_blank", "noopener,noreferrer"]]);
  // Modified clicks / non-primary buttons: browser handles them natively
  mod.openExternalUrl({ preventDefault: () => { prevented++; }, metaKey: true }, "https://x/y", (u) => calls.push(u));
  mod.openExternalUrl({ preventDefault: () => { prevented++; }, button: 1 }, "https://x/y", (u) => calls.push(u));
  assert.equal(prevented, 1);
  assert.equal(calls.length, 1);
  // open threw: leave the anchor's native target=_blank as fallback (no preventDefault)
  mod.openExternalUrl({ preventDefault: () => { prevented++; } }, "https://x/y", () => { throw new Error("blocked"); });
  assert.equal(prevented, 1);
  // Empty url: no-op
  mod.openExternalUrl({ preventDefault: () => { prevented++; } }, "", (u) => calls.push(u));
  assert.equal(prevented, 1);
  assert.equal(calls.length, 1);
});

test("i18n: VPN fix keys exist in both en and zh-CN tables", () => {
  const i18n = readFileSync(new URL("../../server/i18n.ts", import.meta.url), "utf8");
  for (const key of ["vpn.action.runFix", "vpn.fix.terminalTitle", "vpn.fix.started", "vpn.fix.noTerminal"]) {
    const re = new RegExp(`"${key.replace(/\./g, "\\.")}"`, "g");
    assert.equal((i18n.match(re) || []).length, 2, key);
  }
});

test("cleanup", () => { rmSync(tmp, { recursive: true, force: true }); });
