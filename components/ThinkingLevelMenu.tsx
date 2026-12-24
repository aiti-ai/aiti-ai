"use client";

/**
 * Thinking-level dropdown (the composer's reasoning picker, shared with the
 * session-draft options bar).
 *
 * One control for both surfaces: the same button look, the same level list /
 * per-model map, the same "auto = uncommitted default" semantics and default
 * stars. The owner supplies the current level and handlers; this component owns
 * only the popover open state and outside-click / Escape dismissal.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { SelectorRow } from "./SelectorRow.tsx";
import type { MessageKey } from "@/lib/i18n/types";

export const THINKING_LEVEL_OPTIONS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelChoice = typeof THINKING_LEVEL_OPTIONS[number];
export type ConcreteThinkingChoice = Exclude<ThinkingLevelChoice, "auto">;

export const THINKING_LEVEL_DESC_KEYS: Record<ThinkingLevelChoice, MessageKey> = {
  auto: "chat.thinkingUseDefault",
  off: "chat.thinkingOff",
  minimal: "chat.thinkingMinimal",
  low: "chat.thinkingLow",
  medium: "chat.thinkingMedium",
  high: "chat.thinkingHigh",
  xhigh: "chat.thinkingXhigh",
  max: "chat.thinkingMax",
};

/** The label shown for a level, honoring the model's `thinkingLevelMap` aliases. */
export function thinkingLevelDisplayLabel(
  thinkingLevel: string | null | undefined,
  thinkingLevelMap?: Record<string, string | null> | null,
): string {
  const resolved = thinkingLevel && thinkingLevel !== "auto" ? thinkingLevel : null;
  const level = resolved ?? "auto";
  if (level === "auto" || !thinkingLevelMap) return level;
  return thinkingLevelMap[level] ?? level;
}

export interface ThinkingLevelMenuProps {
  thinkingLevel?: string | null;
  isAutoSelection?: boolean;
  isStreaming?: boolean;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  onThinkingLevelChange?: (level: ThinkingLevelChoice) => void;
  savedDefaultThinkingLevel?: string | null;
  onSetDefaultThinkingLevel?: (level: ConcreteThinkingChoice) => void;
}

export function ThinkingLevelMenu({
  thinkingLevel,
  isAutoSelection = false,
  isStreaming = false,
  availableThinkingLevels,
  thinkingLevelMap,
  onThinkingLevelChange,
  savedDefaultThinkingLevel,
  onSetDefaultThinkingLevel,
}: ThinkingLevelMenuProps) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const resolvedThinkingLevel = thinkingLevel && thinkingLevel !== "auto" ? thinkingLevel : null;
  const displayLabel = thinkingLevelDisplayLabel(thinkingLevel, thinkingLevelMap);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  if (!onThinkingLevelChange) return null;

  const buttonStyle: CSSProperties = {
    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
    padding: isMobile ? "0 10px" : "0 5px",
    width: isMobile ? "auto" : undefined,
    height: isMobile ? 44 : 28,
    background: open ? "var(--bg-hover)" : "none",
    border: "none",
    borderRadius: 9,
    color: "var(--text-muted)",
    cursor: "pointer",
    fontSize: 12,
  };

  return (
    <div ref={rootRef} style={{ position: "relative" }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={isStreaming
          ? t("chat.currentReasoning", { level: displayLabel })
          : t("chat.changeReasoning", { level: displayLabel })}
        aria-label={t("chat.changeReasoningLabel")}
        aria-expanded={open}
        style={buttonStyle}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = "var(--bg-hover)";
          e.currentTarget.style.color = "var(--text)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = open ? "var(--bg-hover)" : "none";
          e.currentTarget.style.color = "var(--text-muted)";
        }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 2A5.5 5.5 0 0 0 4 7.5c0 1.7.78 3.21 2 4.21V14a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1v-2.29c1.22-1 2-2.51 2-4.21A5.5 5.5 0 0 0 9.5 2z" />
          <line x1="7" y1="18" x2="12" y2="18" />
          <line x1="8" y1="21" x2="11" y2="21" />
        </svg>
        <span style={{ whiteSpace: "nowrap" }}>{displayLabel}</span>
      </button>
      {open && (
        <div
          data-input-overlay="1"
          className="motion-open-up"
          style={{
            position: "absolute", bottom: "calc(100% + 6px)",
            ...(isMobile ? { left: 0 } : { right: 0 }),
            zIndex: 100, background: "var(--bg)", border: "1px solid var(--border)",
            borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
            overflow: "hidden", minWidth: 180,
          }}
        >
          {THINKING_LEVEL_OPTIONS.filter((lvl) => {
            if (!availableThinkingLevels) return true;
            if (lvl === "auto") return true;
            return availableThinkingLevels.includes(lvl);
          }).map((lvl) => {
            const isActive = lvl === "auto"
              ? isAutoSelection
              : !isAutoSelection && resolvedThinkingLevel === lvl;
            const desc = t(THINKING_LEVEL_DESC_KEYS[lvl]);
            const mappedVal = (lvl !== "auto" && thinkingLevelMap) ? thinkingLevelMap[lvl] : undefined;
            const label = (mappedVal != null && mappedVal !== lvl) ? mappedVal : lvl;
            const showOriginal = mappedVal != null && mappedVal !== lvl;
            return (
              <SelectorRow
                key={lvl}
                active={isActive}
                onSelect={() => {
                  setOpen(false);
                  if (lvl === "auto") {
                    if (!isAutoSelection) onThinkingLevelChange("auto");
                    return;
                  }
                  if (!isActive || isAutoSelection) onThinkingLevelChange(lvl);
                }}
                gutter={Boolean(onSetDefaultThinkingLevel)}
                star={onSetDefaultThinkingLevel && lvl !== "auto"
                  ? {
                      isDefault: savedDefaultThinkingLevel === lvl,
                      saveLabel: t("chat.saveDefaultThinking"),
                      defaultLabel: t("chat.defaultThinking"),
                      onSave: () => {
                        setOpen(false);
                        onSetDefaultThinkingLevel(lvl);
                      },
                    }
                  : undefined}
              >
                <span style={{ flex: 1 }}>
                  {label}
                  {showOriginal && <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", marginLeft: 5 }}>({lvl})</span>}
                </span>
                <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>
              </SelectorRow>
            );
          })}
        </div>
      )}
    </div>
  );
}
