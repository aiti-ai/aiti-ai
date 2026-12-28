/**
 * Compact VPN status strip for the Ports tab: Tailscale / EasyTier status and
 * quick actions (sign in, install core, refresh, jump to Service management).
 */
import { useEffect, useState } from "react";
import { Alert, Badge, btnStyle, Icon, StatusDot, toneColor } from "../ui-kit";
import { easytierStatusMeta, tailscaleStatusMeta, useVpnStatus, vpnAction, fixCommandsFromText, openCmdTerminal, openExternalUrl, pickFixCommand } from "../vpn-status";

export function VpnStatusBar({ t, onManage }: {
  t: (key: string, params?: Record<string, string>) => string;
  onManage?: () => void;
}) {
  const { status, loading, error, reload } = useVpnStatus();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: "ok" | "warn" | "danger"; text: string; link?: string } | null>(null);
  const ts = status?.tailscale;
  const et = status?.easytier;
  const tsMeta = tailscaleStatusMeta(ts);
  const etMeta = easytierStatusMeta(et);
  const etRunning = (et?.tunnels ?? []).filter((x) => x.running).length;
  const msgFixes = msg ? fixCommandsFromText(msg.text) : [];
  const tsErrorFixes = ts?.error ? fixCommandsFromText(ts.error) : [];

  useEffect(() => {
    if (ts?.connected) setMsg((m) => (m && m.tone === "warn" ? null : m));
  }, [ts?.connected]);

  const runFix = async (commands: string[]) => {
    const command = pickFixCommand(commands);
    if (!command) return;
    setBusy("ts-fix"); setMsg(null);
    try {
      const res = await vpnAction("tailscale-fix", { command });
      const sessionId = typeof res.sessionId === "string" ? res.sessionId : "";
      if (!sessionId) throw new Error("terminal session was not created");
      const opened = await openCmdTerminal(sessionId, t("vpn.fix.terminalTitle"));
      setMsg({ tone: "warn", text: opened ? t("vpn.fix.started") : `${t("vpn.fix.noTerminal")}: ${command}` });
    } catch (e) {
      setMsg({ tone: "danger", text: `${t("vpn.actionFailed")}: ${e instanceof Error ? e.message : String(e)}` });
    } finally { setBusy(null); }
  };

  const signIn = async () => {
    setBusy("ts-login"); setMsg(null);
    try {
      const res = await vpnAction("tailscale-up");
      await reload(true);
      const url = typeof res.authUrl === "string" ? res.authUrl : null;
      if (url) setMsg({ tone: "warn", text: t("vpn.tailscale.loginStarted"), link: url });
      else if (res.pending) setMsg({ tone: "warn", text: t("vpn.tailscale.waitingLogin") });
      else setMsg({ tone: "ok", text: t("vpn.status.connected") });
    } catch (e) {
      setMsg({ tone: "danger", text: `${t("vpn.actionFailed")}: ${e instanceof Error ? e.message : String(e)}` });
    } finally { setBusy(null); }
  };

  const installEasyTier = async () => {
    setBusy("et-install"); setMsg(null);
    try {
      await vpnAction("easytier-install");
      await reload(true);
      setMsg({ tone: "ok", text: `${t("vpn.easytier")} · ${t("vpn.status.installed")}` });
    } catch (e) {
      setMsg({ tone: "danger", text: `${t("vpn.actionFailed")}: ${e instanceof Error ? e.message : String(e)}` });
    } finally { setBusy(null); }
  };

  const disconnect = async () => {
    setBusy("ts-down"); setMsg(null);
    try {
      await vpnAction("tailscale-down");
      await reload(true);
      setMsg({ tone: "ok", text: t("vpn.status.stopped") });
    } catch (e) {
      setMsg({ tone: "danger", text: `${t("vpn.actionFailed")}: ${e instanceof Error ? e.message : String(e)}` });
    } finally { setBusy(null); }
  };

  const bar = {
    minWidth: 0, display: "flex", alignItems: "center", gap: 8,
    border: "1px solid var(--border)", borderRadius: 9, padding: "7px 9px",
    background: "var(--bg-panel, var(--bg))",
  } as const;
  const hintStyle = { fontSize: 10.5, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const;

  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>
          <Icon name="shield" size={12} /> {t("vpn.title")}
        </span>
        <span style={{ flex: 1, height: 1, background: "var(--border)", opacity: 0.8 }} />
        <button type="button" style={btnStyle("ghost", true)} disabled={loading || busy !== null} onClick={() => { setMsg(null); reload(false); }} title={t("vpn.refresh")} aria-label={t("vpn.refresh")}>
          <Icon name="refresh" size={12} />
        </button>
        {onManage && (
          <button type="button" style={btnStyle("secondary", true)} onClick={onManage}>
            {t("vpn.manage")} <Icon name="chevronRight" size={11} />
          </button>
        )}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 6 }}>
        <div style={bar}>
          <span style={{ width: 26, height: 26, borderRadius: 7, background: "color-mix(in srgb, var(--accent) 13%, transparent)", color: "var(--accent)", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <Icon name="shield" size={13} />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 600 }}>
              {t("vpn.tailscale")}
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, fontWeight: 500, color: toneColor(tsMeta.tone) }}>
                <StatusDot tone={tsMeta.tone} size={6} /> {t(tsMeta.key)}
              </span>
              {(ts?.rules.length ?? 0) > 0 && <Badge title={t("vpn.rules.title")} style={{ fontSize: 9, padding: "0 5px", lineHeight: "14px" }}>{ts!.rules.length}</Badge>}
            </div>
            <div title={ts?.dnsName || undefined} style={hintStyle}>{ts?.dnsName || (ts?.installed ? t("picker.tailscaleHint") : t("vpn.tailscale.notInstalledHint"))}</div>
          </div>
          {ts?.installed && (ts.needsLogin || ts.stopped) && (
            <button type="button" style={btnStyle("primary", true)} disabled={busy !== null} onClick={signIn}>
              {busy === "ts-login" ? "…" : t("vpn.action.signIn")}
            </button>
          )}
          {ts?.installed && ts.connected && (
            <button type="button" style={btnStyle("secondary", true)} disabled={busy !== null} onClick={disconnect}>
              {busy === "ts-down" ? "…" : t("vpn.action.stop")}
            </button>
          )}
        </div>

        <div style={bar}>
          <span style={{ width: 26, height: 26, borderRadius: 7, background: "color-mix(in srgb, var(--ok, #16a34a) 13%, transparent)", color: "var(--ok, #16a34a)", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <Icon name="network" size={13} />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 600 }}>
              {t("vpn.easytier")}
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, fontWeight: 500, color: toneColor(etMeta.tone) }}>
                <StatusDot tone={etMeta.tone} size={6} /> {t(etMeta.key)}
              </span>
              {etRunning > 0 && <Badge tone="ok" style={{ fontSize: 9, padding: "0 5px", lineHeight: "14px" }}>{etRunning}</Badge>}
            </div>
            <div title={et?.installed || et?.canInstall ? t("picker.easyTierHint") : t("vpn.easytier.downloadDisabled")} style={hintStyle}>
              {et?.installed || et?.canInstall ? t("picker.easyTierHint") : t("vpn.easytier.downloadDisabled")}
            </div>
          </div>
          {!et?.installed && et?.canInstall && (
            <button type="button" style={btnStyle("primary", true)} disabled={busy !== null} onClick={installEasyTier}>
              {busy === "et-install" ? "…" : t("vpn.action.installCore")}
            </button>
          )}
        </div>
      </div>
      {error && <Alert tone="danger" style={{ marginTop: 6 }}>{t("vpn.loadFailed")}: {error}</Alert>}
      {ts?.error && (
        <Alert tone="danger" style={{ marginTop: 6 }}>
          {ts.error}
          {tsErrorFixes.length > 0 && (
            <button type="button" style={{ ...btnStyle("primary", true), marginLeft: 8 }} disabled={busy !== null} onClick={() => void runFix(tsErrorFixes)} title={pickFixCommand(tsErrorFixes) || undefined}>
              {busy === "ts-fix" ? "…" : t("vpn.action.runFix")}
            </button>
          )}
        </Alert>
      )}
      {msg && (
        <Alert tone={msg.tone} style={{ marginTop: 6 }}>
          {msg.text}
          {msg.link && <a href={msg.link} target="_blank" rel="noreferrer" onClick={(e) => openExternalUrl(e, msg.link)} style={{ marginLeft: 6, color: "var(--accent)", textDecoration: "underline" }}>{t("vpn.action.openLogin")}</a>}
          {msgFixes.length > 0 && (
            <button type="button" style={{ ...btnStyle("primary", true), marginLeft: 8 }} disabled={busy !== null} onClick={() => void runFix(msgFixes)} title={pickFixCommand(msgFixes) || undefined}>
              {busy === "ts-fix" ? "…" : t("vpn.action.runFix")}
            </button>
          )}
        </Alert>
      )}
    </div>
  );
}
