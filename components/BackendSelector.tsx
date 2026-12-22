"use client";

/**
 * BackendSelector — the new-session Backend picker, styled and behaving like
 * the model selector: a trigger plus a panel with a search box on top, a
 * scrollable option list, and the management entries pinned to the bottom.
 *
 * The panel reuses the model selector's geometry helpers so it sits above the
 * trigger, avoids the mobile keyboard, and goes fullscreen on small screens.
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { computePanelGeometry, measurePanelViewport } from "./ModelSelector.tsx";

/** Cached CLI check for one provider (see /api/agent-cli/check). */
export type BackendCliCheck = {
  state?: string;
  installedVersion?: string | null;
  latestVersion?: string | null;
  behind?: boolean;
  managed?: boolean;
  update?: { runnable: boolean; command?: string };
};

export type BackendOption = {
  type: string;
  label: string;
  agentKey?: string;
  available?: boolean;
  installHint?: string;
};

/** A management entry pinned to the panel's bottom (ACP manager, agent manager, rescan). */
export type BackendAction = {
  key: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
};

/** Short version marker appended to a backend's label. */
export function backendCliSuffix(check?: BackendCliCheck): string {
  if (!check) return "";
  if (check.behind) return ` · ${check.installedVersion ?? "?"} ↑`;
  if (check.installedVersion) return ` · ${check.installedVersion}`;
  return "";
}

export function filterBackendOptions(options: BackendOption[], query: string): BackendOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return options;
  return options.filter((option) =>
    [option.label, option.type, option.agentKey ?? ""].some((text) => text.toLowerCase().includes(q)),
  );
}

export function BackendSelector(props: {
  options: BackendOption[];
  value: string | null;
  onChange: (type: string | null) => void;
  /** Called when the panel opens (the caller refreshes CLI checks). */
  onOpen?: () => void;
  cliChecks?: Record<string, BackendCliCheck>;
  /** Bottom-pinned management entries in display order. */
  actions?: BackendAction[];
  /** Transient note shown under the trigger (rescan outcome). */
  note?: string | null;
}) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [highlight, setHighlight] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const localLabel = t("chat.backendPiBuiltIn");
  const rows = useMemo(
    () => [{ type: "", label: localLabel }, ...filterBackendOptions(props.options, filter)],
    [localLabel, props.options, filter],
  );
  const selected = props.options.find((option) => option.type === props.value);
  const triggerLabel = selected?.label ?? localLabel;
  const triggerSuffix = selected ? backendCliSuffix(props.cliChecks?.[selected.type]) : "";

  const close = (restoreFocus = true) => {
    setOpen(false);
    setFilter("");
    setHighlight(-1);
    if (restoreFocus) buttonRef.current?.focus({ preventScroll: true });
  };

  // Outside click closes: the panel is fixed-positioned, so it is checked separately.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (rootRef.current?.contains(target) || panelRef.current?.contains(target))) return;
      setOpen(false);
      setFilter("");
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  // Keep the highlighted row visible.
  useEffect(() => {
    if (!open || highlight < 0) return;
    const row = listRef.current?.querySelector(`[data-backend-row="${highlight}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [open, highlight]);

  const choose = (type: string) => {
    props.onChange(type || null);
    close();
  };

  const move = (delta: number) => {
    if (rows.length === 0) return;
    setHighlight((current) => {
      const next = current < 0 ? (delta > 0 ? 0 : rows.length - 1) : (current + delta + rows.length) % rows.length;
      return next;
    });
  };

  const onFilterKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      if (rows.length === 0) return;
      event.preventDefault();
      setHighlight(event.key === "Home" ? 0 : rows.length - 1);
      return;
    }
    if (event.key === "Enter") {
      if (rows.length === 0) return;
      event.preventDefault();
      choose(rows[highlight >= 0 ? highlight : 0].type);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };

  const rowStyle = (active: boolean, hovered: boolean, disabled: boolean): CSSProperties => ({
    display: "flex",
    alignItems: "center",
    gap: 8,
    width: "100%",
    padding: "7px 12px",
    border: "none",
    background: active ? "var(--bg-selected)" : hovered ? "var(--bg-hover)" : "none",
    color: active ? "var(--text)" : "var(--text-muted)",
    cursor: disabled ? "default" : "pointer",
    fontSize: 12,
    fontWeight: active ? 600 : 400,
    textAlign: "left",
    whiteSpace: "nowrap",
    opacity: disabled && !active ? 0.55 : undefined,
  });

  const actionStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 7,
    width: "100%",
    padding: "8px 12px",
    background: "none",
    border: "none",
    borderTop: "1px solid var(--border)",
    color: "var(--text-muted)",
    cursor: "pointer",
    fontSize: 12,
    textAlign: "left",
  };

  return (
    <div ref={rootRef} style={{ position: "relative", minWidth: 0, display: "inline-flex", flexDirection: "column" }}>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (open) {
            close(false);
            return;
          }
          setOpen(true);
          setFilter("");
          setHighlight(-1);
          props.onOpen?.();
        }}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          maxWidth: "min(52vw, 360px)",
          padding: "4px 8px",
          background: "var(--bg-hover)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          color: "var(--text)",
          fontFamily: "var(--font-mono)",
          fontSize: 12,
          cursor: "pointer",
        }}
      >
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {triggerLabel}{triggerSuffix}
        </span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)" }}>
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {props.note ? (
        <span style={{ marginTop: 4, fontSize: 10.5, color: "var(--text-muted)", maxWidth: 360 }}>{props.note}</span>
      ) : null}

      {open && (() => {
        const anchor = buttonRef.current?.getBoundingClientRect();
        if (!anchor) return null;
        const geometry = computePanelGeometry(anchor, measurePanelViewport(), "auto");
        const panelStyle: CSSProperties = isMobile
          ? { position: "fixed", inset: 0, zIndex: 500, display: "flex", flexDirection: "column", background: "var(--bg)", overflow: "hidden" }
          : {
              position: "fixed",
              ...(geometry.top !== undefined ? { top: geometry.top } : { bottom: geometry.bottom }),
              left: anchor.left,
              width: "max-content",
              minWidth: anchor.width,
              maxWidth: Math.max(anchor.width, (window.visualViewport?.width ?? window.innerWidth) - anchor.left - 8),
              zIndex: 500,
              display: "flex",
              flexDirection: "column",
              maxHeight: geometry.maxHeight,
              overflow: "hidden",
              border: "1px solid var(--border)",
              borderRadius: 8,
              background: "var(--bg)",
              boxShadow: geometry.openAbove ? "0 -4px 16px rgba(0,0,0,0.10)" : "0 4px 16px rgba(0,0,0,0.10)",
            };
        return (
          <div
            ref={panelRef}
            role="listbox"
            aria-label={t("chat.newSessionBackend")}
            className={geometry.openAbove ? "motion-open-up" : "motion-open-down"}
            style={panelStyle}
          >
            {isMobile && (
              <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
                <span style={{ fontWeight: 600, fontSize: 13.5 }}>{t("chat.newSessionBackend")}</span>
                <button
                  type="button"
                  aria-label={t("chat.collapseControls")}
                  onClick={() => close()}
                  style={{ marginLeft: "auto", width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", background: "none", border: "none", borderRadius: 8, color: "var(--text-muted)", cursor: "pointer", fontSize: 15, lineHeight: 1 }}
                >
                  ✕
                </button>
              </div>
            )}
            <div style={{ flexShrink: 0, padding: "6px 8px", borderBottom: "1px solid var(--border)" }}>
              <input
                ref={inputRef}
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setHighlight(event.target.value.trim() ? 0 : -1);
                }}
                onKeyDown={onFilterKeyDown}
                placeholder={t("chat.filterBackends")}
                aria-label={t("chat.filterBackends")}
                role="combobox"
                aria-expanded="true"
                aria-autocomplete="list"
                autoFocus={!isMobile}
                autoComplete="off"
                spellCheck={false}
                style={{
                  boxSizing: "border-box",
                  width: "100%",
                  minWidth: isMobile ? 0 : 220,
                  padding: "5px 8px",
                  border: "1px solid var(--border)",
                  borderRadius: 5,
                  outline: "none",
                  background: "var(--bg)",
                  color: "var(--text)",
                  fontFamily: "var(--font-mono)",
                  fontSize: 11,
                }}
              />
            </div>
            <div ref={listRef} style={{ minHeight: 0, overflowY: "auto", ...(isMobile ? { flex: 1 } : null) }}>
              {rows.length === 0 ? (
                <div style={{ padding: "10px 12px", fontSize: 12, color: "var(--text-dim)" }}>{t("chat.noMatchingModels")}</div>
              ) : rows.map((row, index) => {
                const check = props.cliChecks?.[row.type];
                const active = (row.type || null) === (props.value ?? null);
                const disabled = row.type !== "" && props.options.find((option) => option.type === row.type)?.available === false;
                const hint = row.type ? props.options.find((option) => option.type === row.type)?.installHint : undefined;
                return (
                  <BackendRow
                    key={row.type || "__local__"}
                    row={row}
                    index={index}
                    active={active}
                    highlighted={highlight === index}
                    disabled={Boolean(disabled)}
                    check={check}
                    hint={hint}
                    style={rowStyle}
                    onClick={() => { if (!disabled) choose(row.type); }}
                  />
                );
              })}
            </div>
            {props.actions?.length ? (
              <div style={{ flexShrink: 0 }}>
                {props.actions.map((action) => (
                  <button
                    key={action.key}
                    type="button"
                    disabled={action.disabled}
                    title={action.title}
                    onClick={() => { action.onClick(); close(false); }}
                    style={{ ...actionStyle, cursor: action.disabled ? "default" : "pointer", opacity: action.disabled ? 0.6 : 1 }}
                    onMouseEnter={(event) => { if (!action.disabled) event.currentTarget.style.background = "var(--bg-hover)"; }}
                    onMouseLeave={(event) => { event.currentTarget.style.background = "none"; }}
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        );
      })()}
    </div>
  );
}

/** One option row: check mark, label, CLI version/update marker, agent key, install hint. */
function BackendRow(props: {
  row: { type: string; label: string };
  index: number;
  active: boolean;
  highlighted: boolean;
  disabled: boolean;
  check?: BackendCliCheck;
  hint?: string;
  style: (active: boolean, hovered: boolean, disabled: boolean) => CSSProperties;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const { check } = props;
  return (
    <button
      type="button"
      role="option"
      aria-selected={props.active}
      data-backend-row={props.index}
      disabled={props.disabled || undefined}
      title={props.hint}
      onClick={props.onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={props.style(props.active, hovered || props.highlighted, props.disabled)}
    >
      {props.active
        ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true"><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
        : <span style={{ width: 10, flexShrink: 0 }} />}
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{props.row.label}</span>
      {props.disabled ? (
        <span style={{ flexShrink: 0, fontSize: 9, fontWeight: 700, color: "var(--text-dim)", padding: "0 6px", borderRadius: 999, border: "1px solid var(--border)" }}>
          {t("chat.backendMissing")}
        </span>
      ) : null}
      {check?.behind && check.latestVersion ? (
        <span style={{ marginLeft: "auto", flexShrink: 0, paddingLeft: 14, fontSize: 10, fontWeight: 600, color: "var(--warning, #b45309)", fontVariantNumeric: "tabular-nums" }} title={check.update?.command}>
          ↑ {check.latestVersion}
        </span>
      ) : check?.installedVersion ? (
        <span style={{ marginLeft: "auto", flexShrink: 0, paddingLeft: 14, fontSize: 10, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>
          {check.installedVersion}
        </span>
      ) : check?.managed ? (
        <span style={{ marginLeft: "auto", flexShrink: 0, paddingLeft: 14, fontSize: 10, color: "var(--text-dim)" }}>{t("chat.backendManaged")}</span>
      ) : null}
    </button>
  );
}
