/**
 * extra-slots —— this round's additional non-takeover slot samples.
 *
 * Five slots the demo did not cover before:
 *   - commands                catalog entry (app center action card + command hints)
 *   - sessionRowMeta          small chip at the end of a session row's second line
 *   - sessionStatsInline      inline indicator inside the session stats button
 *   - workspacePickerActions  action row at the bottom of the workspace picker
 *   - sessionInfoPanel        section inside the session-info popover
 *
 * All five are additive: none replaces host UI (takeover slots such as
 * modelSelector / pathPicker / fileViewer stay undemoed on purpose).
 * Two of them are gated by feature flags (sessionRowMark / statsChip) so the
 * feature API is demonstrated end to end.
 */
import { useEffect, useState } from "react";
import { t, getFeatures, onFeatureChange } from "./host-shim";
import { setPanelOpen } from "./jsx-example";

const CHIP: Record<string, unknown> = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  padding: "0 5px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--bg-hover)",
  color: "var(--text-muted)",
  fontSize: 9.5,
  lineHeight: "15px",
  whiteSpace: "nowrap",
  userSelect: "none",
};

/** Feature value with live updates (host pushes changes, zero polling). */
export function useFeature(id: string, fallback: boolean | string): boolean | string {
  const read = () => {
    const v = getFeatures()[id];
    return v === undefined ? fallback : v;
  };
  const [value, setValue] = useState<boolean | string>(read);
  useEffect(() => onFeatureChange(() => setValue(read())), []);
  return value;
}

export function SessionRowMark() {
  const enabled = useFeature("sessionRowMark", true);
  if (!enabled) return null;
  return <span style={CHIP} title={t("it.rowmark.title")}>◆ demo</span>;
}

export function StatsChip(props: { isMobile?: boolean; isCompact?: boolean }) {
  const enabled = useFeature("statsChip", false);
  if (!enabled || props.isMobile || props.isCompact) return null;
  return <span style={{ ...CHIP, border: "none", background: "none" }} title={t("it.stats.title")}>◆ demo</span>;
}

export function WorkspaceDemoAction() {
  return (
    <button
      type="button"
      title={t("it.ws.title")}
      onClick={() => setPanelOpen(true)}
      style={{
        display: "flex", alignItems: "center", gap: 8, width: "100%",
        padding: "6px 10px", border: "none", borderRadius: 6, background: "none",
        color: "var(--text-muted)", fontSize: 12, textAlign: "left", cursor: "pointer",
        fontFamily: "inherit",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; }}
    >
      <span style={{ flexShrink: 0 }}>🧪</span>
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t("it.ws.label")}</span>
    </button>
  );
}

export function SessionInfoDemo() {
  const greeting = String(useFeature("greeting", "hello from the demo extension"));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "var(--text-muted)" }}>
      <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{t("it.info.label")}</span>
      <span style={{ fontFamily: "var(--font-mono)", wordBreak: "break-word" }}>{t("it.info.greeting", { value: greeting })}</span>
      <button
        type="button"
        onClick={() => setPanelOpen(true)}
        style={{
          alignSelf: "flex-start", padding: "2px 8px", borderRadius: 6,
          border: "1px solid var(--border)", background: "none", color: "var(--text-muted)",
          fontSize: 10.5, cursor: "pointer", fontFamily: "inherit",
        }}
      >{t("it.info.open")}</button>
    </div>
  );
}
