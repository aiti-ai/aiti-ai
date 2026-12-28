/**
 * api/vpn-status + api/vpn-action — VPN provider status and controls for the
 * Service ports / Service management UI (Tailscale, EasyTier).
 */
import { getServiceTunnels } from "../integration.ts";
import {
  readVpnStatus,
  startTailscaleLogin,
  stopTailscale,
  stopTailscaleRule,
  installEasytierCore,
  stopVpnTunnel,
  TAILSCALE_CLI_PORTS,
  type TailscaleAccessMode,
} from "../vpn.ts";
import type { ExtApiContextLike } from "../api.ts";

/** Privileged Tailscale fix commands allowed through (the suggestions the CLI itself prints). */
const FIX_COMMAND_RE = /^(?:sudo\s+)?tailscale\s+(?:up(?:\s+--timeout=\d+s)?|set\s+--operator=(?:\$USER|[A-Za-z0-9._-]{1,64}))$/;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export async function handleVpnApi(
  req: Request,
  ctx: ExtApiContextLike,
  helpers?: { toolStatus?: () => unknown; allowDownload?: () => boolean },
): Promise<Response | null> {
  const p = ctx.path || [];
  if (p[0] === "vpn-status") {
    if (req.method !== "GET") return json({ error: "GET only" }, 405);
    try {
      const st = getServiceTunnels();
      const status = await readVpnStatus(st, {
        ...(helpers?.toolStatus ? { toolStatus: helpers.toolStatus() } : {}),
        ...(helpers?.allowDownload ? { allowDownload: helpers.allowDownload() } : {}),
      });
      return json(status);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }
  if (p[0] !== "vpn-action") return null;
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = String(body.action ?? "");
    const st = getServiceTunnels();
    switch (action) {
      case "tailscale-up": {
        const res = await startTailscaleLogin(st);
        return json(res);
      }
      case "tailscale-down": {
        const res = await stopTailscale(st);
        return json(res);
      }
      case "tailscale-fix": {
        // Privileged permission fix (e.g. `sudo tailscale set --operator=$USER`): run it in a
        // real PTY terminal session via aiti-cmd so sudo can ask for the password interactively.
        const want = String(body.command ?? "").trim();
        const command = want || "sudo tailscale set --operator=$USER";
        if (!FIX_COMMAND_RE.test(command)) {
          return json({ error: `unsupported fix command: ${command.slice(0, 120)}` }, 400);
        }
        type RunResult = { ok?: boolean; sessionId?: string; error?: string };
        const runner = ctx.services?.get?.("aiti-cmd.runner") as {
          run?: (opts: { command: string; name?: string; source?: string; sandbox?: string }) => RunResult | Promise<RunResult>;
        } | undefined;
        if (!runner || typeof runner.run !== "function") {
          return json({ error: "aiti-cmd terminal extension is not available" }, 503);
        }
        const r = await Promise.resolve(runner.run({ command, name: "Tailscale fix", source: "service", sandbox: "none" }));
        if (!r?.ok || !r.sessionId) return json({ error: r?.error || "failed to start terminal session" }, 500);
        return json({ ok: true, sessionId: r.sessionId, command });
      }
      case "tailscale-stop-rule": {
        const httpsPort = Number(body.httpsPort);
        if (!TAILSCALE_CLI_PORTS.includes(httpsPort as (typeof TAILSCALE_CLI_PORTS)[number])) {
          return json({ error: "invalid httpsPort (expected 443, 8443 or 10000)" }, 400);
        }
        const mode = body.mode === "funnel" ? "funnel" : body.mode === "serve" ? "serve" : (null as TailscaleAccessMode | null);
        if (!mode) return json({ error: "mode must be serve or funnel" }, 400);
        const res = await stopTailscaleRule(st, httpsPort, mode);
        return json(res);
      }
      case "easytier-install": {
        const res = await installEasytierCore(st);
        return json(res);
      }
      case "stop-tunnel": {
        const name = String(body.name ?? "");
        const res = await stopVpnTunnel(st, name);
        return json(res);
      }
      case "tailscale-refresh":
        return json({ ok: true });
      default:
        return json({ error: `unknown action: ${action}` }, 400);
    }
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
}
