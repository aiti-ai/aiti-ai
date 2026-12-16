"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  clampCountdownPart,
  countdownToMs,
  formatCompactTarget,
  formatLocalDateTime,
  formatLocalInput,
  parseLocalInput,
} from "@/lib/delayed-send";

interface Props {
  /** Selected send time (epoch ms), or null for normal immediate sending. */
  at: number | null;
  onChange: (at: number | null) => void;
}

const ICON_ALARM: string[] = [
  "M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16z",
  "M12 9v4l2 2",
  "M5 3 2 6",
  "m22 6-3-3",
  "M6.38 18.7 4 21",
  "M17.64 18.67 20 21",
];

const FIELD_STYLE: React.CSSProperties = {
  width: 52,
  padding: "3px 5px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text)",
  fontSize: 12.5,
  textAlign: "center",
  fontVariantNumeric: "tabular-nums",
};

const MODE_BTN = (active: boolean): React.CSSProperties => ({
  flex: 1,
  padding: "4px 8px",
  borderRadius: 6,
  fontSize: 12,
  cursor: "pointer",
  border: "1px solid " + (active ? "var(--accent)" : "var(--border)"),
  background: active ? "var(--accent-soft, rgba(99,102,241,0.14))" : "transparent",
  color: active ? "var(--accent)" : "var(--text-muted)",
});

const FOOT_BTN = (primary = false): React.CSSProperties => ({
  padding: "4px 10px",
  borderRadius: 6,
  fontSize: 12,
  cursor: "pointer",
  border: "1px solid " + (primary ? "var(--accent)" : "var(--border)"),
  background: primary ? "var(--accent)" : "transparent",
  color: primary ? "var(--bg)" : "var(--text-muted)",
});

const PANEL_WIDTH = 320;
const VIEWPORT_MARGIN = 8;

export function DelayedSendControl({ at, onChange }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"countdown" | "at">("countdown");
  const [hours, setHours] = useState("0");
  const [minutes, setMinutes] = useState("5");
  const [seconds, setSeconds] = useState("0");
  const [atInput, setAtInput] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [panelLeft, setPanelLeft] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Keep the popover inside the viewport on narrow screens: clamp the relative left offset
  // against the root button's rect so the panel never extends past the right/left edge.
  const updatePanelLeft = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.min(PANEL_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - VIEWPORT_MARGIN - width);
    const viewportLeft = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
    setPanelLeft(viewportLeft - rect.left);
  }, []);

  const openPanel = useCallback(() => {
    const current = Date.now();
    setNowMs(current);
    const target = at !== null && at > current ? at : current + 5 * 60_000;
    const remainingSec = Math.max(0, Math.round((target - current) / 1000));
    setHours(String(Math.floor(remainingSec / 3600)));
    setMinutes(String(Math.floor((remainingSec % 3600) / 60)));
    setSeconds(String(remainingSec % 60));
    setAtInput(formatLocalInput(target));
    updatePanelLeft();
    setOpen(true);
  }, [at, updatePanelLeft]);

  // Live preview while the panel is open: the countdown-derived exact time stays accurate.
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    updatePanelLeft();
    window.addEventListener("resize", updatePanelLeft);
    return () => window.removeEventListener("resize", updatePanelLeft);
  }, [open, updatePanelLeft]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const countdownMs = useMemo(() => countdownToMs(hours, minutes, seconds), [hours, minutes, seconds]);
  const countdownTarget = nowMs + countdownMs;
  const exactTarget = parseLocalInput(atInput);
  const previewTarget = mode === "countdown" ? countdownTarget : exactTarget;
  const valid = mode === "countdown"
    ? countdownMs >= 1000
    : exactTarget !== null && exactTarget > nowMs;

  const normalizeField = (raw: string, max: number): string => String(clampCountdownPart(raw, max));

  return (
    <div ref={rootRef} style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
      <button
        type="button"
        onClick={() => {
          if (open) setOpen(false);
          else openPanel();
        }}
        title={at !== null
          ? t("chat.delayedSendActiveTitle", { time: formatLocalDateTime(at) })
          : t("chat.delayedSendHint")}
        aria-label={t("chat.delayedSend")}
        aria-expanded={open}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          padding: "2px 6px",
          borderRadius: 6,
          border: "1px solid transparent",
          background: "transparent",
          color: at !== null ? "var(--accent)" : "var(--text-muted)",
          cursor: "pointer",
          fontFamily: "var(--font-mono)",
          fontSize: 11.5,
          lineHeight: "20px",
        }}
      >
        <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {ICON_ALARM.map((d) => <path key={d} d={d} />)}
        </svg>
        {at !== null && (
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatCompactTarget(at)}</span>
        )}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t("chat.delayedSend")}
          style={{
            position: "absolute",
            bottom: "calc(100% + 8px)",
            left: panelLeft,
            width: `min(${PANEL_WIDTH}px, calc(100vw - ${VIEWPORT_MARGIN * 2}px))`,
            maxHeight: "calc(100vh - 24px)",
            overflowY: "auto",
            boxSizing: "border-box",
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text)",
            boxShadow: "0 8px 28px rgba(0,0,0,.24)",
            zIndex: 90,
            fontFamily: "inherit",
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            <button type="button" style={MODE_BTN(mode === "countdown")} onClick={() => setMode("countdown")}>
              {t("chat.delayedSendCountdown")}
            </button>
            <button type="button" style={MODE_BTN(mode === "at")} onClick={() => setMode("at")}>
              {t("chat.delayedSendExact")}
            </button>
          </div>
          {mode === "countdown" ? (
            <div style={{ display: "flex", alignItems: "center", gap: 6, justifyContent: "center", marginBottom: 10 }}>
              <input
                type="number"
                min={0}
                value={hours}
                aria-label={t("chat.delayedSendHours")}
                title={t("chat.delayedSendHours")}
                onChange={(e) => setHours(normalizeField(e.target.value, 9999))}
                style={FIELD_STYLE}
              />
              <span style={{ color: "var(--text-muted)" }}>{t("chat.delayedSendHours")}</span>
              <input
                type="number"
                min={0}
                max={59}
                value={minutes}
                aria-label={t("chat.delayedSendMinutes")}
                title={t("chat.delayedSendMinutes")}
                onChange={(e) => setMinutes(normalizeField(e.target.value, 59))}
                style={FIELD_STYLE}
              />
              <span style={{ color: "var(--text-muted)" }}>{t("chat.delayedSendMinutes")}</span>
              <input
                type="number"
                min={0}
                max={59}
                value={seconds}
                aria-label={t("chat.delayedSendSeconds")}
                title={t("chat.delayedSendSeconds")}
                onChange={(e) => setSeconds(normalizeField(e.target.value, 59))}
                style={FIELD_STYLE}
              />
              <span style={{ color: "var(--text-muted)" }}>{t("chat.delayedSendSeconds")}</span>
            </div>
          ) : (
            <div style={{ marginBottom: 10 }}>
              <input
                type="datetime-local"
                step={1}
                value={atInput}
                aria-label={t("chat.delayedSendExact")}
                onChange={(e) => setAtInput(e.target.value)}
                style={{
                  ...FIELD_STYLE,
                  width: "100%",
                  textAlign: "left",
                  boxSizing: "border-box",
                }}
              />
            </div>
          )}
          <div style={{ minHeight: 18, marginBottom: 8, fontSize: 11.5, color: valid ? "var(--text-muted)" : "var(--danger)" }}>
            {valid && previewTarget !== null
              ? t("chat.delayedSendWhen", { time: formatLocalDateTime(previewTarget) })
              : t("chat.delayedSendInvalid")}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {at !== null && (
              <button
                type="button"
                style={FOOT_BTN()}
                onClick={() => {
                  onChange(null);
                  setOpen(false);
                }}
              >
                {t("chat.delayedSendClear")}
              </button>
            )}
            <span style={{ flex: 1 }} />
            <button type="button" style={FOOT_BTN()} onClick={() => setOpen(false)}>
              {t("chat.delayedSendCancel")}
            </button>
            <button
              type="button"
              disabled={!valid}
              style={{ ...FOOT_BTN(true), opacity: valid ? 1 : 0.45, cursor: valid ? "pointer" : "not-allowed" }}
              onClick={() => {
                const target = mode === "countdown" ? Date.now() + countdownMs : exactTarget;
                if (target === null || target <= Date.now()) return;
                onChange(target);
                setOpen(false);
              }}
            >
              {t("chat.delayedSendSet")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
