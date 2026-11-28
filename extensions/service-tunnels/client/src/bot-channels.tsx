/**
 * BotChannelsColumn —— the "Open on phone" card's right column: bot channels
 * (zcode-style QR-scan card design).
 *
 * Data source = aiti-channels bots aggregate API (fetch /api/extensions/aiti-channels/bots).
 * aiti-channels absent (404/network error) → the whole column hides (progressive
 * enhancement, never a placeholder).
 * The "configure" button opens its panel via the client service aiti-channels.ui
 * with the wizard platform preselected; when the service is missing it degrades
 * to the present command to open the panel (tab not controllable) + a hint.
 *
 * No state cache of its own: one fetch per card mount (event-driven, no polling).
 */
import { useState, useEffect } from "react";
import { useI18n, apiUrl, extSvc } from "./host-shim";

type BotRow = { name: string; platforms: string[]; bound: boolean; work_dir?: string | null };

const PLATFORM_GLYPH: Record<string, string> = {
  weixin: "微信", wechat: "微信", feishu: "飞书", lark: "Lark", telegram: "Telegram",
  dingtalk: "钉钉", slack: "Slack", discord: "Discord",
};
const SCAN_PLATFORMS = ["weixin", "feishu", "lark"];

function pfName(type: string): string {
  return PLATFORM_GLYPH[type] || type;
}

export function BotChannelsColumn() {
  const { t } = useI18n();
  const [state, setState] = useState<{ phase: "loading" | "absent" | "ready"; bots: BotRow[] }>({ phase: "loading", bots: [] });

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch(apiUrl("/api/extensions/aiti-channels/bots"), { cache: "no-store", signal: AbortSignal.timeout(6000) });
        if (!alive) return;
        if (!r.ok) { setState({ phase: "absent", bots: [] }); return; }
        const d = await r.json();
        if (!alive) return;
        if (!d.ok) { setState({ phase: "absent", bots: [] }); return; }
        const bots: BotRow[] = [...(d.bots || []), ...(d.configOnly || [])].map((b: any) => ({
          name: b.name, platforms: b.platforms || [], bound: !!b.bound, work_dir: b.work_dir || null,
        }));
        setState({ phase: "ready", bots });
      } catch {
        if (alive) setState({ phase: "absent", bots: [] });
      }
    })();
    return () => { alive = false; };
  }, []);

  const openBots = (platform?: string) => {
    const svc = extSvc<{ openBots?: (platform?: string) => void }>("aiti-channels.ui");
    if (svc && typeof svc.openBots === "function") { svc.openBots(platform); return; }
    // degraded: open the panel without tab control (service absent)
    try { window.dispatchEvent(new CustomEvent("piwe-float-present-command", { detail: { key: "aiti-channels:panel", mode: "float" } })); } catch { /* ignore */ }
  };

  if (state.phase === "loading") {
    return <div style={{ fontSize: 11, color: "var(--text-muted)", padding: "10px 0" }}>{t("mobile.botsLoading")}</div>;
  }
  if (state.phase === "absent") return null; // aiti-channels absent → the whole column hides

  const bound = state.bots.filter((b) => b.bound);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%" }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>{t("mobile.botChannels")}</div>
      <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.6 }}>{t("mobile.botChannelsHint")}</div>

      {/* bound bots */}
      {bound.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          {bound.map((b) => (
            <button key={b.name} type="button" title={b.name}
              onClick={() => openBots(b.platforms[0])}
              style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 9px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", fontSize: 12, cursor: "pointer", textAlign: "left" }}>
              <span style={{ fontSize: 13 }}>{b.platforms.map((p) => pfName(p)).join("/")}</span>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{b.name}</span>
              <span style={{ fontSize: 10, color: "#16a34a" }}>{t("mobile.botsBound")}</span>
            </button>
          ))}
        </div>
      )}

      {/* quick create (scan platforms first — the zcode-style convenience) */}
      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("mobile.botCreateHint")}</div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {SCAN_PLATFORMS.map((p) => (
          <button key={p} type="button" onClick={() => openBots(p)}
            style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)", color: "#4f46e5", fontSize: 11.5, cursor: "pointer" }}>
            {pfName(p)}
          </button>
        ))}
      </div>

      <button type="button" onClick={() => openBots()}
        style={{ marginTop: "auto", padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", fontSize: 12, cursor: "pointer", textAlign: "center" }}>
        {t("mobile.botManage")}
      </button>
    </div>
  );
}
