/**
 * Client-side VPN status helpers + hook (Tailscale / EasyTier).
 * Event-driven refresh only (mount / focus / visibility / online / explicit).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl, ensureMaterialized, extSvc } from "./host-shim";
import type { Tone } from "./ui-kit";

export interface TailscaleServeRule {
  id: string;
  host: string;
  httpsPort: number;
  mode: "serve" | "funnel";
  url: string;
  proxy: string | null;
  path: string;
  managed: boolean;
  tunnelName?: string;
  tunnelRunning?: boolean;
}

export interface VpnTunnelRow {
  name: string;
  type: "tailscale" | "easytier";
  running: boolean;
  url: string | null;
  target?: number;
  mode?: "serve" | "funnel";
  httpsPort?: number;
  phoneAccess?: {
    setupUrl: string;
    phoneUrl: string;
    phonePort: number;
    gatePort: number;
    user: string | null;
    pairing: boolean;
    nodes: string[];
    networkId?: string;
  };
}

export interface TailscaleVpnStatus {
  installed: boolean;
  path: string | null;
  source: string | null;
  version: string | null;
  backendState: string;
  connected: boolean;
  needsLogin: boolean;
  stopped: boolean;
  dnsName: string | null;
  ips: string[];
  magicDnsSuffix: string | null;
  health: string[];
  authUrl: string | null;
  error: string | null;
  rules: TailscaleServeRule[];
  tunnels: VpnTunnelRow[];
}

export interface EasytierVpnStatus {
  installed: boolean;
  path: string | null;
  source: string | null;
  allowDownload: boolean;
  canInstall: boolean;
  tunnels: VpnTunnelRow[];
}

export interface VpnStatusResponse {
  tailscale: TailscaleVpnStatus;
  easytier: EasytierVpnStatus;
}

export function tailscaleStatusMeta(ts: TailscaleVpnStatus | null | undefined): { tone: Tone; key: string } {
  if (!ts) return { tone: "dim", key: "vpn.status.unknown" };
  if (!ts.installed) return { tone: "dim", key: "vpn.status.notInstalled" };
  if (ts.error) return { tone: "danger", key: "vpn.status.error" };
  if (ts.connected) return { tone: "ok", key: "vpn.status.connected" };
  if (ts.needsLogin) return { tone: "warn", key: "vpn.status.needsLogin" };
  if (ts.stopped) return { tone: "dim", key: "vpn.status.stopped" };
  return { tone: "warn", key: "vpn.status.unknown" };
}

export function easytierStatusMeta(et: EasytierVpnStatus | null | undefined): { tone: Tone; key: string } {
  if (!et) return { tone: "dim", key: "vpn.status.unknown" };
  if (et.installed) return { tone: "ok", key: "vpn.status.installed" };
  if (et.canInstall) return { tone: "warn", key: "vpn.status.installable" };
  return { tone: "dim", key: "vpn.status.notInstalled" };
}

export async function fetchVpnStatus(): Promise<VpnStatusResponse> {
  const r = await fetch(apiUrl("/api/extensions/service-tunnels/vpn-status"), { cache: "no-store" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error || `HTTP ${r.status}`);
  return j as VpnStatusResponse;
}

export async function vpnAction(action: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await fetch(apiUrl("/api/extensions/service-tunnels/vpn-action"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...(body ?? {}) }),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok || typeof j.error === "string") throw new Error(String(j.error || `HTTP ${r.status}`));
  return j;
}

export function useVpnStatus(opts?: { enabled?: boolean }) {
  const enabled = opts?.enabled !== false;
  const [status, setStatus] = useState<VpnStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const reload = useCallback((silent = true): Promise<void> => {
    if (!enabled) return Promise.resolve();
    if (!silent) setLoading(true);
    return fetchVpnStatus()
      .then((d) => {
        if (!alive.current) return;
        setStatus(d);
        setError(null);
      })
      .catch((e) => { if (alive.current) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (alive.current) setLoading(false); });
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    reload(true);
    const onWake = () => { if (document.visibilityState !== "hidden") reload(true); };
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.removeEventListener("focus", onWake);
      window.removeEventListener("online", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [enabled, reload]);
  return { status, loading, error, reload, setError };
}

/** Open the aiti-cmd terminal UI on a backend-created session (materializes the lazy provider first). */
export async function openCmdTerminal(sessionId: string, title?: string): Promise<boolean> {
  type Open = (id: string, title?: string) => void;
  let svc = extSvc<Open>("aiti-cmd.open-session");
  if (typeof svc !== "function") {
    const pending = ensureMaterialized("aiti-cmd");
    if (pending) { try { await pending; } catch { /* provider absent */ } }
    svc = extSvc<Open>("aiti-cmd.open-session");
  }
  if (typeof svc === "function") { try { svc(sessionId, title); return true; } catch { /* fall through */ } }
  const legacy = (window as unknown as { __aitiCmd?: { openSession?: Open } }).__aitiCmd?.openSession;
  if (typeof legacy === "function") { try { legacy(sessionId, title); return true; } catch { /* fall through */ } }
  return false;
}

export { fixCommandsFromText, pickFixCommand, openExternalUrl } from "./vpn-fix";
