/**
 * Provider grouping for PortsTab / SelfTab: VPN first, EasyTier before
 * Tailscale, existing favorites/schema order inside the tunnel group.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runEsbuild } from "@aiti-ai/ext-shared/esbuild-bin";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "st-groups-"));
const esbuildBin = join(here, "..", "..", "node_modules", "esbuild", "bin", "esbuild");
const outfile = join(tmp, "tunnel-groups.mjs");
await runEsbuild(esbuildBin, [join(here, "tunnel-groups.ts"), "--bundle", "--format=esm", "--platform=neutral",
  "--outfile=" + outfile, "--log-level=error"]);
const mod = await import(pathToFileURL(outfile));

const metas = {
  easytier: { group: "vpn", order: 10 },
  tailscale: { group: "vpn", order: 20 },
  cloudflared: { favorite: true },
  localtunnel: { favorite: true },
  ngrok: {},
};
const groups = [
  { id: "vpn", label: "VPN", order: 0 },
  { id: "tunnel", label: "Tunnel", order: 1 },
];

test("VPN first, EasyTier before Tailscale; schema/favorite order kept in tunnel group", () => {
  const counts = { cloudflared: 1, localtunnel: 1, ngrok: 2, easytier: 2, tailscale: 2 };
  const out = mod.groupTunnelOptions(["ngrok", "tailscale", "cloudflared", "easytier", "localtunnel"], metas, groups, counts);
  assert.deepEqual(out.map((g) => [g.id, g.label]), [["vpn", "VPN"], ["tunnel", "Tunnel"]]);
  assert.deepEqual(out[0].types, ["easytier", "tailscale"]);
  assert.deepEqual(out[1].types, ["cloudflared", "localtunnel", "ngrok"]);
});

test("empty VPN group omitted (e.g. TCP filter hides tailscale/easytier)", () => {
  const out = mod.groupTunnelOptions(["cloudflared", "localtunnel"], metas, groups, { cloudflared: 1, localtunnel: 1 });
  assert.deepEqual(out.map((g) => g.id), ["tunnel"]);
  assert.deepEqual(out[0].types, ["cloudflared", "localtunnel"]);
});

test("missing groups fallback still places VPN first; unknown group appended", () => {
  const out = mod.groupTunnelOptions(["custom", "tailscale", "cloudflared"], { ...metas, custom: { group: "other" } }, null, {});
  assert.deepEqual(out.map((g) => g.id), ["vpn", "tunnel", "other"]);
  assert.deepEqual(out.at(-1).types, ["custom"]);
  const vpnOnly = mod.groupTunnelOptions(["tailscale", "easytier"], metas, null, {});
  assert.deepEqual(vpnOnly[0].types, ["easytier", "tailscale"]);
});

test("清理", () => { rmSync(tmp, { recursive: true, force: true }); });
