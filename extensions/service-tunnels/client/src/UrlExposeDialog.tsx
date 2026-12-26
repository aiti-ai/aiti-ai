/**
 * URL expose dialog — service-tunnels owns the whole flow after a local link is clicked
 * in aiti-msg-smart (the `msg-url-action` topic provider delegates here).
 *
 * Registers through the host `dialogs` slot (module-level store + subscription, same
 * pattern as aiti-msg-share / aiti-feedback). The form itself is the shared
 * AuthExposeSection (identical to the Ports tab expansion): modes, protocol, tunnel,
 * auth, preset dropdown / last-used / save-as / delete, inject, upstream, results.
 */
import { useEffect, useState } from "react";
import { apiUrl, useI18n } from "./host-shim";
import { AuthExposeSection } from "./tabs/PortsTab";
import type { ExposeInfo } from "./dialog/types";
import { composeExposedUrl, maskTargetUrl, parseTargetUrl, suggestBasePath } from "./url-target";

interface UrlExposeState {
  open: boolean;
  url: string | null;
  seq: number;
}

let state: UrlExposeState = { open: false, url: null, seq: 0 };
const listeners = new Set<() => void>();

function publish(patch: Partial<UrlExposeState>): void {
  state = { ...state, ...patch };
  for (const fn of listeners) {
    try { fn(); } catch { /* listener errors never break the store */ }
  }
}

/** Open the URL expose dialog for a clicked http(s) link (called by the topic provider). */
export function openUrlExpose(url: string): boolean {
  const target = parseTargetUrl(url);
  if (!target) return false;
  publish({ open: true, url: String(url), seq: state.seq + 1 });
  return true;
}

export function closeUrlExpose(): void {
  publish({ open: false, url: null });
}

interface UrlStatus {
  exposes?: ExposeInfo[];
  injectSources?: Array<{ id: string; label: string; description?: string }>;
  capabilities?: { exposeModes?: string[] };
  self?: { port?: number; basePath?: string };
}

export interface UrlExposeDialogHostProps {
  /** Close this dialog and open the service-tunnels Self tab (pi-web's own port guard). */
  onOpenSelf?: () => void;
  /** Close this dialog and open the service-tunnels Users tab (no-users confirm flow). */
  onOpenUsers?: () => void;
}

export function UrlExposeDialogHost({ onOpenSelf, onOpenUsers }: UrlExposeDialogHostProps) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((n) => n + 1);
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }, []);
  if (!state.open || !state.url) return null;
  return <UrlExposeDialog key={state.seq} url={state.url} onClose={closeUrlExpose} onOpenSelf={onOpenSelf} onOpenUsers={onOpenUsers} />;
}

function UrlExposeDialog({ url, onClose, onOpenSelf, onOpenUsers }: {
  url: string;
  onClose: () => void;
  onOpenSelf?: () => void;
  onOpenUsers?: () => void;
}) {
  const { t, locale } = useI18n();
  const target = parseTargetUrl(url);
  const [port, setPort] = useState(target ? target.port : 0);
  const [portDraft, setPortDraft] = useState(target ? String(target.port) : "");
  const [data, setData] = useState<UrlStatus | null>(null);
  const [basePath, setBasePath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [allowToolDownload, setAllowToolDownload] = useState(false);

  // Initial load / port change: fetch status, seed the Base Path suggestion once, then mount
  // AuthExposeSection (which fetches schemas + the last-used preset itself).
  useEffect(() => {
    if (!target) { setLoading(false); return; }
    let alive = true;
    setLoading(true);
    setError(null);
    setData(null);
    setBasePath(null);
    fetch(apiUrl(`/api/extensions/service-tunnels/status?lang=${encodeURIComponent(locale)}`), { cache: "no-store" })
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then((d: UrlStatus) => {
        if (!alive) return;
        setData(d);
        setBasePath(suggestBasePath(
          { port, url: target.url },
          d.self?.port,
          d.self?.basePath,
          typeof window !== "undefined" ? window.location.pathname : "",
        ));
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setError(String(e));
        setLoading(false);
      });
    return () => { alive = false; };
  }, [port]);

  /** Re-fetch exposes after an expose/stop without touching the user's Base Path choice. */
  const refresh = () => {
    fetch(apiUrl(`/api/extensions/service-tunnels/status?lang=${encodeURIComponent(locale)}`), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: UrlStatus | null) => { if (d) setData((prev) => ({ ...(prev ?? {}), ...d })); })
      .catch(() => {});
  };

  const stopExpose = (name: string) => {
    fetch(apiUrl("/api/extensions/service-tunnels/status"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "tunnel-stop", name }),
    })
      .then(() => refresh())
      .catch(() => refresh());
  };

  const openInNewTab = (u: string) => {
    try { window.open(u, "_blank", "noopener,noreferrer"); } catch { /* blocked */ }
  };

  const commitPort = () => {
    const n = Number(portDraft);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      if (n !== port) setPort(n);
    } else {
      setPortDraft(String(port));
    }
  };

  const selfPort = data?.self?.port;
  const isSelfPort = selfPort !== undefined && selfPort !== null && Number(selfPort) === Number(port);

  const headStyle = {
    display: "flex", alignItems: "center", gap: 8, padding: "10px 14px",
    borderBottom: "1px solid var(--border, #34363c)", flexShrink: 0,
  } as const;
  const inputStyle = {
    padding: "5px 8px", border: "1px solid var(--border)", borderRadius: 6,
    background: "var(--bg)", color: "var(--text)", fontSize: 11.5,
    fontFamily: "var(--font-mono)", boxSizing: "border-box",
  } as const;

  return (
    <div
      data-ext-float="1"
      data-ext-float-w="520"
      data-ext-float-h="560"
      data-ext-float-autoh="1"
      style={{
        display: "flex", flexDirection: "column", maxHeight: "88vh", width: "min(520px, calc(100vw - 16px))",
        background: "var(--bg-panel, #1e2021)", border: "1px solid var(--border, #34363c)",
        borderRadius: 12, boxShadow: "0 14px 44px #000a", overflow: "hidden",
        color: "var(--text, #d8dade)", font: "13px/1.45 system-ui, sans-serif", boxSizing: "border-box",
      }}
    >
      <div style={headStyle}>
        <span style={{ fontWeight: 600, fontSize: 12.5, flexShrink: 0 }}>{t("st.urlExpose.action")}</span>
        <span style={{ flex: 1, minWidth: 0, fontSize: 11, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono)" }}
          title={maskTargetUrl(url)}>
          {maskTargetUrl(url)}
        </span>
        <button type="button" onClick={onClose} aria-label={t("services.exposeAbort")} title={t("services.exposeAbort")}
          style={{ width: 24, height: 24, display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 0, background: "none", border: "none", borderRadius: 6, color: "var(--text-muted)", cursor: "pointer", fontSize: 14, flexShrink: 0 }}>✕</button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "76px minmax(0, 1fr)", columnGap: 8, alignItems: "start", padding: "10px 14px 0", flexShrink: 0 }}>
        <span style={{ fontSize: 11.5, color: "var(--text-dim)", paddingTop: 10 }}>{t("st.urlExpose.port")}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
          <input
            type="number" min={1} max={65535} value={portDraft} autoComplete="off"
            onChange={(e) => setPortDraft(e.target.value)}
            onBlur={commitPort}
            onKeyDown={(e) => { if (e.key === "Enter") { commitPort(); (e.target as HTMLInputElement).blur(); } if (e.key === "Escape") setPortDraft(String(port)); }}
            style={{ ...inputStyle, width: 76 }}
          />
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--text-muted)", cursor: "pointer", minWidth: 0 }}
            title={t("services.allowToolDownloadHint")}>
            <input type="checkbox" checked={allowToolDownload} onChange={(e) => setAllowToolDownload(e.target.checked)}
              style={{ accentColor: "var(--accent)", margin: 0 }} />
            {t("services.allowToolDownload")}
          </label>
        </div>
      </div>
      <div style={{ padding: "2px 14px 14px", overflowY: "auto", flex: 1, minHeight: 0 }}>
        {!target ? (
          <div style={{ marginTop: 10, padding: "8px 10px", borderRadius: 8, background: "color-mix(in srgb, var(--danger, #f87171) 12%, transparent)", border: "1px solid color-mix(in srgb, var(--danger, #f87171) 35%, transparent)", fontSize: 11.5, color: "var(--danger, #f87171)" }}>{t("st.urlExpose.badUrl")}</div>
        ) : loading || (data && basePath === null) ? (
          <div style={{ padding: "16px 0", fontSize: 11.5, color: "var(--text-dim)" }}>{t("services.exposeLoading")}</div>
        ) : error ? (
          <div style={{ marginTop: 10, padding: "8px 10px", borderRadius: 8, background: "color-mix(in srgb, var(--danger, #f87171) 12%, transparent)", border: "1px solid color-mix(in srgb, var(--danger, #f87171) 35%, transparent)", fontSize: 11.5, color: "var(--danger, #f87171)", wordBreak: "break-word" }}>{t("services.exposeFailed")}: {error}</div>
        ) : isSelfPort ? (
          <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 8, border: "1px solid color-mix(in srgb, var(--warn, #d97706) 35%, transparent)", background: "color-mix(in srgb, var(--warn, #d97706) 10%, transparent)", display: "flex", flexDirection: "column", gap: 10, fontSize: 11.5, color: "var(--warn, #b45309)" }}>
            <div>{t("st.urlExpose.selfPort")}</div>
            <button type="button" onClick={() => { onClose(); onOpenSelf?.(); }}
              style={{ alignSelf: "flex-start", padding: "6px 12px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text)", cursor: "pointer", fontSize: 11.5 }}>
              {t("st.urlExpose.openSelf")}
            </button>
          </div>
        ) : data && basePath !== null ? (
          <AuthExposeSection
            key={port}
            port={port}
            t={t}
            openInNewTab={openInNewTab}
            exposes={(data.exposes ?? []).filter((e) => Number(e.port) === port)}
            serviceBasePath={basePath ?? ""}
            onSetBasePath={(_port, bp) => setBasePath(bp)}
            injectSources={Array.isArray(data.injectSources) ? data.injectSources : []}
            caps={data.capabilities && Array.isArray(data.capabilities.exposeModes) ? { exposeModes: data.capabilities.exposeModes } : null}
            onStopExpose={stopExpose}
            onChanged={refresh}
            onGoManageUsers={() => { onClose(); onOpenUsers?.(); }}
            allowToolDownload={allowToolDownload}
            mapResultUrl={(u) => composeExposedUrl(u, url, basePath ?? "")}
            preferProtocol={target.protocol}
            initialStatus={data}
          />
        ) : null}
      </div>
    </div>
  );
}
