"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { NetworkProbeSettingsResponse } from "@/lib/api-types";
import { apiUrl } from "@/lib/base-path";
import { readJsonOrThrow } from "@/lib/fetch-json";
import { ConfigButton, ConfigDetailActions } from "./SettingsUi.tsx";

/**
 * Settings › General's override for the server-internet probe
 * (lib/server-internet.ts). Empty field = the built-in 204 endpoints; saving a
 * URL re-runs detection server-side right away.
 */
export function NetworkProbeForm() {
  const { t } = useI18n();
  const [settings, setSettings] = useState<NetworkProbeSettingsResponse | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"load" | "save" | "invalid" | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const saved = settings?.url ?? "";
  const value = draft ?? saved;
  const changed = value.trim() !== saved;

  useEffect(() => {
    let cancelled = false;
    void fetch(apiUrl("/api/network-probe"))
      .then(async (response) => {
        const data = await readJsonOrThrow<NetworkProbeSettingsResponse>(response);
        if (!cancelled) setSettings(data);
      })
      .catch(() => {
        if (!cancelled) setError("load");
      });
    return () => { cancelled = true; };
  }, []);

  async function save() {
    if (!settings || saving) return;
    setError(null);
    setSaving(true);
    try {
      const trimmed = value.trim();
      const response = await fetch(apiUrl("/api/network-probe"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: trimmed || null }),
      });
      if (!response.ok) {
        const { reason } = await response.json().catch(() => ({}));
        if (reason === "invalid-url") {
          setError("invalid");
          inputRef.current?.focus();
        } else {
          setError("save");
        }
        return;
      }
      setSettings(await readJsonOrThrow<NetworkProbeSettingsResponse>(response));
      setDraft(null);
    } catch {
      setError("save");
    } finally {
      setSaving(false);
    }
  }

  const errorKey = error === "load"
    ? "settings.networkProbeLoadFailed"
    : error === "invalid"
      ? "settings.networkProbeInvalid"
      : "settings.networkProbeSaveFailed";
  const invalid = error === "invalid";

  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (changed) void save();
    }}>
      <div className="settings-chat-options">
        <div className="settings-chat-option settings-chat-switch-option">
          <h3 className="settings-general-heading">{t("settings.networkProbe")}</h3>
          <ConfigDetailActions>
            {changed && (
              <ConfigButton type="submit" size="small" disabled={saving}>
                {t("i18n.save")}
              </ConfigButton>
            )}
          </ConfigDetailActions>
        </div>
        <input
          ref={inputRef}
          className="config-add-source-input"
          type="text"
          inputMode="url"
          placeholder={t("settings.networkProbePlaceholder")}
          aria-label={t("settings.networkProbe")}
          aria-invalid={invalid || undefined}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          readOnly={saving || !settings}
          value={value}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
        />
      </div>
      <p className="settings-general-description">{t("settings.networkProbeDescription")}</p>
      {error && <p role="alert" className="settings-general-error">{t(errorKey)}</p>}
    </form>
  );
}
