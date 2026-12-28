import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseTailscaleStatus,
  parseServeRules,
  readVpnStatus,
  startTailscaleLogin,
  stopTailscale,
  stopTailscaleRule,
  installEasytierCore,
  stopVpnTunnel,
  TAILSCALE_CLI_PORTS,
} from "./vpn.ts";
import { handleVpnApi } from "./api/vpn.ts";

const statusOk = {
  BackendState: "Running",
  AuthURL: "",
  MagicDNSSuffix: "tailnet.ts.net",
  Health: [],
  Self: {
    DNSName: "node.tailnet.ts.net.",
    TailscaleIPs: ["100.64.0.2", "fd7a:115c:a1e0::2"],
  },
};
const serveStatus = {
  TCP: { "443": { HTTPS: true } },
  Web: {
    "node.tailnet.ts.net:443": {
      Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
    },
    "node.tailnet.ts.net:8443": {
      Handlers: {
        "/app": { Proxy: "http://127.0.0.1:4000" },
      },
    },
  },
  AllowFunnel: {
    "node.tailnet.ts.net:443": true,
  },
};

test("parseTailscaleStatus: running / needs login / invalid JSON", () => {
  const s = parseTailscaleStatus(JSON.stringify(statusOk));
  assert.equal(s.backendState, "Running");
  assert.equal(s.dnsName, "node.tailnet.ts.net");
  assert.deepEqual(s.ips, ["100.64.0.2", "fd7a:115c:a1e0::2"]);
  assert.equal(s.magicDnsSuffix, "tailnet.ts.net");

  const n = parseTailscaleStatus(JSON.stringify({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/xyz", Self: { DNSName: "" }, Health: ["Tailscale is stopped."] }));
  assert.equal(n.backendState, "NeedsLogin");
  assert.equal(n.dnsName, null);
  assert.equal(n.authUrl, "https://login.tailscale.com/a/xyz");
  assert.deepEqual(n.health, ["Tailscale is stopped."]);

  assert.throws(() => parseTailscaleStatus("{bad"), /invalid JSON/);
});

test("parseServeRules: serve + funnel + path rules", () => {
  const rules = parseServeRules(JSON.stringify(serveStatus), { dnsName: "node.tailnet.ts.net" });
  assert.equal(rules.length, 2);
  assert.deepEqual(
    rules.map((r) => ({ port: r.httpsPort, mode: r.mode, url: r.url, proxy: r.proxy, path: r.path })),
    [
      { port: 443, mode: "funnel", url: "https://node.tailnet.ts.net", proxy: "http://127.0.0.1:3000", path: "/" },
      { port: 8443, mode: "serve", url: "https://node.tailnet.ts.net:8443/app", proxy: "http://127.0.0.1:4000", path: "/app" },
    ],
  );
  assert.deepEqual(parseServeRules(""), []);
  assert.deepEqual(parseServeRules("{}"), []);
  assert.deepEqual(parseServeRules("{bad"), []);
});

test("readVpnStatus: installed Running parses rules, marks managed tunnels, lists EasyTier tunnels", async () => {
  const st = {
    tools: {
      resolve: (name) => (name === "tailscale" ? "/fake/tailscale" : name === "easytier" ? "/fake/easytier-core" : null),
      allowDownload: () => true,
    },
    tunnels: {
      list: () => [
        { name: "svc", type: "tailscale", running: true, url: "https://node.tailnet.ts.net", external: { provider: "tailscale", mode: "funnel", httpsPort: 443 } },
        { name: "off", type: "tailscale", running: false, url: null, external: { provider: "tailscale", mode: "serve", httpsPort: 8443 } },
        { name: "phone", type: "easytier", running: true, url: null, phoneAccess: { setupUrl: "http://127.0.0.1:9/tok/", phoneUrl: "http://127.0.0.1:4180", phonePort: 4180, gatePort: 24567, user: "alice", pairing: true, nodes: ["tcp://n:11010"] } },
      ],
      configs: () => [
        { name: "svc", type: "tailscale", target: 3000, access: "funnel", httpsPort: 443 },
        { name: "off", type: "tailscale", target: 4000, access: "serve", httpsPort: 8443 },
        { name: "phone", type: "easytier", target: 4180 },
      ],
    },
  };
  const calls = [];
  const run = async (bin, args) => {
    calls.push(args.join(" "));
    if (args[0] === "version") return { stdout: "1.106.4\n  tailscale commit: abc\n", stderr: "", code: 0 };
    if (args[0] === "status") return { stdout: JSON.stringify(statusOk), stderr: "", code: 0 };
    if (args[0] === "serve" && args[1] === "status") return { stdout: JSON.stringify(serveStatus), stderr: "", code: 0 };
    return { stdout: "", stderr: "unexpected", code: 2 };
  };
  const out = await readVpnStatus(st, { run, now: () => 1000 });
  assert.equal(out.tailscale.installed, true);
  assert.equal(out.tailscale.version, "1.106.4");
  assert.equal(out.tailscale.connected, true);
  assert.equal(out.tailscale.dnsName, "node.tailnet.ts.net");
  assert.equal(out.tailscale.error, null);
  assert.equal(out.tailscale.rules.length, 2);
  const r443 = out.tailscale.rules.find((r) => r.httpsPort === 443);
  assert.equal(r443.managed, true);
  assert.equal(r443.tunnelName, "svc");
  assert.equal(r443.tunnelRunning, true);
  assert.equal(out.tailscale.rules.find((r) => r.httpsPort === 8443).managed, false);
  assert.equal(out.tailscale.tunnels.length, 2);
  assert.equal(out.tailscale.tunnels.find((x) => x.name === "svc").httpsPort, 443);
  assert.equal(out.easytier.installed, true);
  assert.equal(out.easytier.canInstall, false);
  assert.equal(out.easytier.tunnels.length, 1);
  assert.equal(out.easytier.tunnels[0].phoneAccess.user, "alice");
  assert.ok(calls.includes("status --json"));
});

test("readVpnStatus: missing tools + NeedsLogin + error degrade cleanly", async () => {
  const empty = {
    tools: { resolve: () => null, allowDownload: () => false },
    tunnels: { list: () => [], configs: () => [] },
  };
  let out = await readVpnStatus(empty, { run: async () => { throw new Error("should not run"); } });
  assert.equal(out.tailscale.installed, false);
  assert.equal(out.tailscale.backendState, "NotInstalled");
  assert.equal(out.easytier.installed, false);
  assert.equal(out.easytier.canInstall, false);
  assert.equal(out.easytier.allowDownload, false);

  const st = {
    tools: { resolve: (n) => (n === "tailscale" ? "/fake/ts" : null), allowDownload: () => false },
    tunnels: { list: () => [], configs: () => [] },
  };
  const needsLogin = { BackendState: "NeedsLogin", Self: { DNSName: "" }, Health: ["Tailscale is stopped."] };
  const run = async (_bin, args) => {
    if (args[0] === "version") return { stdout: "", stderr: "", code: 1 };
    if (args[0] === "status") return { stdout: JSON.stringify(needsLogin), stderr: "", code: 0 };
    if (args[0] === "serve") return { stdout: "{}", stderr: "", code: 0 };
    return { stdout: "", stderr: "", code: 0 };
  };
  out = await readVpnStatus(st, { run });
  assert.equal(out.tailscale.needsLogin, true);
  assert.equal(out.tailscale.connected, false);
  assert.equal(out.tailscale.error, null);
  assert.equal(out.easytier.canInstall, false);

  const badRun = async (_bin, args) => (args[0] === "status" ? { stdout: "", stderr: "access denied", code: 1 } : { stdout: "", stderr: "", code: 0 });
  out = await readVpnStatus(st, { run: badRun });
  assert.equal(out.tailscale.error, "access denied");
  assert.equal(out.tailscale.backendState, "Unknown");
});

test("startTailscaleLogin captures login URL from CLI output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-vpn-login-"));
  try {
    const bin = join(dir, "tailscale");
    writeFileSync(bin, "#!/usr/bin/env node\nprocess.stderr.write('To authenticate, visit: https://login.tailscale.com/a/test123\\n');\nsetTimeout(() => process.exit(0), 30);\n");
    chmodSync(bin, 0o755);
    const res = await startTailscaleLogin({}, { resolveTool: () => bin });
    assert.equal(res.ok, true);
    assert.equal(res.pending, true);
    assert.equal(res.authUrl, "https://login.tailscale.com/a/test123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installEasytierCore respects allowDownload and stopVpnTunnel only accepts VPN tunnels", async () => {
  let ensured = 0;
  const stOk = {
    tools: {
      allowDownload: () => true,
      ensure: async (name) => { ensured += 1; assert.equal(name, "easytier"); return "/cache/easytier-core"; },
    },
    tunnels: { list: () => [], configs: () => [] },
  };
  const res = await installEasytierCore(stOk);
  assert.deepEqual(res, { ok: true, path: "/cache/easytier-core" });
  assert.equal(ensured, 1);
  const stOff = { tools: { allowDownload: () => false, ensure: async () => { throw new Error("should not install"); } }, tunnels: { list: () => [], configs: () => [] } };
  await assert.rejects(() => installEasytierCore(stOff), /online tool downloads are disabled/);
  const stNoVpn = { tunnels: { list: () => [{ name: "cf", type: "cloudflared", running: true }], configs: () => [] } };
  await assert.rejects(() => stopVpnTunnel(stNoVpn, "cf"), /not a VPN tunnel/);
});

test("stopTailscaleRule port validation + external off invokes CLI", async () => {
  assert.deepEqual([...TAILSCALE_CLI_PORTS], [443, 8443, 10000]);
  const st = { tunnels: { list: () => [], configs: () => [] }, tools: { resolve: () => null } };
  await assert.rejects(() => stopTailscaleRule(st, 80, "serve"), /invalid Tailscale HTTPS port/);
  await assert.rejects(() => stopTailscaleRule(st, 443, "bogus"), /invalid Tailscale mode/);
  const dir = mkdtempSync(join(tmpdir(), "st-vpn-off-"));
  try {
    const log = join(dir, "args.txt");
    const bin = join(dir, "tailscale");
    writeFileSync(bin, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' '));\n`);
    chmodSync(bin, 0o755);
    const res = await stopTailscaleRule(st, 8443, "funnel", { resolveTool: () => bin });
    assert.equal(res.ok, true);
    assert.equal(res.kind, "external");
    const fs = await import("node:fs");
    assert.equal(fs.readFileSync(log, "utf8"), "funnel --https=8443 off");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handleVpnApi: missing tools status + action validation", async () => {
  const prev = globalThis.__piServiceTunnels;
  globalThis.__piServiceTunnels = {
    tools: { resolve: () => null, allowDownload: () => false },
    tunnels: { list: () => [], configs: () => [] },
  };
  try {
    const ctx = { method: "GET", path: ["vpn-status"], searchParams: new URLSearchParams() };
    const res = await handleVpnApi(new Request("http://x/vpn-status"), ctx, { toolStatus: () => [], allowDownload: () => false });
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.tailscale.installed, false);
    assert.equal(d.easytier.installed, false);

    const bad = await handleVpnApi(new Request("http://x/vpn-action", { method: "POST", body: JSON.stringify({ action: "nope" }) }), { method: "POST", path: ["vpn-action"], searchParams: new URLSearchParams() });
    assert.equal(bad.status, 400);
    const badPort = await handleVpnApi(new Request("http://x/vpn-action", { method: "POST", body: JSON.stringify({ action: "tailscale-stop-rule", httpsPort: 80, mode: "serve" }) }), { method: "POST", path: ["vpn-action"], searchParams: new URLSearchParams() });
    assert.equal(badPort.status, 400);
  } finally {
    if (prev === undefined) delete globalThis.__piServiceTunnels;
    else globalThis.__piServiceTunnels = prev;
  }
});

test("handleVpnApi tailscale-fix: runs the privileged fix in an aiti-cmd terminal session", async () => {
  const prev = globalThis.__piServiceTunnels;
  globalThis.__piServiceTunnels = {
    tools: { resolve: () => null, allowDownload: () => false },
    tunnels: { list: () => [], configs: () => [] },
  };
  try {
    const calls = [];
    const services = {
      get: (name) => name === "aiti-cmd.runner"
        ? { run: (o) => { calls.push(o); return { ok: true, sessionId: "sid-1" }; } }
        : undefined,
    };
    const baseCtx = { method: "POST", path: ["vpn-action"], searchParams: new URLSearchParams(), services };
    const post = (ctx, body) => handleVpnApi(new Request("http://x/vpn-action", { method: "POST", body: JSON.stringify(body) }), ctx);

    // Default command: the one-time operator grant
    let res = await post(baseCtx, { action: "tailscale-fix" });
    assert.equal(res.status, 200);
    let d = await res.json();
    assert.equal(d.ok, true);
    assert.equal(d.sessionId, "sid-1");
    assert.equal(calls[0].command, "sudo tailscale set --operator=$USER");
    assert.equal(calls[0].source, "service");

    // Explicit suggestion from the Tailscale CLI output is accepted
    res = await post(baseCtx, { action: "tailscale-fix", command: "sudo tailscale up --timeout=15s" });
    assert.equal(res.status, 200);
    assert.equal(calls[1].command, "sudo tailscale up --timeout=15s");

    // Anything else is rejected before reaching the runner
    res = await post(baseCtx, { action: "tailscale-fix", command: "sudo rm -rf /" });
    assert.equal(res.status, 400);
    assert.equal(calls.length, 2);

    // Missing aiti-cmd runner → 503 (UI falls back to showing the command)
    res = await post({ method: "POST", path: ["vpn-action"], searchParams: new URLSearchParams() }, { action: "tailscale-fix" });
    assert.equal(res.status, 503);
  } finally {
    if (prev === undefined) delete globalThis.__piServiceTunnels;
    else globalThis.__piServiceTunnels = prev;
  }
});

test("stopTailscale / tailscale-down disconnects via `tailscale down`", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-vpn-down-"));
  const prev = globalThis.__piServiceTunnels;
  try {
    const log = join(dir, "args.txt");
    const bin = join(dir, "tailscale");
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
if (process.env.ST_FAIL_DOWN === '1') { process.stderr.write('Access denied'); process.exit(1); }
process.exit(0);
`);
    chmodSync(bin, 0o755);

    const res = await stopTailscale({}, { resolveTool: () => bin });
    assert.deepEqual(res, { ok: true });
    assert.equal(readFileSync(log, "utf8").trim(), "down");

    // API action resolves the tool through the service-tunnels instance
    globalThis.__piServiceTunnels = {
      tools: { resolve: () => bin, allowDownload: () => false },
      tunnels: { list: () => [], configs: () => [] },
    };
    const ctx = { method: "POST", path: ["vpn-action"], searchParams: new URLSearchParams() };
    const apiRes = await handleVpnApi(new Request("http://x/vpn-action", { method: "POST", body: JSON.stringify({ action: "tailscale-down" }) }), ctx);
    assert.equal(apiRes.status, 200);
    assert.deepEqual(await apiRes.json(), { ok: true });
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);

    // Failure surfaces the CLI error
    process.env.ST_FAIL_DOWN = "1";
    await assert.rejects(() => stopTailscale({}, { resolveTool: () => bin }), /tailscale down failed: Access denied/);
  } finally {
    delete process.env.ST_FAIL_DOWN;
    if (prev === undefined) delete globalThis.__piServiceTunnels;
    else globalThis.__piServiceTunnels = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
