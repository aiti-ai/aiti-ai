"use client";

/**
 * The "resume on startup" switches, shared by the session-info popover and
 * Settings › General. It reads and writes `/api/boot-resume` itself so AppShell
 * and SettingsPanel stay free of its state.
 *
 * The global switch is the master; a session's mark only takes effect while it
 * is on (the popover says so instead of hiding the per-session switch, so a
 * session can be marked ahead of time).
 */
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { apiUrl } from "@/lib/base-path";
import { ConfigSwitch } from "./SettingsUi.tsx";

interface Snapshot {
  globalEnabled: boolean;
  sessionEnabled?: boolean;
}

type Scope = "global" | "session";

export function BootResumeControls({ sessionId = null, mode = "popover" }: {
  sessionId?: string | null;
  /** "settings" renders only the global row (Settings › General). */
  mode?: "popover" | "settings";
}) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState<Scope | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
      const response = await fetch(apiUrl(`/api/boot-resume${query}`), { cache: "no-store" });
      const data = await response.json().catch(() => null) as (Snapshot & { error?: string }) | null;
      if (!response.ok || !data) throw new Error(data?.error || `HTTP ${response.status}`);
      setError(null);
      setSnapshot(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [sessionId]);

  useEffect(() => {
    setSnapshot(null);
    void load();
  }, [load]);

  const save = useCallback(async (scope: Scope, enabled: boolean) => {
    if (busy) return;
    setBusy(scope);
    setError(null);
    try {
      const response = await fetch(apiUrl("/api/boot-resume"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled,
          ...(scope === "session" && sessionId ? { sessionId } : {}),
        }),
      });
      const data = await response.json().catch(() => null) as (Snapshot & { error?: string }) | null;
      if (!response.ok || !data) throw new Error(data?.error || `HTTP ${response.status}`);
      // A global write answers with the global switch only: keep the session's
      // value from the previous snapshot instead of dropping it (which would
      // render the session switch as off).
      setSnapshot((prev) => ({
        globalEnabled: typeof data.globalEnabled === "boolean" ? data.globalEnabled : prev?.globalEnabled === true,
        ...(sessionId
          ? { sessionEnabled: typeof data.sessionEnabled === "boolean" ? data.sessionEnabled : prev?.sessionEnabled === true }
          : {}),
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }, [busy, sessionId]);

  const globalEnabled = snapshot?.globalEnabled === true;
  const sessionEnabled = snapshot?.sessionEnabled === true;
  const loading = snapshot === null;
  const row = (label: string, checked: boolean, scope: Scope, disabled = false) => (
    <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
      <span style={{ flex: 1, minWidth: 0, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{label}</span>
      <ConfigSwitch
        size={mode === "popover" ? "small" : "default"}
        checked={checked}
        disabled={disabled}
        loading={loading || busy === scope}
        label={label}
        onChange={(enabled) => void save(scope, enabled)}
      />
    </div>
  );

  if (mode === "settings") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {row(t("bootResume.global"), globalEnabled, "global")}
        {error && <p role="alert" className="settings-general-error">{t("bootResume.loadFailed", { message: error })}</p>}
      </div>
    );
  }

  return (
    <div style={{
      display: "flex",
      flexDirection: "column",
      gap: 8,
      padding: "10px 12px",
      border: "1px solid var(--border)",
      borderRadius: 8,
      fontSize: 12,
    }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)" }}>{t("bootResume.title")}</div>
      {row(t("bootResume.global"), globalEnabled, "global")}
      {sessionId && row(t("bootResume.session"), sessionEnabled, "session")}
      {!loading && !globalEnabled && (
        <div style={{ color: "var(--text-dim)", lineHeight: 1.5 }}>{t("bootResume.globalOffHint")}</div>
      )}
      {error && <div role="alert" style={{ color: "var(--danger)", overflowWrap: "anywhere" }}>{t("bootResume.loadFailed", { message: error })}</div>}
    </div>
  );
}
