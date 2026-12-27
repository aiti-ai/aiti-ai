/**
 * CliLogin — generic CLI sign-in panel for tunnel types that declare a login
 * spec (GET /status loginTargets). It mirrors the aiti-cmd flow: launch the
 * declared sign-in command, stream its live output, surface the device-code
 * prompt (open/copy link + code), let the user cancel, and reflect the
 * signed-in state for subsequent exposes. Live updates arrive over SSE
 * (GET login-events?target=…) — no polling. No provider-specific logic here:
 * the library's TUNNEL_LOGIN spec drives the command/status/logout.
 */
import { useEffect, useRef, useState } from "react";
import { apiUrl, copyText, useI18n } from "./host-shim";

interface CliLoginState {
  status: "idle" | "preparing" | "waiting" | "success" | "error" | "cancelled";
  running: boolean;
  target?: string;
  variant?: string;
  command?: string;
  output: string;
  verificationUrl?: string;
  deviceCode?: string;
  user?: string;
  detail?: string;
  error?: string;
  exitCode?: number | null;
}

interface CliLoginStatus {
  installed: boolean;
  loggedIn: boolean;
  user?: string;
  detail?: string;
  error?: string;
  allowDownload?: boolean;
  login?: CliLoginState;
  target?: string;
}

const btn = {
  padding: "3px 9px",
  borderRadius: 5,
  border: "1px solid var(--border)",
  background: "var(--bg-hover)",
  color: "var(--text)",
  cursor: "pointer",
  fontSize: 11,
  flexShrink: 0,
} as const;

const mono = { fontFamily: "var(--font-mono)" } as const;

export function CliLogin({ target }: { target: string }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<CliLoginStatus | null>(null);
  const [login, setLogin] = useState<CliLoginState | null>(null);
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const outRef = useRef<HTMLPreElement | null>(null);
  const q = `target=${encodeURIComponent(target)}`;

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setUnsupported(false);
    setActionError(null);
    fetch(apiUrl(`/api/extensions/service-tunnels/login-status?${q}`))
      .then(async (r) => {
        const d = (await r.json().catch(() => ({}))) as CliLoginStatus & { error?: string };
        if (!alive) return;
        if (r.status === 501) { setUnsupported(true); return; }
        if (!r.ok) { setActionError(d?.error ?? `HTTP ${r.status}`); return; }
        setStatus(d);
        if (d.login) setLogin(d.login);
      })
      .catch((e) => { if (alive) setActionError(String(e)); })
      .finally(() => { if (alive) setLoading(false); });

    const es = new EventSource(apiUrl(`/api/extensions/service-tunnels/login-events?${q}`));
    es.onmessage = (m) => {
      try {
        const ev = JSON.parse(m.data) as { type?: string; state?: CliLoginState };
        if (!alive || !ev?.state) return;
        setLogin(ev.state);
        if (ev.type === "done" || ev.state.status === "success") {
          setStatus((prev) => ({
            ...(prev ?? { installed: true, loggedIn: false }),
            installed: true,
            loggedIn: ev.state?.status === "success",
            ...(ev.state?.user ? { user: ev.state.user } : {}),
            ...(ev.state?.detail ? { detail: ev.state.detail } : {}),
            ...(ev.state?.status === "success" ? { error: undefined } : {}),
          }));
        }
      } catch {
        /* ignore malformed frames */
      }
    };
    es.onerror = () => { /* EventSource reconnects automatically */ };
    return () => { alive = false; es.close(); };
  }, [target, q]);

  useEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [login?.output]);

  const doCopy = (key: string, text: string) => {
    copyText(text).then(() => {
      setCopied(key);
      setTimeout(() => setCopied((k) => (k === key ? null : k)), 1500);
    }).catch(() => {});
  };

  const post = async (path: string, body: Record<string, unknown>) => {
    const r = await fetch(apiUrl(`/api/extensions/service-tunnels/${path}`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(typeof d.error === "string" ? d.error : `HTTP ${r.status}`);
    return d;
  };

  const startLogin = async () => {
    setActionError(null);
    setCopied(null);
    try {
      const d = await post("login-start", { target }) as unknown as CliLoginState;
      if (d && typeof d.status === "string") setLogin(d);
    } catch (e) {
      setActionError(String(e));
    }
  };

  const cancelLogin = async () => {
    try {
      const d = await post("login-cancel", { target }) as unknown as CliLoginState;
      if (d && typeof d.status === "string") setLogin(d);
    } catch (e) {
      setActionError(String(e));
    }
  };

  const logout = async () => {
    setActionError(null);
    try {
      const d = await post("login-logout", { target });
      if (d.ok === false) { setActionError(typeof d.error === "string" ? d.error : t("services.login.failed")); return; }
      setLogin({ status: "idle", running: false, output: "", target });
      setStatus((prev) => ({ ...(prev ?? { installed: true, loggedIn: false }), ...((d.status as CliLoginStatus | undefined) ?? {}), loggedIn: false }));
    } catch (e) {
      setActionError(String(e));
    }
  };

  const wrapStyle = {
    marginTop: 6,
    padding: "6px 8px",
    borderRadius: 6,
    background: "var(--bg)",
    border: "1px solid var(--border)",
  } as const;

  if (unsupported) {
    return (
      <div style={wrapStyle}>
        <div style={{ fontSize: 10, color: "var(--text-dim)", fontWeight: 600 }}>{t("services.login.title", { target })}</div>
        <div style={{ marginTop: 4, fontSize: 11, color: "var(--danger, #f87171)" }}>{t("services.login.libraryMissing")}</div>
      </div>
    );
  }

  const busy = Boolean(login?.running);
  const terminalError = login?.status === "error" ? (login.error || "unknown error") : null;
  const showPrompt = busy && Boolean(login?.verificationUrl || login?.deviceCode);
  const isLoggedIn = Boolean(status?.loggedIn);

  return (
    <div style={wrapStyle}>
      <div style={{ fontSize: 10, color: "var(--text-dim)", fontWeight: 600 }}>
        {t("services.login.title", { target })}
      </div>

      {loading && !status ? (
        <div style={{ marginTop: 4, fontSize: 11, color: "var(--text-dim)" }}>{t("services.login.checking")}</div>
      ) : isLoggedIn && !busy ? (
        <>
          <div style={{ marginTop: 5, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ color: "#16a34a", fontSize: 11, fontWeight: 600 }}>● {t("services.login.signedIn")}</span>
            {(status?.user || status?.detail) && (
              <span style={{ fontSize: 10, color: "var(--text-muted)", wordBreak: "break-all" }}>{status.user ?? status.detail}</span>
            )}
            <button onClick={logout} style={{ ...btn, padding: "2px 8px", fontSize: 10 }}>{t("services.login.logout")}</button>
          </div>
          <div style={{ marginTop: 3, fontSize: 10, color: "var(--text-dim)" }}>{t("services.login.publicNote")}</div>
        </>
      ) : busy ? (
        <>
          <div style={{ marginTop: 5, fontSize: 11, color: "var(--text)" }}>
            {login?.status === "preparing" ? t("services.login.preparing") : t("services.login.waiting")}
          </div>
          <div style={{ marginTop: 3, fontSize: 9, color: "var(--text-dim)" }}>
            {t("services.login.command")}: <code style={mono}>{login?.command ?? target}</code>
          </div>
          {showPrompt && (
            <div style={{ marginTop: 6, border: "1px solid color-mix(in srgb, var(--accent) 45%, var(--border))", borderRadius: 6, padding: "6px 8px", background: "var(--bg-panel)" }}>
              <div style={{ fontSize: 11, color: "var(--text)" }}>{t("services.login.devicePrompt")}</div>
              {login?.verificationUrl && (
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginTop: 4 }}>
                  <a href={login.verificationUrl} target="_blank" rel="noreferrer" style={{ ...mono, fontSize: 11, color: "var(--accent)", wordBreak: "break-all" }}>
                    {login.verificationUrl}
                  </a>
                  <button onClick={() => { if (login.verificationUrl) window.open(login.verificationUrl, "_blank", "noopener,noreferrer"); }} style={btn}>
                    {t("services.login.openLink")}
                  </button>
                  <button onClick={() => login?.verificationUrl && doCopy("link", login.verificationUrl)} style={btn}>
                    {copied === "link" ? t("services.login.copied") : t("services.login.copyLink")}
                  </button>
                </div>
              )}
              {login?.deviceCode && (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 6 }}>
                  <strong style={{ ...mono, fontSize: 18, letterSpacing: 2, color: "var(--text)" }}>{login.deviceCode}</strong>
                  <button onClick={() => login?.deviceCode && doCopy("code", login.deviceCode)} style={{ ...btn, borderColor: "var(--accent)", color: "var(--accent)" }}>
                    {copied === "code" ? t("services.login.copied") : t("services.login.copyCode")}
                  </button>
                </div>
              )}
            </div>
          )}
          {login?.output ? (
            <div style={{ marginTop: 5 }}>
              <div style={{ fontSize: 9, color: "var(--text-dim)", marginBottom: 2 }}>{t("services.login.output")}</div>
              <pre ref={outRef} style={{ maxHeight: 110, overflow: "auto", margin: 0, padding: "4px 6px", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 5, fontSize: 9, lineHeight: 1.5, fontFamily: "var(--font-mono)", whiteSpace: "pre-wrap", wordBreak: "break-all", color: "var(--text-muted)" }}>
                {login.output}
              </pre>
            </div>
          ) : null}
          {login?.error && <div style={{ marginTop: 5, fontSize: 10, color: "var(--danger, #f87171)" }}>{login.error}</div>}
          <div style={{ marginTop: 6, display: "flex", gap: 6, alignItems: "center" }}>
            <button onClick={cancelLogin} style={{ ...btn, color: "var(--danger, #f87171)" }}>{t("services.login.cancel")}</button>
          </div>
        </>
      ) : (
        <>
          <div style={{ marginTop: 5, fontSize: 11, color: "var(--text)" }}>{t("services.login.notSignedIn")}</div>
          <div style={{ marginTop: 3, fontSize: 10, color: "var(--text-dim)" }}>{t("services.login.signInHint")}</div>
          {status && !status.installed && (
            <div style={{ marginTop: 3, fontSize: 10, color: status.allowDownload === false ? "var(--danger, #f87171)" : "var(--text-dim)" }}>
              {status.allowDownload === false ? t("services.login.downloadDisabled") : t("services.login.downloadHint")}
            </div>
          )}
          {(actionError || terminalError || status?.error) && (
            <div style={{ marginTop: 4, fontSize: 10, color: "var(--danger, #f87171)" }}>
              {t("services.login.failed")}: {terminalError || actionError || status?.error || ""}
            </div>
          )}
          {login?.status === "cancelled" && (
            <div style={{ marginTop: 4, fontSize: 10, color: "var(--text-dim)" }}>{t("services.login.cancelled")}</div>
          )}
          <div style={{ marginTop: 6, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <button
              onClick={startLogin}
              disabled={Boolean(status && !status.installed && status.allowDownload === false)}
              style={{ ...btn, background: "var(--accent)", border: "none", color: "#fff", fontWeight: 600, opacity: status && !status.installed && status.allowDownload === false ? 0.5 : 1 }}
            >
              {login?.status === "error" || login?.status === "cancelled" ? t("services.login.retry") : t("services.login.signIn")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
