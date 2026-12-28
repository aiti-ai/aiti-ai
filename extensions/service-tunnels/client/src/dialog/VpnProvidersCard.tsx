/**
 * VPN providers card (SelfTab / Service management): Tailscale & EasyTier
 * status, login, Serve/Funnel rules and tunnel lifecycle actions.
 */
import { useEffect, useState } from "react";
import { apiUrl } from "../host-shim";
import {
  Alert, Badge, btnStyle, Card, Icon, inputStyle, monoText, SectionLabel, selectStyle, StatusDot, toneColor,
} from "../ui-kit";
import { ConfirmDialog, providerDisplayLabel } from "./shared";
import {
  easytierStatusMeta, tailscaleStatusMeta, useVpnStatus, vpnAction,
  fixCommandsFromText, openCmdTerminal, openExternalUrl, pickFixCommand,
  type TailscaleServeRule,
} from "../vpn-status";

type Msg = { tone: "ok" | "danger" | "warn" | "neutral"; text: string; link?: string };
type ConfirmState = { title: string; body: string; label: string; onConfirm: () => void };

export function VpnProvidersCard({ t, onChanged, providers, authMetas }: {
  t: (key: string, params?: Record<string, string>) => string;
  onChanged?: () => void;
  providers?: string[] | null;
  authMetas?: Record<string, { label?: string }> | null;
}) {
  const { status, loading, error, reload } = useVpnStatus();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [port, setPort] = useState("");
  const [accessMode, setAccessMode] = useState<"serve" | "funnel">("serve");
  const [httpsPort, setHttpsPort] = useState("443");
  const [authProvider, setAuthProvider] = useState("portal");

  const authChoices = (providers && providers.length ? providers : ["portal", "basic", "authelia"])
    .filter((p) => p && p !== "none" && p !== "ssh");
  const effectiveAuth = authChoices.includes(authProvider) ? authProvider : (authChoices.includes("portal") ? "portal" : authChoices[0] ?? "portal");

  const ts = status?.tailscale;
  const et = status?.easytier;
  const tsMeta = tailscaleStatusMeta(ts);
  const etMeta = easytierStatusMeta(et);
  const tsConnected = !!ts?.connected;
  const msgFixes = msg ? fixCommandsFromText(msg.text) : [];
  const tsErrorFixes = ts?.error ? fixCommandsFromText(ts.error) : [];

  useEffect(() => {
    if (tsConnected) setMsg((m) => (m && m.tone === "warn" ? null : m));
  }, [tsConnected]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg({ tone: "danger", text: `${t("vpn.actionFailed")}: ${e instanceof Error ? e.message : String(e)}` });
      reload(true);
    } finally {
      setBusy(null);
    }
  };

  const runFix = async (commands: string[]) => {
    const command = pickFixCommand(commands);
    if (!command) return;
    setBusy("ts-fix");
    setMsg(null);
    try {
      const res = await vpnAction("tailscale-fix", { command });
      const sessionId = typeof res.sessionId === "string" ? res.sessionId : "";
      if (!sessionId) throw new Error("terminal session was not created");
      const opened = await openCmdTerminal(sessionId, t("vpn.fix.terminalTitle"));
      setMsg({ tone: "warn", text: opened ? t("vpn.fix.started") : `${t("vpn.fix.noTerminal")}: ${command}` });
    } catch (e) {
      setMsg({ tone: "danger", text: `${t("vpn.actionFailed")}: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const signIn = () => run("ts-login", async () => {
    const res = await vpnAction("tailscale-up");
    await reload(true);
    const url = typeof res.authUrl === "string" ? res.authUrl : null;
    if (url) setMsg({ tone: "warn", text: t("vpn.tailscale.loginStarted"), link: url });
    else if (res.pending) setMsg({ tone: "warn", text: t("vpn.tailscale.waitingLogin") });
    else setMsg({ tone: "ok", text: t("vpn.status.connected") });
    onChanged?.();
  });

  const installEasyTier = () => run("et-install", async () => {
    await vpnAction("easytier-install");
    await reload(true);
    setMsg({ tone: "ok", text: `${t("vpn.easytier")} · ${t("vpn.status.installed")}` });
    onChanged?.();
  });

  const disconnect = () => run("ts-down", async () => {
    await vpnAction("tailscale-down");
    await reload(true);
    setMsg({ tone: "ok", text: t("vpn.status.stopped") });
    onChanged?.();
  });

  const askStopRule = (rule: TailscaleServeRule) => {
    setConfirm({
      title: t("vpn.rules.stopConfirmTitle"),
      body: t("vpn.rules.stopConfirmBody"),
      label: t("vpn.action.stop"),
      onConfirm: () => {
        setConfirm(null);
        void run(`rule-${rule.id}`, async () => {
          await vpnAction("tailscale-stop-rule", { httpsPort: rule.httpsPort, mode: rule.mode });
          await reload(true);
          setMsg({ tone: "ok", text: t("vpn.action.done") });
          onChanged?.();
        });
      },
    });
  };

  const askStopTunnel = (name: string) => {
    setConfirm({
      title: t("vpn.tunnels.stopConfirmTitle"),
      body: t("vpn.tunnels.stopConfirmBody", { name }),
      label: t("vpn.action.stop"),
      onConfirm: () => {
        setConfirm(null);
        void run(`tunnel-${name}`, async () => {
          await vpnAction("stop-tunnel", { name });
          await reload(true);
          setMsg({ tone: "ok", text: t("vpn.action.done") });
          onChanged?.();
        });
      },
    });
  };

  const quickExpose = () => {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setMsg({ tone: "danger", text: t("vpn.quick.needPort") });
      return;
    }
    void run("expose", async () => {
      const r = await fetch(apiUrl("/api/extensions/service-tunnels/status"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "expose",
          port: portNum,
          auth: true,
          provider: effectiveAuth,
          tunnel: "tailscale",
          mode: "tunnel",
          policy: "one_factor",
          tunnelParams: { access: accessMode, httpsPort },
        }),
      });
      const d = (await r.json().catch(() => ({}))) as { error?: string; url?: string };
      if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
      await reload(true);
      onChanged?.();
      setMsg({ tone: "ok", text: `${t("vpn.quick.done")}${d.url ? ` · ${d.url}` : ""}` });
    });
  };

  const subCard = {
    border: "1px solid var(--border)", borderRadius: 9,
    background: "var(--bg)", padding: "10px 12px", minWidth: 0,
  } as const;
  const label = { fontSize: 11, color: "var(--text-muted)", fontWeight: 500 } as const;
  const btn = (variant: "primary" | "secondary" | "ghost" | "danger" = "secondary") => btnStyle(variant, true);

  const providerIcon = (name: string, tone: "accent" | "ok") => (
    <span style={{
      width: 28, height: 28, borderRadius: 8, display: "inline-flex", alignItems: "center", justifyContent: "center",
      background: `color-mix(in srgb, ${toneColor(tone)} 13%, transparent)`, color: toneColor(tone), flexShrink: 0,
    }}>
      <Icon name={name} size={14} />
    </span>
  );

  return (
    <Card
      title={<><span style={{ display: "inline-flex", color: "var(--accent)" }}><Icon name="shield" size={14} /></span>{t("vpn.title")}</>}
      subtitle={t("vpn.subtitle")}
      right={(
        <button type="button" style={btn("ghost")} disabled={loading || busy !== null} onClick={() => reload(false)} title={t("vpn.refresh")}>
          <Icon name="refresh" size={12} /> {loading ? "…" : t("vpn.refresh")}
        </button>
      )}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {error && (
          <Alert tone="danger">
            {t("vpn.loadFailed")}: {error}
            <button type="button" style={{ ...btn("secondary"), marginLeft: 8 }} onClick={() => reload(false)}>{t("vpn.action.retry")}</button>
          </Alert>
        )}
        {msg && !(msg.tone === "warn" && ts?.authUrl) && (
          <Alert tone={msg.tone === "ok" ? "ok" : msg.tone === "warn" ? "warn" : msg.tone === "danger" ? "danger" : "neutral"}>
            {msg.text}
            {msg.link && (
              <a href={msg.link} target="_blank" rel="noreferrer" onClick={(e) => openExternalUrl(e, msg.link)} style={{ marginLeft: 8, color: "var(--accent)", textDecoration: "underline", wordBreak: "break-all" }}>
                {t("vpn.action.openLogin")}
              </a>
            )}
            {msgFixes.length > 0 && (
              <button type="button" style={{ ...btn("primary"), marginLeft: 8 }} disabled={busy !== null} onClick={() => void runFix(msgFixes)} title={pickFixCommand(msgFixes) || undefined}>
                {busy === "ts-fix" ? "…" : t("vpn.action.runFix")}
              </button>
            )}
          </Alert>
        )}

        {/* Tailscale */}
        <div style={subCard}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {providerIcon("shield", "accent")}
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <b style={{ fontSize: 12.5 }}>{t("vpn.tailscale")}</b>
                {ts?.version && <Badge mono>v{ts.version}</Badge>}
              </div>
              {ts?.path && <div title={ts.path} style={{ ...monoText, fontSize: 10, color: "var(--text-dim)", overflow: "hidden", textOverflow: "clip", whiteSpace: "nowrap", maxWidth: 240 }}>{ts.path}</div>}
            </div>
            <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: toneColor(tsMeta.tone), fontWeight: 500 }}>
              <StatusDot tone={tsMeta.tone} />
              {t(tsMeta.key)}
            </span>
            {ts?.installed && (ts.needsLogin || ts.stopped) && (
              <button type="button" style={btn("primary")} disabled={busy !== null} onClick={signIn}>
                {busy === "ts-login" ? t("vpn.action.signingIn") : t("vpn.action.signIn")}
              </button>
            )}
            {ts?.installed && ts.connected && (
              <button type="button" style={btn("secondary")} disabled={busy !== null} onClick={disconnect}>
                {busy === "ts-down" ? "…" : t("vpn.action.stop")}
              </button>
            )}
          </div>

          {!ts?.installed && (
            <Alert tone="neutral" style={{ marginTop: 8 }}>
              {t("vpn.tailscale.notInstalledHint")}{" "}
              <a href="https://tailscale.com/download" target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>tailscale.com/download</a>
            </Alert>
          )}

          {ts?.error && (
            <Alert tone="danger" style={{ marginTop: 8 }}>
              {ts.error}
              {tsErrorFixes.length > 0 && (
                <button type="button" style={{ ...btn("primary"), marginLeft: 8 }} disabled={busy !== null} onClick={() => void runFix(tsErrorFixes)} title={pickFixCommand(tsErrorFixes) || undefined}>
                  {busy === "ts-fix" ? "…" : t("vpn.action.runFix")}
                </button>
              )}
            </Alert>
          )}
          {ts?.authUrl && (
            <Alert tone="warn" style={{ marginTop: 8 }}>
              {t("vpn.tailscale.waitingLogin")}{" "}
              <a href={ts.authUrl} target="_blank" rel="noreferrer" onClick={(e) => openExternalUrl(e, ts.authUrl)} style={{ color: "var(--accent)", wordBreak: "break-all" }}>{t("vpn.action.openLogin")}</a>
            </Alert>
          )}
          {ts && ts.health.length > 0 && (
            <Alert tone="warn" style={{ marginTop: 8 }}>
              <b>{t("vpn.health.title")}:</b> {ts.health.join(" · ")}
            </Alert>
          )}

          {ts?.installed && (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "6px 12px", marginTop: 10 }}>
                <div><span style={label}>{t("vpn.node")}: </span><span style={monoText}>{ts.dnsName || "—"}</span></div>
                <div><span style={label}>{t("vpn.ips")}: </span><span style={monoText}>{ts.ips.length ? ts.ips.join(", ") : "—"}</span></div>
                {ts.magicDnsSuffix && <div><span style={label}>MagicDNS: </span><span style={monoText}>{ts.magicDnsSuffix}</span></div>}
              </div>

              <div style={{ marginTop: 12 }}>
                <SectionLabel right={<Badge>{ts.rules.length}</Badge>}>{t("vpn.rules.title")}</SectionLabel>
                {ts.rules.length === 0 ? (
                  <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("vpn.rules.none")}</div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                    {ts.rules.map((rule) => (
                      <div key={rule.id} style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", padding: "5px 8px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg-panel, var(--bg))" }}>
                        <Badge tone={rule.mode === "funnel" ? "warn" : "accent"}>{rule.mode === "funnel" ? "Funnel" : "Serve"}</Badge>
                        <a href={rule.url} target="_blank" rel="noreferrer" style={{ ...monoText, color: "var(--accent)", textDecoration: "none", minWidth: 0, flex: "1 1 180px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={rule.url}>{rule.url}</a>
                        {rule.proxy && <span style={{ ...monoText, color: "var(--text-dim)", fontSize: 10 }}>→ {rule.proxy}</span>}
                        {rule.managed ? (
                          <Badge tone="ok" title={t("vpn.rules.managed")}>{t("vpn.rules.managed")}{rule.tunnelName ? ` · ${rule.tunnelName}` : ""}</Badge>
                        ) : (
                          <Badge title={t("vpn.rules.external")}>{t("vpn.rules.external")}</Badge>
                        )}
                        <button type="button" style={btn("danger")} disabled={busy !== null} onClick={() => askStopRule(rule)}>
                          {busy === `rule-${rule.id}` ? "…" : t("vpn.rules.stop")}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px dashed var(--border)" }}>
                <SectionLabel>{t("vpn.quick.title")}</SectionLabel>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, width: 94 }}>
                    <span style={label}>{t("vpn.quick.port")}</span>
                    <input type="number" min={1} max={65535} value={port} placeholder={t("vpn.quick.portPlaceholder")} onChange={(e) => setPort((e.target as HTMLInputElement).value)} style={inputStyle} />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, width: 142 }}>
                    <span style={label}>{t("vpn.quick.mode")}</span>
                    <select value={accessMode} onChange={(e) => setAccessMode((e.target as HTMLSelectElement).value as "serve" | "funnel")} style={selectStyle}>
                      <option value="serve">{t("vpn.mode.serve")}</option>
                      <option value="funnel">{t("vpn.mode.funnel")}</option>
                    </select>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, width: 96 }}>
                    <span style={label}>{t("vpn.quick.httpsPort")}</span>
                    <select value={httpsPort} onChange={(e) => setHttpsPort((e.target as HTMLSelectElement).value)} style={selectStyle}>
                      <option value="443">443</option>
                      <option value="8443">8443</option>
                      <option value="10000">10000</option>
                    </select>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 3, width: 140 }}>
                    <span style={label}>{t("vpn.quick.auth")}</span>
                    <select value={effectiveAuth} onChange={(e) => setAuthProvider((e.target as HTMLSelectElement).value)} style={selectStyle}>
                      {authChoices.map((p) => <option key={p} value={p}>{providerDisplayLabel(p, t, authMetas)}</option>)}
                    </select>
                  </label>
                  <button type="button" style={{ ...btnStyle("primary", true), opacity: busy !== null || !tsConnected || !port.trim() ? 0.5 : 1, cursor: busy !== null || !tsConnected || !port.trim() ? "not-allowed" : "pointer" }} disabled={busy !== null || !tsConnected || !port.trim()} onClick={quickExpose} title={!tsConnected ? t("vpn.status.needsLogin") : t("vpn.quick.hint")}>
                    {busy === "expose" ? "…" : t("vpn.action.quickExpose")}
                  </button>
                </div>
                <div style={{ fontSize: 10.5, color: "var(--text-dim)", marginTop: 5 }}>{t("vpn.quick.hint")}</div>
              </div>
            </>
          )}
        </div>

        {/* EasyTier */}
        <div style={subCard}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {providerIcon("network", "ok")}
            <div style={{ minWidth: 0 }}>
              <b style={{ fontSize: 12.5 }}>{t("vpn.easytier")}</b>
              {et?.path && <div title={et.path} style={{ ...monoText, fontSize: 10, color: "var(--text-dim)", overflow: "hidden", textOverflow: "clip", whiteSpace: "nowrap", maxWidth: 240 }}>{et.path}</div>}
            </div>
            <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: toneColor(etMeta.tone), fontWeight: 500 }}>
              <StatusDot tone={etMeta.tone} />
              {t(etMeta.key)}
            </span>
            {!et?.installed && et?.canInstall && (
              <button type="button" style={btn("primary")} disabled={busy !== null} onClick={installEasyTier}>
                {busy === "et-install" ? t("vpn.action.installing") : t("vpn.action.installCore")}
              </button>
            )}
          </div>
          {!et?.installed && (
            <Alert tone={et?.canInstall ? "neutral" : "warn"} style={{ marginTop: 8 }}>
              {et?.canInstall ? t("vpn.easytier.notInstalledHint") : t("vpn.easytier.downloadDisabled")}
            </Alert>
          )}
          {et?.installed && (
            <div style={{ marginTop: 10 }}>
              <SectionLabel right={<Badge>{et.tunnels.filter((x) => x.running).length}</Badge>}>{t("vpn.tunnels.title")}</SectionLabel>
              {et.tunnels.length === 0 ? (
                <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("vpn.tunnels.empty")}</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                  {et.tunnels.map((tun) => (
                    <div key={tun.name} style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", padding: "5px 8px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg-panel, var(--bg))" }}>
                      <Badge tone={tun.running ? "ok" : "dim"}>{tun.running ? t("vpn.status.running") : t("vpn.status.stopped")}</Badge>
                      <b style={{ fontSize: 11.5 }}>{tun.name}</b>
                      {tun.phoneAccess && (
                        <>
                          <a href={tun.phoneAccess.setupUrl} target="_blank" rel="noreferrer" style={{ ...monoText, color: "var(--accent)", flex: "1 1 140px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={tun.phoneAccess.setupUrl}>{tun.phoneAccess.phoneUrl}</a>
                          <button type="button" style={btn("secondary")} onClick={() => window.open(tun.phoneAccess!.setupUrl, "_blank", "noopener")}>{t("vpn.tunnels.setup")}</button>
                        </>
                      )}
                      {!tun.phoneAccess && tun.url && <a href={tun.url} target="_blank" rel="noreferrer" style={{ ...monoText, color: "var(--accent)", flex: "1 1 140px" }}>{tun.url}</a>}
                      {tun.running && (
                        <button type="button" style={btn("danger")} disabled={busy !== null} onClick={() => askStopTunnel(tun.name)}>
                          {busy === `tunnel-${tun.name}` ? "…" : t("vpn.action.stop")}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          body={confirm.body}
          confirmLabel={confirm.label}
          cancelLabel={t("services.cancel")}
          onConfirm={confirm.onConfirm}
          onCancel={() => setConfirm(null)}
        />
      )}
    </Card>
  );
}
