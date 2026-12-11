/**
 * search-history-ui — the two pieces every search box shows for its history:
 * the clock button and the list (pick / remove one / clear).
 *
 * Styles are inline with the host's CSS variables so the same pieces fit the
 * folder panel, the sidebar and dialog search rows; callers pass `style` to place
 * the clock (absolute left/right) and to size the list.
 */
import { useRef, useState, type CSSProperties } from "react";
import { stepSearchHistory, type HistoryWalk } from "./search-history.ts";

export interface SearchHistoryLabels {
  title: string;
  empty: string;
  clear: string;
  remove: string;
}

/**
 * Labels for boxes that do not carry their own four keys: the shared component has to
 * speak before an extension author adds them. Extensions that do translate their own
 * pass explicit labels; this fallback follows the page language (zh-TW/zh-CN/en).
 */
const DEFAULT_LABELS: Record<"en" | "zh-CN" | "zh-TW", SearchHistoryLabels> = {
  en: { title: "Search history (↑/↓ to switch)", empty: "No recent searches", clear: "Clear search history", remove: "Remove from history" },
  "zh-CN": { title: "搜索历史（↑/↓ 切换）", empty: "暂无搜索历史", clear: "清除搜索历史", remove: "从历史中移除" },
  "zh-TW": { title: "搜尋歷史（↑/↓ 切換）", empty: "尚無搜尋歷史", clear: "清除搜尋歷史", remove: "從歷史中移除" },
};

export function defaultSearchHistoryLabels(locale?: string): SearchHistoryLabels {
  const tag = (locale
    || (typeof document !== "undefined" ? document.documentElement.lang : "")
    || (typeof navigator !== "undefined" ? navigator.language : "")
    || "en").toLowerCase();
  if (tag.startsWith("zh-tw") || tag.startsWith("zh-hk") || tag.startsWith("zh-hant")) return DEFAULT_LABELS["zh-TW"];
  if (tag.startsWith("zh")) return DEFAULT_LABELS["zh-CN"];
  return DEFAULT_LABELS.en;
}

export function SearchHistoryClock(props: {
  open: boolean;
  onClick: () => void;
  labels: SearchHistoryLabels;
  style?: CSSProperties;
}) {
  return (
    <button
      type="button"
      // Keep the search input focused: a clock click must not blur (which would
      // close the list and, in some boxes, record the draft query).
      onMouseDown={(event) => event.preventDefault()}
      onClick={props.onClick}
      title={props.labels.title}
      aria-label={props.labels.title}
      aria-haspopup="listbox"
      aria-expanded={props.open}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 20, height: 20, padding: 0, border: "none", borderRadius: 4, cursor: "pointer",
        background: props.open ? "var(--bg-selected)" : "transparent",
        color: props.open ? "var(--accent)" : "var(--text-dim, var(--text-muted))",
        ...props.style,
      }}
    >
      <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <circle cx="12" cy="12" r="9" />
        <polyline points="12 7 12 12 15.5 14" />
      </svg>
    </button>
  );
}

export function SearchHistoryList(props: {
  items: readonly string[];
  current: string;
  labels: SearchHistoryLabels;
  onPick: (query: string) => void;
  onRemove: (query: string) => void;
  onClear: () => void;
  style?: CSSProperties;
  /** e.g. "data-folder-search-history" — stable hook for tests/automation. */
  dataAttr?: string;
}) {
  const data = props.dataAttr ? { [props.dataAttr]: "1" } : {};
  return (
    <div
      role="listbox"
      aria-label={props.labels.title}
      {...data}
      style={{
        maxHeight: 168, overflowY: "auto", padding: 2,
        border: "1px solid var(--border)", borderRadius: 6,
        background: "var(--bg-panel, var(--bg))",
        boxShadow: "0 4px 12px rgba(0,0,0,0.12)",
        ...props.style,
      }}
    >
      {props.items.length === 0 ? (
        <div style={{ padding: "4px 6px", fontSize: 10, color: "var(--text-muted, var(--text-dim))" }}>{props.labels.empty}</div>
      ) : (
        <>
          {props.items.map((query) => (
            <div
              key={query}
              role="option"
              aria-selected={query === props.current}
              title={query}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => props.onPick(query)}
              onMouseEnter={(event) => { event.currentTarget.style.background = "var(--bg-hover)"; }}
              onMouseLeave={(event) => { event.currentTarget.style.background = query === props.current ? "var(--bg-selected)" : "transparent"; }}
              style={{
                display: "flex", alignItems: "center", gap: 4, padding: "3px 4px 3px 6px", borderRadius: 4,
                cursor: "pointer", fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)", color: "var(--text)",
                background: query === props.current ? "var(--bg-selected)" : "transparent",
              }}
            >
              <span style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{query}</span>
              <button
                type="button"
                title={props.labels.remove}
                aria-label={props.labels.remove}
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => { event.stopPropagation(); props.onRemove(query); }}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center", width: 16, height: 16,
                  padding: 0, border: "none", borderRadius: 3, background: "none",
                  color: "var(--text-dim, var(--text-muted))", cursor: "pointer", flexShrink: 0,
                }}
              >
                <svg width={9} height={9} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>
          ))}
          <div style={{ borderTop: "1px solid var(--border)", marginTop: 2, paddingTop: 2 }}>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={props.onClear}
              style={{
                width: "100%", padding: "4px 6px", border: "none", borderRadius: 4, background: "transparent",
                color: "var(--text-dim, var(--text-muted))", cursor: "pointer", fontSize: 10, textAlign: "left", fontFamily: "inherit",
              }}
            >
              {props.labels.clear}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
export interface SearchHistoryFieldProps {
  value: string;
  onChange: (value: string) => void;
  history: readonly string[];
  onRemember: (query: string) => void;
  onRemove: (query: string) => void;
  onClear: () => void;
  labels: SearchHistoryLabels;
  placeholder?: string;
  ariaLabel?: string;
  autoFocus?: boolean;
  maxLength?: number;
  inputStyle?: CSSProperties;
  inputClassName?: string;
  wrapperStyle?: CSSProperties;
  /** Clock inside the input on the left instead of the right. */
  clockSide?: "left" | "right";
  /** inline (pushes content down) or popup (absolute under the input). */
  listMode?: "inline" | "popup";
  listStyle?: CSSProperties;
  /** ArrowDown with the list closed goes to the host (row navigation) instead of history. */
  arrowDownToHost?: boolean;
  /** Extra key handler; called when the field did not consume the key. */
  onKeyDown?: (event: { key: string; preventDefault: () => void; currentTarget: HTMLInputElement }) => void;
  /** Called after the field records on blur / Enter (host boxes may close a popup). */
  onBlur?: () => void;
  /** Extra attributes for the input (id, data-*). */
  inputAttrs?: Record<string, unknown>;
  /** Optional input ref (focus / caret control by the host box). */
  inputRef?: { current: HTMLInputElement | null };
  dataAttr?: string;
}

/**
 * A search input with the shared history affordances (clock, list, Up/Down walk).
 * For new search boxes this is the whole integration; existing boxes with their own
 * clear buttons/leading icons use the clock + list directly.
 */
export function SearchHistoryField(props: SearchHistoryFieldProps) {
  const [open, setOpen] = useState(false);
  const walkRef = useRef<HistoryWalk | null>(null);
  const remember = () => { if (props.value.trim()) props.onRemember(props.value); };
  const pick = (query: string) => {
    walkRef.current = null;
    setOpen(false);
    props.onChange(query);
  };
  const clear = () => { walkRef.current = null; setOpen(false); props.onClear(); };
  const labels = props.labels;
  const side = props.clockSide ?? "right";
  return (
    <div style={{ position: "relative", flex: "1 1 auto", minWidth: 0, ...props.wrapperStyle }}>
      <input
        {...props.inputAttrs}
        ref={(element) => { if (props.inputRef) props.inputRef.current = element; }}
        value={props.value}
        autoFocus={props.autoFocus}
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={props.inputClassName}
        style={{
          width: "100%", boxSizing: "border-box",
          ...(side === "left" ? { paddingLeft: 30 } : { paddingRight: 30 }),
          ...props.inputStyle,
        }}
        onChange={(event) => {
          walkRef.current = null;
          setOpen(false);
          props.onChange(event.target.value);
        }}
        onBlur={() => {
          setOpen(false);
          remember();
          props.onBlur?.();
        }}
        onKeyDown={(event) => {
          const key = event.key;
          if (key === "ArrowUp" || (key === "ArrowDown" && (open || !props.arrowDownToHost))) {
            const step = stepSearchHistory(props.history, props.value, walkRef.current, key === "ArrowUp" ? "up" : "down");
            if (step) {
              event.preventDefault();
              walkRef.current = step.walk.index < 0 ? null : step.walk;
              const input = event.currentTarget;
              props.onChange(step.value);
              requestAnimationFrame(() => { if (input) { input.selectionStart = input.selectionEnd = input.value.length; } });
              return;
            }
            if (key === "ArrowUp") return; // empty history: keep the host's default
          }
          if (key === "Enter") {
            // Record, then let the host's default run: a form submit (model search) or
            // the host's own Enter handler. Boxes without one simply do nothing extra.
            remember();
            props.onKeyDown?.(event as unknown as { key: string; preventDefault: () => void; currentTarget: HTMLInputElement });
            return;
          }
          if (key === "Escape") {
            if (open) { event.preventDefault(); setOpen(false); return; }
            props.onKeyDown?.(event as unknown as { key: string; preventDefault: () => void; currentTarget: HTMLInputElement });
            return;
          }
          props.onKeyDown?.(event as unknown as { key: string; preventDefault: () => void; currentTarget: HTMLInputElement });
        }}
      />
      <SearchHistoryClock
        open={open}
        onClick={() => setOpen((value) => !value)}
        labels={labels}
        style={side === "left"
          ? { position: "absolute", left: 3, top: "50%", transform: "translateY(-50%)" }
          : { position: "absolute", right: 3, top: "50%", transform: "translateY(-50%)" }}
      />
      {open ? (
        <SearchHistoryList
          items={props.history}
          current={props.value}
          labels={labels}
          onPick={pick}
          onRemove={props.onRemove}
          onClear={clear}
          dataAttr={props.dataAttr}
          style={props.listMode === "popup"
            ? { position: "absolute", zIndex: 80, top: "calc(100% + 4px)", left: 0, right: 0, ...props.listStyle }
            : { marginTop: 4, ...props.listStyle }}
        />
      ) : null}
    </div>
  );
}
