/**
 * palette — the centered Search Everywhere dialog.
 *
 * It owns only its own state (query, groups, selection). Providers are queried
 * through the public registry with a debounce and one AbortController per
 * query; a stale response is dropped by version, and one failing provider never
 * hides the others. Keyboard: ↑↓ select, Enter open, Ctrl+2/Ctrl+I insert,
 * Tab/Shift+Tab range, `?` help, Esc close.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { currentSessionId, insertIntoComposer, t, useKeybindingLabel } from "./host-shim";
import { groupLimit, nextRange, nextSelection, parsePrefix, rangeInput, type ListNavKey, type SearchPrefix } from "./search-logic";
import { loadRecents, pushRecent, saveRecents } from "./recents";
import type { PromptScope, RecentEntry, SearchProvider, SearchProviderRegistry, SearchResult } from "./provider-api";

export interface OpenSeed {
  prefix?: SearchPrefix;
  scope?: PromptScope;
}

export interface OpenState {
  isOpen(): boolean;
  seed(): OpenSeed;
  /** Monotonic open counter: the dialog remounts on every open so a new seed wins. */
  rev(): number;
  open(seed?: OpenSeed): void;
  close(): void;
  subscribe(cb: () => void): () => void;
}

export function createOpenState(): OpenState {
  let open = false;
  let seed: OpenSeed = {};
  let rev = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    isOpen: () => open,
    seed: () => seed,
    rev: () => rev,
    open(next) {
      seed = next ?? {};
      rev += 1;
      open = true;
      notify();
    },
    close() {
      if (!open) return;
      open = false;
      notify();
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
}

interface Group {
  provider: SearchProvider;
  results: SearchResult[];
}

interface Row {
  provider: SearchProvider;
  result: SearchResult;
}

const RANGES: Array<{ prefix: Exclude<SearchPrefix, "?">; labelKey: string }> = [
  { prefix: "", labelKey: "se.range.all" },
  { prefix: ">", labelKey: "se.range.commands" },
  { prefix: "s", labelKey: "se.range.sessions" },
  { prefix: "p", labelKey: "se.range.prompts" },
  { prefix: "/", labelKey: "se.range.files" },
  { prefix: "d", labelKey: "se.range.docs" },
  { prefix: "w", labelKey: "se.range.workitems" },
];

const SCOPES: Array<{ scope: PromptScope; labelKey: string }> = [
  { scope: "current", labelKey: "se.scope.current" },
  { scope: "all", labelKey: "se.scope.all" },
  { scope: "archived", labelKey: "se.scope.archived" },
];

const OVERLAY = {
  position: "fixed", inset: 0, zIndex: 2147483100,
  background: "rgba(0,0,0,.35)",
  display: "flex", alignItems: "flex-start", justifyContent: "center",
  paddingTop: "10vh",
} as const;

const PANEL = {
  // Fixed height: results arrive per provider and ranges have very different
  // counts; auto-height made the whole dialog jump while typing or switching.
  width: "min(720px, 92vw)", height: "min(62vh, 520px)",
  display: "flex", flexDirection: "column", overflow: "hidden",
  background: "var(--bg-panel,#fff)", color: "var(--text,#1a1a1a)",
  border: "1px solid var(--border,#ddd)", borderRadius: 12,
  boxShadow: "0 24px 80px rgba(0,0,0,.35)",
} as const;

const HEAD = {
  display: "flex", alignItems: "center", gap: 8,
  padding: "10px 14px", borderBottom: "1px solid var(--border,#eee)",
} as const;

const INPUT = {
  flex: 1, minWidth: 0, fontSize: 14, padding: "2px 0",
  border: "none", outline: "none", background: "transparent", color: "inherit",
} as const;

const CHIPS = { display: "flex", flexWrap: "wrap", gap: 6, padding: "8px 14px 4px" } as const;

const CHIP = {
  padding: "2px 9px", fontSize: 11, borderRadius: 999,
  border: "1px solid var(--border,#ddd)", background: "transparent",
  color: "var(--text-muted,#666)", cursor: "pointer",
} as const;

const CHIP_ON = {
  // One `border` declaration, never `border` + `borderColor` (React rewrites
  // the shorthand and warns about the mix).
  border: "1px solid var(--accent,#2563eb)", color: "var(--accent,#2563eb)",
  background: "color-mix(in srgb, var(--accent,#2563eb) 10%, transparent)",
} as const;

const CHECK = {
  display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11,
  color: "var(--text-muted,#666)", cursor: "pointer", padding: "0 4px",
} as const;

const BODY = { overflow: "auto", padding: "4px 8px 8px", minHeight: 80, flex: 1, display: "flex", flexDirection: "column" } as const;

const GROUP = {
  fontSize: 10, textTransform: "uppercase", letterSpacing: ".08em",
  color: "var(--text-dim,#999)", padding: "8px 8px 2px",
} as const;

const ROW = {
  display: "flex", alignItems: "center", gap: 8,
  padding: "6px 8px", borderRadius: 6, cursor: "pointer", fontSize: 12.5,
} as const;

const ROW_ON = { background: "var(--bg-selected,rgba(37,99,235,.12))" } as const;

// Result rows read as one block: the badge rides the first line's top-left
// corner and the trailing subtitle/action sinks to the last line's bottom-right,
// instead of both being centered against a two-line title.
const RESULT_ROW = { alignItems: "flex-start" } as const;

const BADGE = {
  fontSize: 10, padding: "0 5px", borderRadius: 4, flexShrink: 0,
  border: "1px solid var(--border,#ddd)", color: "var(--text-muted,#777)",
} as const;

const BADGE_TOP = { ...BADGE, alignSelf: "flex-start", marginTop: 2 } as const;

const TITLE = { flexShrink: 0, maxWidth: "55%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const;

const TITLE_MULTI = {
  flex: "1 1 auto", minWidth: 0, whiteSpace: "normal",
  display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2,
  overflow: "hidden", overflowWrap: "anywhere",
} as const;

const SUB = {
  color: "var(--text-muted,#888)", fontSize: 11, flexShrink: 0, maxWidth: "45%",
  overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0,
} as const;

const SUB_END = { ...SUB, marginLeft: "auto", alignSelf: "flex-end", textAlign: "right" } as const;

const MUTED = { color: "var(--text-dim,#999)", fontSize: 11, padding: "8px 8px 4px" } as const;

const FOOT = {
  borderTop: "1px solid var(--border,#eee)", padding: "5px 14px",
  fontSize: 10.5, color: "var(--text-dim,#999)",
} as const;

const KBD = {
  fontFamily: "var(--font-mono,ui-monospace,monospace)", fontSize: 11, lineHeight: 1.35,
  border: "1px solid var(--border,#ddd)", borderRadius: 4, padding: "0 5px",
  minWidth: 22, textAlign: "center", display: "inline-block", whiteSpace: "nowrap",
} as const;

const CLOSE = {
  border: "none", background: "transparent", color: "var(--text-dim,#999)",
  fontSize: 14, lineHeight: 1, padding: "2px 4px", cursor: "pointer",
} as const;

// One line per group with the entries flowing inline: the grouped grid left
// whole columns half-empty (open had 3 rows next to navigate's 5) and spent a
// row on every group caption.
const SHEET = { display: "flex", flexDirection: "column", gap: 1, padding: "0 8px 6px", minWidth: 0 } as const;

const SHEET_WRAP = { marginTop: "auto", borderTop: "1px solid var(--border,#eee)", paddingTop: 2 } as const;

const SHEET_LINE = { display: "flex", alignItems: "baseline", flexWrap: "wrap", columnGap: 14, rowGap: 2, minWidth: 0 } as const;

const SHEET_GROUP = {
  fontSize: 10, textTransform: "uppercase", letterSpacing: ".08em",
  color: "var(--text-dim,#999)", flexShrink: 0, minWidth: 54,
} as const;

const SHEET_ITEM = { display: "inline-flex", alignItems: "baseline", gap: 5, minWidth: 0, maxWidth: "100%" } as const;

const SHEET_KEYS = { display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" } as const;

const SHEET_LABEL = {
  color: "var(--text-muted,#666)", fontSize: 11.5, minWidth: 0,
  overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
} as const;

interface PaletteKeyEvent {
  key: string;
  code?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  preventDefault?: () => void;
}

export function Palette({ registry, state }: { registry: SearchProviderRegistry; state: OpenState }) {
  const [open, setOpen] = useState(state.isOpen());
  useEffect(() => state.subscribe(() => setOpen(state.isOpen())), [state]);
  return open
    ? <PaletteBody key={state.rev()} registry={registry} seed={state.seed()} onClose={() => state.close()} />
    : null;
}

function PaletteBody({ registry, seed, onClose }: { registry: SearchProviderRegistry; seed: OpenSeed; onClose: () => void }) {
  const [input, setInput] = useState(() => rangeInput(seed.prefix ?? ""));
  const [scope, setScope] = useState<PromptScope>(seed.scope ?? "current");
  const [includeFavorites, setIncludeFavorites] = useState(true);
  const [groups, setGroups] = useState<Group[]>([]);
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [providerTick, setProviderTick] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const versionRef = useRef(0);
  const storage = typeof window !== "undefined" ? window.localStorage : null;
  const [recents, setRecents] = useState<RecentEntry[]>(() => loadRecents(storage));
  // Live chords from the host registry: a rebind shows up in the sheet immediately.
  const openSearchKey = useKeybindingLabel("ext.aiti-search-everywhere.open") ?? "Ctrl+P";
  const promptHistoryKey = useKeybindingLabel("ext.aiti-search-everywhere.openPromptHistory") ?? "Ctrl+Shift+H";

  const { prefix, query } = useMemo(() => parsePrefix(input), [input]);
  // Hint rows render inside their group but are never selectable: the arrow
  // keys walk real results only.
  const rows = useMemo<Row[]>(
    () => groups.flatMap((group) => group.results
      .filter((result) => !result.hint)
      .map((result) => ({ provider: group.provider, result }))),
    [groups],
  );

  useEffect(() => {
    inputRef.current?.focus();
    // A double-tap opens the palette on pointerup, so the browser's own
    // double-tap default action runs after this mount and selects a word in
    // whatever the fresh palette puts under the finger (the footer hint),
    // leaving the native selection popup over it and pulling the focus off
    // the input. Drop that selection on the next task and keep the input.
    const timer = window.setTimeout(() => {
      const selection = window.getSelection();
      const panel = panelRef.current;
      if (selection && panel && selection.anchorNode && panel.contains(selection.anchorNode)) {
        selection.removeAllRanges();
      }
      inputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  // Esc closes from anywhere in the dialog: on touch a chip can own focus, and
  // with a hardware keyboard the key may land outside the input.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  useEffect(() => registry.subscribe(() => setProviderTick((n) => n + 1)), [registry]);

  useEffect(() => {
    const version = ++versionRef.current;
    if (prefix === "?") {
      setGroups([]);
      setBusy(false);
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setBusy(true);
      const providers = registry.list().filter((provider) => prefix === "" || provider.prefix === prefix);
      const sessionId = currentSessionId();
      void Promise.allSettled(providers.map(async (provider) => ({
        provider,
        results: await provider.search({ query, signal: controller.signal, limit: groupLimit(prefix), sessionId, scope, includeFavorites }),
      }))).then((settled) => {
        if (controller.signal.aborted || version !== versionRef.current) return;
        const next: Group[] = [];
        for (const item of settled) {
          if (item.status === "fulfilled" && item.value.results.length) next.push(item.value);
        }
        setGroups(next);
        setSelected(0);
        setBusy(false);
      });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [prefix, query, scope, includeFavorites, registry, providerTick]);

  // Keep the keyboard selection visible while ↓/↑ walk a long prompt history.
  useEffect(() => {
    if (selected < 0 || !rows.length) return;
    document.getElementById(`se-row-${selected}`)?.scrollIntoView({ block: "nearest" });
  }, [selected, rows.length]);

  /** Rows that fit the results viewport, for PageUp/PageDown. */
  const pageSize = (): number => {
    const height = bodyRef.current?.clientHeight ?? 320;
    return Math.max(1, Math.floor(height / 34));
  };

  const remember = (provider: SearchProvider, result: SearchResult) => {
    if (result.recent === undefined || !provider.openRecent) return;
    const next = pushRecent(recents, {
      providerId: provider.id,
      id: result.id,
      title: result.title,
      subtitle: result.subtitle,
      at: Date.now(),
      target: result.recent,
    });
    setRecents(next);
    saveRecents(storage, next);
  };

  const run = (row: Row | undefined) => {
    if (!row) return;
    remember(row.provider, row.result);
    onClose();
    try {
      void Promise.resolve(row.result.run()).catch(() => { /* the action owns its errors */ });
    } catch {
      // The action owns its errors; the palette is already closed.
    }
  };

  const openRecent = (entry: RecentEntry) => {
    const provider = registry.list().find((item) => item.id === entry.providerId);
    if (!provider?.openRecent) {
      const next = recents.filter((item) => item !== entry);
      setRecents(next);
      saveRecents(storage, next);
      return;
    }
    onClose();
    try {
      void Promise.resolve(provider.openRecent(entry.target)).catch(() => { /* stale target */ });
    } catch {
      // Stale target: drop silently next time.
    }
  };

  /** Ctrl+2 / Ctrl+@ / Alt+2 / Ctrl+I: append the selected result to the composer. */
  const insertSelected = (): boolean => {
    const row = rows[selected];
    const text = row?.result.insert;
    if (!text) return false;
    const kind = row.result.badge === "file" || row.result.badge === "dir" ? "file" : "text";
    if (!insertIntoComposer(text, kind)) return false;
    onClose();
    return true;
  };

  const onKeyDown = (event: PaletteKeyEvent) => {
    if ((event.ctrlKey || event.altKey) && !event.metaKey) {
      const key = (event.key || "").toLowerCase();
      // Shift is allowed for @ (Shift+2 on a US layout) but not for I
      // (Ctrl+Shift+I is the browser's devtools).
      const wantsAt = key === "2" || key === "@" || event.code === "Digit2";
      const wantsI = !event.shiftKey && (key === "i" || event.code === "KeyI");
      if (wantsAt || wantsI) {
        // Only consume the key when something was actually inserted; otherwise
        // the browser keeps its own meaning (e.g. a tab switch on Ctrl+2).
        if (insertSelected()) event.preventDefault?.();
        return;
      }
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "PageDown" || event.key === "PageUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault?.();
      // -1 = back in the input: ArrowUp from the first result leaves the list,
      // Page moves use the visible page, Home/End jump to the ends.
      setSelected((index) => nextSelection(index, rows.length, event.key as ListNavKey, pageSize()));
    } else if (event.key === "Enter") {
      event.preventDefault?.();
      run(rows[selected]);
    } else if (event.key === "Escape") {
      event.preventDefault?.();
      onClose();
    } else if (event.key === "Tab") {
      event.preventDefault?.();
      setInput(rangeInput(nextRange(prefix, event.shiftKey ? -1 : 1)));
    }
  };

  const sheetGroups: Record<string, { title: string; items: Array<{ keys: Array<string | undefined>; label: string }> }> = {
    open: {
      title: t("se.sheet.group.open"),
      items: [
        { keys: [openSearchKey], label: t("se.sheet.openSearch") },
        { keys: [promptHistoryKey], label: t("se.sheet.promptHistory") },
        { keys: ["Shift", "Shift"], label: t("se.sheet.doubleShift") },
      ],
    },
    navigate: {
      title: t("se.sheet.group.navigate"),
      items: [
        { keys: ["↑↓"], label: t("se.sheet.select") },
        { keys: ["Enter"], label: t("se.sheet.open") },
        { keys: ["Esc"], label: t("se.sheet.close") },
        { keys: ["Tab"], label: t("se.sheet.range") },
        { keys: ["?"], label: t("se.sheet.help") },
      ],
    },
    insert: {
      title: t("se.sheet.group.insert"),
      items: [
        { keys: ["Ctrl+2", "Ctrl+I"], label: t("se.sheet.insert") },
      ],
    },
    ranges: {
      title: t("se.sheet.group.ranges"),
      items: [
        { keys: [">", "/", "s", "p", "d", "w"], label: t("se.sheet.prefixes") },
      ],
    },
  };

  const help = (
    <div style={{ padding: 8, fontSize: 12, lineHeight: 1.9 }}>
      {([
        [openSearchKey, t("se.sheet.openSearch")],
        [promptHistoryKey, t("se.sheet.promptHistory")],
        ["Shift Shift", t("se.sheet.doubleShift")],
        ["Ctrl+2 / Ctrl+I", t("se.sheet.insert")],
        [">", t("se.help.commands")],
        ["/", t("se.help.files")],
        ["s ", t("se.help.sessions")],
        ["p ", t("se.help.prompts")],
        ["d ", t("se.help.docs")],
        ["w ", t("se.help.workitems")],
        ["?", t("se.help.help")],
        ["Tab", t("se.help.tab")],
        ["↑↓ / Enter / Esc", t("se.help.nav")],
      ] as Array<[string, string]>).map(([key, text]) => (
        <div key={key} style={{ display: "flex", gap: 10, alignItems: "baseline" }}>
          <code style={KBD}>{key}</code>
          <span>{text}</span>
        </div>
      ))}
    </div>
  );

  return (
    <div style={OVERLAY} onPointerDown={(event: { target: unknown; currentTarget: unknown }) => { if (event.target === event.currentTarget) onClose(); }}>
      <div
        ref={panelRef}
        style={PANEL}
        role="dialog"
        aria-modal="true"
        aria-label={t("se.open.label")}
        // aiti-float contract: draggable/resizable panel, maximize button
        // injected into the header, mask neutralized, small screens full-screen.
        data-ext-float="1"
        data-ext-float-w={720}
        data-ext-float-h={520}
        data-ext-float-min-w={420}
        data-ext-float-min-h={280}
        data-ext-float-full="1"
      >
        <div style={HEAD}>
          <span style={{ opacity: 0.55 }}>⌕</span>
          <input
            ref={inputRef}
            style={INPUT}
            value={input}
            placeholder={t("se.placeholder")}
            aria-label={t("se.placeholder")}
            aria-controls="se-results"
            aria-activedescendant={rows.length && selected >= 0 ? `se-row-${selected}` : undefined}
            onChange={(event: { target: { value: string } }) => setInput(event.target.value)}
            onKeyDown={onKeyDown}
          />
          {busy && input !== "" ? <span style={MUTED}>{t("se.searching")}</span> : null}
          <button type="button" style={CLOSE} aria-label={t("se.close.label")} onClick={onClose}>
            ✕
          </button>
        </div>
        <div style={CHIPS}>
          {RANGES.map((range) => (
            <button
              key={range.prefix || "all"}
              type="button"
              style={{ ...CHIP, ...(prefix === range.prefix ? CHIP_ON : {}) }}
              onMouseDown={(event: { preventDefault?: () => void }) => event.preventDefault?.()}
              onClick={() => { setInput(rangeInput(range.prefix)); inputRef.current?.focus(); }}
            >{t(range.labelKey)}</button>
          ))}
        </div>
        {prefix === "p" ? (
          <div style={CHIPS}>
            {SCOPES.map((item) => (
              <button
                key={item.scope}
                type="button"
                style={{ ...CHIP, ...(scope === item.scope ? CHIP_ON : {}) }}
                onMouseDown={(event: { preventDefault?: () => void }) => event.preventDefault?.()}
                onClick={() => { setScope(item.scope); inputRef.current?.focus(); }}
              >{t(item.labelKey)}</button>
            ))}
            <label style={CHECK} title={t("se.favoritesHint")}>
              <input
                type="checkbox"
                checked={includeFavorites}
                onChange={(event: { target: { checked: boolean } }) => setIncludeFavorites(event.target.checked)}
                style={{ margin: 0 }}
              />
              {t("se.favorites")}
            </label>
          </div>
        ) : null}
        <div id="se-results" ref={bodyRef} style={BODY} role="listbox">
          {prefix === "?" ? help : null}
          {prefix !== "?" && prefix !== "p" && input === "" && recents.length > 0 ? (
            <div>
              <div style={GROUP}>{t("se.recent")}</div>
              {recents.map((entry) => (
                <div key={`recent:${entry.providerId}:${entry.id}`} style={ROW} onClick={() => openRecent(entry)}>
                  <span style={BADGE}>↺</span>
                  <span style={TITLE}>{entry.title}</span>
                  {entry.subtitle ? <span style={SUB}>{entry.subtitle}</span> : null}
                </div>
              ))}
            </div>
          ) : null}
          {prefix !== "?" ? groups.map((group) => (
            <div key={group.provider.id}>
              <div style={GROUP}>{group.provider.label}</div>
              {group.results.map((result) => {
                if (result.hint) {
                  return (
                    <div key={result.id} style={{ ...ROW, cursor: "default", color: "var(--text-dim,#999)" }}>
                      <span style={BADGE}>{result.badge ?? "!"}</span>
                      <span style={{ ...TITLE, maxWidth: "100%" }}>{result.title}</span>
                    </div>
                  );
                }
                const index = rows.findIndex((row) => row.result === result);
                return (
                  <div
                    key={result.id}
                    id={`se-row-${index}`}
                    role="option"
                    aria-selected={index === selected}
                    style={{ ...ROW, ...RESULT_ROW, ...(index === selected ? ROW_ON : {}) }}
                    onMouseEnter={() => setSelected(index)}
                    onClick={() => run({ provider: group.provider, result })}
                  >
                    {result.badge ? <span style={BADGE_TOP}>{result.badge}</span> : null}
                    <span style={result.multiline ? TITLE_MULTI : TITLE} title={result.title}>{result.title}</span>
                    {result.subtitle ? <span style={SUB_END}>{result.subtitle}</span> : null}
                  </div>
                );
              })}
            </div>
          )) : null}
          {prefix !== "?" && input === "" ? (
            <div style={SHEET_WRAP}>
              <div style={GROUP}>{t("se.sheet.title")}</div>
              <div style={SHEET}>
                {Object.values(sheetGroups).map((group) => (
                  <div key={group.title} style={SHEET_LINE}>
                    <span style={SHEET_GROUP}>{group.title}</span>
                    {group.items.map((item) => (
                      <span key={item.label} style={SHEET_ITEM}>
                        <span style={SHEET_KEYS}>
                          {item.keys.map((key, index) => (key ? <code key={`${key}:${index}`} style={KBD}>{key}</code> : null))}
                        </span>
                        <span style={SHEET_LABEL} title={item.label}>{item.label}</span>
                      </span>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {prefix !== "?" && !busy && groups.length === 0 && input !== "" ? <div style={MUTED}>{t("se.empty")}</div> : null}
        </div>
        <div style={FOOT}>{t("se.hint")}</div>
      </div>
    </div>
  );
}
