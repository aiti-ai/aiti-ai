/**
 * api/vpn-status + api/vpn-action — VPN provider status and controls for the
 * Service ports / Service management UI (Tailscale, EasyTier).
 */
import { getServiceTunnels } from "../integration.ts";
import {
  readVpnStatus,
  startTailscaleLogin,
  stopTailscaleRule,
  installEasytierCore,
  stopVpnTunnel,
  TAILSCALE_CLI_PORTS,
  type TailscaleAccessMode,
} from "../vpn.ts";
import type { ExtApiContextLike } from "../api.ts";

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
