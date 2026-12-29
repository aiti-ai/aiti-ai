"use client";

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { ExtSlot } from "./ExtSlots.tsx";
import type { SelectorRowStar } from "./SelectorRow.tsx";
import { loadFoldedProviders, saveProviderFolded } from "@/lib/provider-folds.ts";
import { ChevronIcon } from "./SidebarIcons.tsx";

export interface ModelSelectorOption {
  provider: string;
  /** The provider's display name; falls back to `provider` in the group heading. */
  providerName?: string;
  modelId: string;
  name: string;
  /** Current availability (probed by the model-check extension / observed at runtime): ok/rl(429)/err/unprobed, plus "disabled" from ext catalogs (server marked it unavailable — quota/plan state). Display-only, except disabled which blocks selection. */
  status?: "ok" | "rl" | "err" | "unprobed" | "disabled";
  /** This provider is rate-limited as a whole (all its models currently 429) — group-header hint, no auto-disable */
  providerRL?: boolean;
  /** Right-aligned dim row text override (ext-agent catalogs, e.g. qoder billing "0.5x"); absent → provider id. */
  hint?: string;
  /** Free-form note on a combo provider/model; shown as the row suffix (takes precedence over hint). */
  note?: string;
  /** Locale-keyed pill tag from ext catalog metadata ("New" / "Free" / off-peak promo); rendered by the active locale. */
  badge?: { en: string; zh: string };
  /** Effective context window in tokens; rendered compactly (200K, 1M) on the row. */
  contextWindow?: number;
}

export interface ModelSelectorGroup {
  provider: string;
  providerName: string;
  options: ModelSelectorOption[];
}

/** Entry shape read from the model catalog (useSessionModels.modelList). */
export interface ModelCatalogEntryLike {
  id: string;
  name: string;
  provider: string;
  providerName?: string;
  avail?: ModelSelectorOption["status"];
  providerRL?: boolean;
  hint?: string;
  note?: string;
  disabled?: boolean;
  badge?: { en: string; zh: string };
  contextWindow?: number;
}

/** Catalog → ModelSelector rows (shared by the composer and the draft pad). */
export function modelSelectorOptionsFromCatalog(
  modelList: readonly ModelCatalogEntryLike[] | null | undefined,
  modelNames: Record<string, string> | null | undefined,
  fallbackProvider: string | null = "unknown",
): ModelSelectorOption[] {
  if (modelList && modelList.length > 0) {
    return modelList.map((m) => ({
      provider: m.provider,
      providerName: m.providerName,
      modelId: m.id,
      name: m.name,
      status: m.disabled ? "disabled" : m.avail,
      ...(m.providerRL ? { providerRL: true } : {}),
      ...(m.hint ? { hint: m.hint } : {}),
      ...(m.note ? { note: m.note } : {}),
      ...(m.badge ? { badge: m.badge } : {}),
      ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
    }));
  }
  return Object.entries(modelNames ?? {}).map(([modelId, name]) => ({
    provider: fallbackProvider ?? "unknown",
    modelId,
    name,
  }));
}

interface ModelSelectorProps {
  options: ModelSelectorOption[];
  value?: { provider: string; modelId: string } | null;
  onChange: (provider: string, modelId: string) => void;
  /** Live sessions can reapply saved metadata by choosing their current model again. */
  onReselect?: (provider: string, modelId: string) => void;
  onClear?: () => void;
  emptyLabel?: string;
  selectedLabel?: string;
  disabled?: boolean;
  busy?: boolean;
  /** Model switched mid-run but not yet in effect (takes effect next round) — shows the "next round" badge, does not lock the selector */
  pending?: boolean;
  isAutoSelection?: boolean;
  ariaLabel?: string;
  variant?: "toolbar" | "field";
  placement?: "up" | "auto";
  /** Hide the trigger button's leading icon (v4 16th review: save width in the narrow small-screen
      input bar / ⓘ sheet — the model name still truncates with
      ellipsis; the spinner still shows while busy switching, so in-progress feedback isn't lost). */
  hideIcon?: boolean;
  /** Manually refresh the model catalog (the "refresh model list" row in the dropdown header; not rendered when omitted — zero intrusion). */
  onRefresh?: () => void;
  /** Refresh in progress: the refresh row spins and is disabled, and the other options are disabled too to avoid mis-clicks. */
  refreshing?: boolean;
  /** The model new sessions start with; its row gets a filled star. */
  defaultValue?: { provider: string; modelId: string } | null;
  /** Active session id (model-selector footer actions bind to it when present). */
  sessionId?: string | null;
  /** Active backend type hint (session agent or new-session backend key) for footer actions. */
  backendType?: string | null;
  /** Reload the model catalog in place (footer actions, e.g. after changing per-model metadata). */
  onReloadModels?: () => void | Promise<void>;
  /** Shows a star on every row that saves it as the default. */
  onSetDefault?: (provider: string, modelId: string) => void;
  /** Every available model, once loaded; listed under "all". */
  allOptions?: ModelSelectorOption[] | null;
  /** Set only while `enabledModels` narrows `options`: shows pi's `/model` "scoped | all" row and loads `allOptions`. */
  onShowAll?: () => void;
  /** Open-state mirror (fires on every open/close). Mobile hosts pin the composer's expanded state while the fullscreen panel is up — see ChatInput mobileExpanded. */
  onOpenChange?: (open: boolean) => void;
  /** The current shortcut for this action, in `aria-keyshortcuts` syntax (from the registry). */
  ariaKeyShortcut?: string;
  /** The registry command whose live chord belongs in this trigger's tooltip
   *  (`data-aiti-shortkey`, filled by lib/ext/shortcut-hints.ts). */
  shortcutCommand?: string;
  /** Programmatic-open signal (monotonically increasing counter; absent = never triggered).
   *  Extensions ask the host ("pi-web.composer".get("openModelSelector")) to open this dropdown
   *  without a pointer press — e.g. the composer's command hints (type "model" → run the
   *  "select model" command). Opening keeps the pre-open focus target, so picking a model
   *  hands focus back to the composer through the existing restoreFocusAfterClose path. */
  openRequest?: number;
}

const MODEL_FILTER_THRESHOLD = 8;
export const RECENT_MODELS_KEY = "pi-web:recent-models";

// ── Panel geometry (fixed positioning baseline = layout viewport; key to coexisting with the
// mobile keyboard)──
// The mobile keyboard popping up/collapsing changes visualViewport and triggers the root height
// reflow of useViewportHeight (the composer moves with it); if the panel computed its geometry
// only once at open, it would be misplaced and resize erratically on later re-renders. So: while
// open, listen to viewport events to trigger re-renders; on every render re-measure the anchor
// and clamp the panel to the "visible area" (anchor hidden behind the keyboard → bottom edge
// pushed above the keyboard; space/caps computed from the visible height).
export interface PanelViewport {
  /** layout viewport height (the position:fixed baseline) */
  layoutHeight: number;
  /** Visible-area top/bottom edges (layout coordinates): compressed when the keyboard is up */
  visibleTop: number;
  visibleBottom: number;
}

/** Reads the current viewport snapshot (called during render) */
export function measurePanelViewport(): PanelViewport {
  const layoutHeight = window.innerHeight;
  const viewport = window.visualViewport;
  if (!viewport) return { layoutHeight, visibleTop: 0, visibleBottom: layoutHeight };
  return { layoutHeight, visibleTop: viewport.offsetTop, visibleBottom: viewport.offsetTop + viewport.height };
}

export interface PanelGeometry {
  openAbove: boolean;
  maxHeight: number;
  /** layout coordinates (either top or bottom) */
  top?: number;
  bottom?: number;
}

const PANEL_GAP = 6;
const PANEL_MIN_HEIGHT = 120;
const PANEL_MAX_HEIGHT_RATIO = 0.6;

/**
 * Computes panel geometry from the anchor rect + viewport snapshot (pure function; inputs/outputs
 * are all layout coordinates). Without the keyboard (visibleTop=0/visibleBottom=layoutHeight) it
 * matches the historical behavior of expanding above a fixed anchor; with the keyboard up, the
 * panel compresses into the visible area as a whole — no longer hidden behind the keyboard or
 * jumping across reflows.
 */
export function computePanelGeometry(
  anchor: { top: number; bottom: number },
  viewport: PanelViewport,
  placement: "up" | "auto",
): PanelGeometry {
  const visibleHeight = viewport.visibleBottom - viewport.visibleTop;
  const spaceAbove = anchor.top - viewport.visibleTop - PANEL_GAP;
  const spaceBelow = viewport.visibleBottom - anchor.bottom - PANEL_GAP;
  const openAbove = placement === "up" || spaceAbove > spaceBelow;
  if (openAbove) {
    // Desired bottom edge = a gap above the anchor; anchor hidden behind the keyboard (below the
    // visible bottom) → clamp to just above the visible bottom;
    // anchor scrolled out of the visible top (desired ≤ visibleTop) → the panel expands flush
    // with the bottom of the visible area.
    const desired = anchor.top - PANEL_GAP;
    const bottomEdge = desired <= viewport.visibleTop
      ? viewport.visibleBottom - PANEL_GAP
      : Math.min(desired, viewport.visibleBottom - PANEL_GAP);
    const maxHeight = Math.max(
      PANEL_MIN_HEIGHT,
      Math.min(bottomEdge - viewport.visibleTop - PANEL_GAP, visibleHeight * PANEL_MAX_HEIGHT_RATIO),
    );
    return { openAbove, maxHeight, bottom: viewport.layoutHeight - bottomEdge };
  }
  const desired = anchor.bottom + PANEL_GAP;
  const topEdge = desired >= viewport.visibleBottom
    ? viewport.visibleTop + PANEL_GAP
    : Math.max(desired, viewport.visibleTop + PANEL_GAP);
  const maxHeight = Math.max(
    PANEL_MIN_HEIGHT,
    Math.min(viewport.visibleBottom - PANEL_GAP - topEdge, visibleHeight * PANEL_MAX_HEIGHT_RATIO),
  );
  return { openAbove, maxHeight, top: topEdge };
}
export const RECENT_MODELS_LIMIT = 8;

export interface RecentModelEntry {
  provider: string;
  modelId: string;
  at: number;
}

/** Reads recently used models (persisted in localStorage; corrupt/invalid entries silently ignored) */
export function readRecentModels(): RecentModelEntry[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_MODELS_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is RecentModelEntry =>
      !!entry && typeof entry === "object"
      && typeof (entry as RecentModelEntry).provider === "string"
      && typeof (entry as RecentModelEntry).modelId === "string"
    );
  } catch {
    return [];
  }
}

/** Records one model use: move-to-front + dedupe + truncate (LRU) */
export function rememberRecentModel(provider: string, modelId: string) {
  try {
    const rest = readRecentModels().filter((entry) => entry.provider !== provider || entry.modelId !== modelId);
    window.localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(
      [{ provider, modelId, at: Date.now() }, ...rest].slice(0, RECENT_MODELS_LIMIT),
    ));
  } catch {
    /* localStorage unavailable (private mode etc.) → silently degrade to no recents */
  }
}

/**
 * Recents → panel section entries: only when the panel is open and not filtering; ordered by
 * recorded time desc; only models still available are kept (deleted/removed ones disappear
 * automatically); deduped; truncated to RECENT_MODELS_LIMIT.
 * provider/modelId are joined field-wise as the Map key, never split — model ids containing "/"
 * are safe.
 */
export function pickRecentOptions(
  recentList: RecentModelEntry[],
  sortedOptions: ModelSelectorOption[],
  opts: { open: boolean; filter: string },
): ModelSelectorOption[] {
  if (!opts.open || opts.filter.trim()) return [];
  const byKey = new Map(sortedOptions.map((option) => [`${option.provider}/${option.modelId}`, option] as const));
  const picked: ModelSelectorOption[] = [];
  for (const entry of recentList) {
    if (picked.length >= RECENT_MODELS_LIMIT) break;
    const option = byKey.get(`${entry.provider}/${entry.modelId}`);
    if (option && !picked.includes(option)) picked.push(option);
  }
  return picked;
}


/** Every word has to match, in any order, as in pi's /model: "relay glm" finds one provider's GLM. */
export function filterModelOptions(options: ModelSelectorOption[], query: string): ModelSelectorOption[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return options;

  // provider participates in matching: the provider suffix is shown inline, so searching a provider name should hit its models
  return options.filter((option) => {
    const text = `${option.name} ${option.providerName ?? ""} ${option.modelId} ${option.provider}/${option.modelId}`.toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/**
 * A keyboard-navigable row of the selector panel, in visual order: the "default/clear" row first,
 * then the recents section, then the grouped list. Group headers and the refresh row are not
 * navigable (not selectable); refreshing rows stay listed but activation is guarded in the caller.
 */
export type SelectorNavRow =
  | { kind: "clear" }
  | { kind: "option"; section: "recent" | "main"; option: ModelSelectorOption };

/** Stable identity of a nav row across renders (provider/modelId joined field-wise, never split). */
export function selectorRowKey(row: SelectorNavRow): string {
  return row.kind === "clear"
    ? "clear"
    : `${row.section}:${row.option.provider}:${row.option.modelId}`;
}

/**
 * Flattens the panel's selectable rows for keyboard navigation (ArrowUp/ArrowDown + Enter on the
 * filter input). Order matches the rendered panel: clear row, recents, grouped options.
 */
export function buildSelectorNavRows(opts: {
  hasClear: boolean;
  recentOptions: ModelSelectorOption[];
  mainOptions: ModelSelectorOption[];
}): SelectorNavRow[] {
  const rows: SelectorNavRow[] = [];
  if (opts.hasClear) rows.push({ kind: "clear" });
  for (const option of opts.recentOptions) rows.push({ kind: "option", section: "recent", option });
  for (const option of opts.mainOptions) rows.push({ kind: "option", section: "main", option });
  return rows;
}

/**
 * Dim suffix text for a recents-section row. The recents section has no provider group header,
 * so when a catalog/price hint is present ("$0.6/$2.2 per M", ext-agent billing "0.5x") the
 * provider display name must ride along after it — a price-only suffix hides which provider the
 * model came from and same-named models become indistinguishable. No hint → provider, the same
 * fallback the grouped rows use (whose group header already names the provider, so their hint
 * stays bare).
 */
export function recentRowHint(option: ModelSelectorOption): string {
  const provider = option.providerName?.trim() || option.provider;
  const suffix = option.note || option.hint;
  return suffix ? `${suffix} · ${provider}` : provider;
}

/** Groups in first-appearance order; never re-sorts, so a models.json provider keeps its file's order (#783). */
export function groupModelOptions(options: ModelSelectorOption[]): ModelSelectorGroup[] {
  const groups: ModelSelectorGroup[] = [];
  for (const option of options) {
    const existing = groups.find((group) => group.provider === option.provider);
    if (existing) {
      existing.options.push(option);
      if (existing.providerName === existing.provider && option.providerName?.trim()) {
        existing.providerName = option.providerName.trim();
      }
    } else {
      groups.push({
        provider: option.provider,
        providerName: option.providerName?.trim() || option.provider,
        options: [option],
      });
    }
  }
  return groups;
}

/**
 * A picked row closes the menu. Another model, or any pick while the current one was chosen
 * automatically, changes the model; the current model again is reapplied where the owner can.
 */
export function chooseModelOption(
  option: ModelSelectorOption,
  selector: Pick<ModelSelectorProps, "value" | "isAutoSelection" | "onChange" | "onReselect"> & {
    setOpen: (open: boolean) => void;
    setFilter: (filter: string) => void;
  },
): void {
  const { value, isAutoSelection, setOpen, setFilter, onChange, onReselect } = selector;
  const active = option.modelId === value?.modelId && option.provider === value?.provider;
  setOpen(false);
  setFilter("");
  if (!active || isAutoSelection) onChange(option.provider, option.modelId);
  else onReselect?.(option.provider, option.modelId);
}

export function ModelSelector({
  options,
  value,
  onChange,
  onReselect,
  onClear,
  emptyLabel,
  selectedLabel,
  disabled = false,
  busy = false,
  pending = false,
  isAutoSelection = false,
  ariaLabel,
  ariaKeyShortcut,
  shortcutCommand,
  variant = "toolbar",
  placement = "up",
  hideIcon = false,
  onRefresh,
  refreshing = false,
  defaultValue,
  sessionId,
  backendType,
  onReloadModels,
  onSetDefault,
  allOptions,
  onShowAll,
  onOpenChange,
  openRequest,
}: ModelSelectorProps) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollListRef = useRef<HTMLDivElement>(null);
  // While the open-time targeting settles (pre-highlight + the 1/3 aim below, including the
  // recents second pass), the nearest-scroll effect must stay out of the way: it runs with the
  // stale highlight of the previous render and its minimal "nearest" scroll would drag the view
  // back to the grouped-list row / pin the recents row to the top edge, fighting the aim
  // (observed as the header scrolled off and the row flush at the top). Cleared by the first
  // user-driven highlight move (arrows, filter typing, Home/End, scope switch).
  const suppressNearestScrollRef = useRef(false);
  const [open, setOpen] = useState(false);
  // Viewport change counter while the panel is open: only triggers re-renders; geometry is recomputed from live values at render time (see the effect below)
  const [viewportTick, setViewportTick] = useState(0);
  const [filter, setFilter] = useState("");
  // Keyboard navigation highlight index over navRows (-1 = none). Set on open (pre-highlight the
  // active model), reset while filtering (first hit), moved with ArrowUp/ArrowDown on the filter input.
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const panelId = useId();
  const [recentList, setRecentList] = useState<RecentModelEntry[]>([]);
  // pi's /model starts on the scope; Tab on the filter or a tap switches (upstream #1503).
  const [showAll, setShowAll] = useState(false);
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const listRef = useRef<HTMLDivElement>(null);
  // The room taken at the last fold, kept until the panel closes: a shorter list would move
  // the clicked heading from under the pointer and put a model's row there.
  const [heldSize, setHeldSize] = useState<{ width: number; height: number } | null>(null);
  const locked = disabled || busy;
  const listed = showAll ? allOptions : options;
  // Options arrive in pi's /model order (orderSelectorModels() upstream, lib/model-scope.ts);
  // never re-sort them here (#783) — a models.json provider loses the order its file gives.
  const filteredOptions = filterModelOptions(listed ?? [], filter);
  const showFilter = Boolean(onShowAll) || options.length > MODEL_FILTER_THRESHOLD;
  const isListed = (list: ModelSelectorOption[] | null | undefined, ref: { provider: string; modelId: string }) => (
    list?.find((option) => option.modelId === ref.modelId && option.provider === ref.provider)
  );

  // Focus hand-back on close. The panel holds focus while open (filter input / an option row), and
  // React unmounts that focused node on close → focus falls to <body>, so after picking a model
  // the composer needs an extra click before typing. Record the element that had focus *before*
  // the trigger was pressed (pointerdown arrives ahead of the browser's focus move) and hand
  // focus back on deliberate closes (pick / save default / clear / Esc). Outside clicks are
  // excluded: there the user is already reaching for another element and must not be yanked back.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const rememberFocusBeforeOpen = () => {
    const active = document.activeElement;
    // Focus already inside the selector (repeat click on the trigger, focus on the panel) → no
    // record: closing then falls back to the trigger button, the nearest sensible target.
    returnFocusRef.current = active instanceof HTMLElement
      && active !== document.body
      && !rootRef.current?.contains(active)
      ? active
      : null;
  };
  const restoreFocusAfterClose = () => {
    const recorded = returnFocusRef.current;
    returnFocusRef.current = null;
    const target = recorded?.isConnected ? recorded : buttonRef.current;
    if (!target || target.isConnected === false) return;
    // After the panel's DOM unmounts (the focused filter row is gone by then). preventScroll: a
    // hand-back must never scroll the page out from under the user.
    requestAnimationFrame(() => {
      if (target.isConnected) target.focus({ preventScroll: true });
    });
  };

  const switchScope = () => {
    if (!showAll) onShowAll?.();
    setHeldSize(null);
    setShowAll(!showAll);
    suppressNearestScrollRef.current = false; // user-driven
    setHighlightIndex(-1);
  };

  // Programmatic open (openRequest signal): the composer's command hints (type "model" → run the
  // "select model" command) ask the host to open this dropdown without a pointer press. The ref
  // starts undefined so an instance mounted *after* the request (mobile expanded state renders it
  // on demand) still consumes the current value; later increments are consumed once each. `locked`
  // (disabled/busy) and an already-open panel are honored: a hint must not bypass the trigger's own
  // refusal to open, and a repeat click must not re-record the focus target from inside the panel.
  const lastOpenRequestRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (openRequest === undefined || openRequest <= 0) return;
    if (lastOpenRequestRef.current === openRequest) return;
    lastOpenRequestRef.current = openRequest;
    if (open || locked) return;
    rememberFocusBeforeOpen();
    setOpen(true);
  }, [openRequest, locked, open]);

  // Re-read recents each time the panel opens (other windows / other ModelSelector instances may have updated them)
  useEffect(() => {
    if (open) setRecentList(readRecentModels());
  }, [open]);

  // Open-state mirror. Ref-wrapped: hosts may pass inline closures; the effect must
  // only fire on real open/close transitions, not on callback identity changes.
  // The cleanup releases the pin if the component unmounts while the panel is up
  // (host-side conditional rendering) — otherwise the host state would stay stuck at open.
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(open);
    return () => { onOpenChangeRef.current?.(false); };
  }, [open]);

  // Track the visible viewport while the panel is open: the mobile keyboard popping up/collapsing
  // (visualViewport resize/scroll + focus changes) compresses the visible area and triggers the
  // root height reflow; re-renders merged via rAF → the panel re-anchors in real time.
  useEffect(() => {
    if (!open) return;
    let frameId: number | null = null;
    const schedule = () => {
      if (frameId !== null) return;
      frameId = requestAnimationFrame(() => {
        frameId = null;
        setViewportTick((tick) => tick + 1);
      });
    };
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("focusin", schedule);
    window.addEventListener("focusout", schedule);
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("focusin", schedule);
      window.removeEventListener("focusout", schedule);
    };
  }, [open]);

  // Recents → ordered by use time desc, keeping only models still available (deleted/removed ones disappear automatically)
  const recentOptions = useMemo(
    () => pickRecentOptions(recentList, options, { open, filter }),
    [open, filter, options, recentList],
  );
  // The recents section is an accelerator, not a removal: every model also stays listed under
  // its provider group (2026-11-21 user request, reversing the 2026-09-14 dedup — users browse
  // by provider and must always find the model there). While filtering recentOptions=[] anyway.
  const modelsByProvider = groupModelOptions(filteredOptions);
  // The filter looks inside folded providers too, and a lone provider has no heading to unfold it with.
  const foldable = modelsByProvider.length > 1 && !filter.trim();
  const isFolded = (provider: string) => foldable && folded.has(provider);
  const toggleProvider = (provider: string) => {
    const list = listRef.current;
    if (list) setHeldSize({ width: list.offsetWidth, height: list.scrollTop + list.clientHeight });
    const next = new Set(folded);
    if (!next.delete(provider)) next.add(provider);
    setFolded(next);
    saveProviderFolded("selector", provider, next.has(provider));
  };

  // Keyboard navigation rows: selectable rows in visual order (clear / recents / grouped list).
  // Group headers and the refresh row are not navigable; activation is guarded in activateNavRow.
  const hasClearRow = Boolean(onClear) && !filter.trim();
  const navRows = useMemo(
    () => buildSelectorNavRows({ hasClear: hasClearRow, recentOptions, mainOptions: filteredOptions }),
    [hasClearRow, recentOptions, filteredOptions],
  );
  const navIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    navRows.forEach((row, index) => map.set(selectorRowKey(row), index));
    return map;
  }, [navRows]);
  const activeHighlight = highlightIndex >= 0 && navRows.length > 0
    ? Math.min(highlightIndex, navRows.length - 1)
    : -1;
  const rowDomId = (key: string) => {
    const index = navIndexByKey.get(key);
    return index === undefined ? undefined : `${panelId}-row-${index}`;
  };
  const moveHighlight = (delta: number) => {
    suppressNearestScrollRef.current = false; // user-driven move: nearest scrolling is wanted again
    setHighlightIndex((current) => {
      const max = navRows.length - 1;
      if (max < 0) return -1;
      // Disabled rows stay visible but are not activatable — arrow navigation walks past them
      // (no wrap; the array bounds are the stops). All-disabled list → highlight stays put.
      const eligible = (idx: number) => {
        const row = navRows[idx];
        return row.kind === "clear" || row.option.status !== "disabled";
      };
      let next = current < 0 ? (delta > 0 ? 0 : max) : current + delta;
      next = Math.max(0, Math.min(max, next));
      while (next >= 0 && next <= max && !eligible(next)) next += delta > 0 ? 1 : -1;
      return next >= 0 && next <= max ? next : current;
    });
  };

  // Keyboard nav: on open, pre-highlight the active model's row (native select behavior); on close,
  // clear. Depends on [open, recentList] only, on purpose: the recents reload above also fires on
  // open, so the second pass sees the final rows; filtering/scope switches reset the highlight at
  // their own call sites (onChange / switchScope).
  useEffect(() => {
    if (!open || !value) { setHighlightIndex(-1); return; }
    // First nav-row occurrence: the recents row when the model is in recents (user decision
    // 2026-12 — the recents entry is the target, not its grouped-list twin). The scroll is owned
    // by the aim effect below; suppress nearest scrolling until a user-driven move.
    suppressNearestScrollRef.current = true;
    const index = navRows.findIndex((row) => row.kind === "option"
      && row.option.provider === value.provider && row.option.modelId === value.modelId);
    setHighlightIndex(index >= 0 ? index : -1);
  }, [open, recentList]); // eslint-disable-line react-hooks/exhaustive-deps -- [open, recentList] only, on purpose: the recents reload above also fires on open, so the second pass sees the final rows; filtering/scope switches reset the highlight at their own call sites

  // Open-time positioning of the pre-highlighted (current) row: aim it at ~1/3 of the list height
  // from the top — "middle-upper", so the rows above it stay in view. scrollIntoView's "nearest"
  // pins the row to the top edge, which reads as "this is the first row" and hides that more
  // models exist above it (2026-12 user feedback). Targets the FIRST nav-row occurrence (the
  // recents row when the model is in recents — user decision 2026-12) and always computes the
  // aim with no visibility short-circuit: rows near the scroll origin (early recents entries)
  // have no room and clamp to scrollTop 0 — the natural top view, accepted by the user; deeper
  // rows land exactly at 1/3. Absolute (not incremental) computation, so the recents second pass
  // simply re-aims at the final row position.
  useEffect(() => {
    if (!open || !value) return;
    const index = navRows.findIndex((row) => row.kind === "option"
      && row.option.provider === value.provider && row.option.modelId === value.modelId);
    const row = navRows[index];
    if (!row) return;
    const list = scrollListRef.current;
    const rowId = rowDomId(selectorRowKey(row));
    const rowEl = rowId === undefined ? null : document.getElementById(rowId);
    if (!list || !rowEl) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const desired = list.scrollTop + (rowRect.top - listRect.top) - listRect.height / 3;
    list.scrollTop = Math.max(0, Math.min(desired, list.scrollHeight - list.clientHeight));
  }, [open, recentList]); // eslint-disable-line react-hooks/exhaustive-deps -- same targeting pass as the pre-highlight effect above

  // Keep the newly highlighted row visible while the highlight moves (ArrowUp/ArrowDown on the
  // filter input, filter hits): minimal "nearest" scrolling, the same behavior the per-row
  // scrollIntoView this replaces provided. The open-time positioning above owns the first aim.
  useEffect(() => {
    if (!open || activeHighlight < 0) return;
    if (suppressNearestScrollRef.current) return; // open-time settling: the aim effect owns the scroll
    const row = navRows[activeHighlight];
    if (!row) return;
    const list = scrollListRef.current;
    const rowIndex = navIndexByKey.get(selectorRowKey(row));
    const rowEl = rowIndex === undefined ? null : document.getElementById(`${panelId}-row-${rowIndex}`);
    if (!list || !rowEl) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    if (rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom) return; // fully visible
    list.scrollTop += rowRect.top < listRect.top
      ? rowRect.top - listRect.top
      : rowRect.bottom - listRect.bottom;
  }, [open, activeHighlight, navRows, navIndexByKey, panelId]);

  const currentName = selectedLabel ?? (value
    ? (isListed(options, value) ?? isListed(allOptions, value))?.name ?? value.modelId
    : emptyLabel ?? (options.length > 0 ? t("chat.selectModel") : t("chat.noModels")));

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        rootRef.current && !rootRef.current.contains(event.target as Node)
        && panelRef.current && !panelRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
        setFilter("");
        // Deliberate outside click → no focus hand-back (the user is already aiming elsewhere).
        returnFocusRef.current = null;
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  // [fork] upstream's keyboard-follow remeasure (setAnchorRect effect) is not ported:
  // the fullscreen panel re-measures via viewportTick + computePanelGeometry on every
  // render and does not anchor to the trigger rect.

  useEffect(() => {
    if (!locked) return;
    setOpen(false);
    setFilter("");
  }, [locked]);

  const buttonStyle: CSSProperties = variant === "field"
    ? {
        display: "flex",
        alignItems: "center",
        gap: 7,
        width: "100%",
        minWidth: 0,
        height: 34,
        padding: "0 9px",
        overflow: "hidden",
        border: "1px solid var(--border)",
        borderRadius: 5,
        background: locked ? "var(--bg-panel)" : "var(--bg)",
        color: locked ? "var(--text-dim)" : "var(--text)",
        cursor: locked ? "default" : "pointer",
        fontSize: 12,
        textAlign: "left",
      }
    : {
        display: "flex",
        alignItems: "center",
        justifyContent: isMobile ? "flex-start" : undefined,
        gap: 5,
        width: isMobile ? "100%" : undefined,
        // Never wider than the slot it was given: the toolbar row lets the model
        // trigger shrink (and the name ellipsize) before the row overflows.
        maxWidth: "100%",
        minWidth: 0,
        // As tall as ChatInput's other controls: 44px on a phone, the compact 28px row on desktop.
        height: isMobile ? 44 : 28,
        padding: isMobile ? "8px 10px" : "0 5px",
        overflow: "hidden",
        border: "none",
        borderRadius: 9,
        background: open ? "var(--bg-hover)" : "none",
        color: "var(--text-muted)",
        cursor: locked ? "not-allowed" : "pointer",
        fontSize: 12,
        opacity: locked ? 0.5 : 1,
      };

  const choose = (option: ModelSelectorOption) => {
    if (refreshing) return; // no selection while refreshing (the button layer is also disabled; this guards keyboard/double-click)
    if (option.status === "disabled") return; // server-disabled ext model: greyed row, Enter/keyboard/aria-disabled button all land here — selection would be rejected by the backend
    rememberRecentModel(option.provider, option.modelId);
    chooseModelOption(option, { value, isAutoSelection, setOpen, setFilter, onChange, onReselect });
    restoreFocusAfterClose();
  };

  const saveDefault = (option: ModelSelectorOption) => {
    setOpen(false);
    setFilter("");
    restoreFocusAfterClose();
    onSetDefault?.(option.provider, option.modelId);
  };

  // Enter on the filter input activates the highlighted nav row (clear row or a model option).
  const activateNavRow = (row: SelectorNavRow) => {
    if (row.kind === "clear") {
      if (refreshing) return; // same guard as the clear row's click handler
      setOpen(false);
      setFilter("");
      restoreFocusAfterClose();
      onClear?.(); // clear rows only exist when onClear is set (hasClearRow), ? is for the type checker
      return;
    }
    choose(row.option);
  };

  // Upstream (#930/#1125): the default model's row carries a static star, other rows offer a
  // hover-revealed "save as default" star (rendered by ModelOptionButton, SelectorRow's contract).
  const starFor = (option: ModelSelectorOption): SelectorRowStar | undefined => onSetDefault
    ? {
        isDefault: option.modelId === defaultValue?.modelId && option.provider === defaultValue?.provider,
        saveLabel: t("chat.saveDefaultModel"),
        defaultLabel: t("chat.defaultModel"),
        onSave: () => saveDefault(option),
      }
    : undefined;

  return (
    <div
      ref={rootRef}
      className={`model-selector is-${variant}${locked ? " is-disabled" : ""}`}
      style={{ position: "relative", width: variant === "field" || isMobile ? "100%" : undefined, minWidth: 0, flex: variant === "toolbar" ? (isMobile ? "1 1 auto" : "0 1 auto") : undefined }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setFilter("");
        setOpen(false);
        restoreFocusAfterClose();
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-keyshortcuts={ariaKeyShortcut}
        data-aiti-shortkey={shortcutCommand}
        aria-expanded={open}
        aria-busy={busy || undefined}
        disabled={locked}
        title={busy ? t("chat.switchingModel") : locked ? currentName : options.length > 0 || onClear ? t("chat.changeModel") : t("chat.noAvailableModels")}
        style={buttonStyle}
        // Recorded ahead of the browser's focus move (pointerdown → mousedown → focus), so the
        // element the user was in before opening is what we hand focus back to on close.
        onPointerDown={rememberFocusBeforeOpen}
        onClick={() => {
          if (!open) {
            // The current model shows, whatever is folded.
            const next = loadFoldedProviders("selector");
            if (value) next.delete(value.provider);
            setFolded(next);
            setHeldSize(null);
          }
          setOpen((current) => {
            if (current) setFilter("");
            else setShowAll(false);
            return !current;
          });
        }}
        onMouseEnter={(event) => {
          if (locked) return;
          event.currentTarget.style.background = "var(--bg-hover)";
          event.currentTarget.style.color = "var(--text)";
        }}
        onMouseLeave={(event) => {
          if (locked) {
            event.currentTarget.style.background = variant === "field" ? "var(--bg-panel)" : "none";
            event.currentTarget.style.color = variant === "field" ? "var(--text-dim)" : "var(--text-muted)";
            return;
          }
          event.currentTarget.style.background = open ? "var(--bg-hover)" : variant === "field" ? "var(--bg)" : "none";
          event.currentTarget.style.color = variant === "field" ? "var(--text)" : "var(--text-muted)";
        }}
      >
        {busy ? (
          <svg className="animate-spin motion-reduce:animate-none" width={variant === "toolbar" ? 15 : 11} height={variant === "toolbar" ? 15 : 11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" style={{ flexShrink: 0 }} aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          </svg>
        ) : hideIcon ? null : (
          <svg width={variant === "toolbar" ? 15 : 11} height={variant === "toolbar" ? 15 : 11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
            <rect x="4" y="4" width="16" height="16" rx="2" />
            <rect x="9" y="9" width="6" height="6" />
            <line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" />
            <line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" />
            <line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" />
            <line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" />
          </svg>
        )}
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{currentName}</span>
        {pending && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0, marginLeft: 4, fontSize: 10, color: "var(--warning)", whiteSpace: "nowrap", fontWeight: 600 }}>
            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
            {t("chat.modelSwitchPendingBadge")}
          </span>
        )}
        {variant === "field" && (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)" }}>
            <polyline points="6 9 12 15 18 9" />
          </svg>
        )}
      </button>

      {open && (() => {
        void viewportTick; // viewport changes → the effect above triggers the re-render; re-measure anchor/viewport here on every render
        const anchor = buttonRef.current?.getBoundingClientRect();
        if (!anchor) return null;
        // v4 7th review (user decision): the small-screen model panel goes fullscreen full-height —
        // an anchored popup squashed by maxHeight is unusable on small screens;
        // desktop (!isMobile) keeps the original anchored geometry unchanged.
        // (Upstream #1294's keyboard-avoidance geometry not ported: it targets the anchored
        // popup; the fullscreen panel does not anchor to the trigger.)
        const geometry = computePanelGeometry(anchor, measurePanelViewport(), placement);
        const horizontalPosition: CSSProperties = { left: anchor.left, width: "max-content", minWidth: Math.max(anchor.width, heldSize?.width ?? 0), maxWidth: Math.max(anchor.width, (window.visualViewport?.width ?? window.innerWidth) - anchor.left - 8) };

        return (
          <div
            ref={panelRef}
            id={panelId}
            role="listbox"
            className={geometry.openAbove ? "motion-open-up" : "motion-open-down"}
            aria-label={ariaLabel}
            data-input-overlay="1"
            style={isMobile ? {
              position: "fixed",
              inset: 0,
              zIndex: 500,
              display: "flex",
              flexDirection: "column",
              background: "var(--bg)",
              overflow: "hidden",
            } : {
              position: "fixed",
              ...(geometry.top !== undefined ? { top: geometry.top } : { bottom: geometry.bottom }),
              ...horizontalPosition,
              zIndex: 500,
              display: "flex",
              flexDirection: "column",
              maxHeight: geometry.maxHeight,
              overflow: "hidden",
              border: "1px solid var(--border)",
              borderRadius: 8,
              background: "var(--bg)",
              boxShadow: geometry.openAbove ? "0 -4px 16px rgba(0,0,0,0.10)" : "0 4px 16px rgba(0,0,0,0.10)",
            }}
          >
            {isMobile && (
              <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
                <span style={{ fontWeight: 600, fontSize: 13.5 }}>{ariaLabel ?? t("chat.sheetModel")}</span>
                <button
                  type="button"
                  aria-label={t("chat.collapseControls")}
                  onClick={() => setOpen(false)}
                  style={{ marginLeft: "auto", width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", background: "none", border: "none", borderRadius: 8, color: "var(--text-muted)", cursor: "pointer", fontSize: 15, lineHeight: 1 }}
                >
                  ✕
                </button>
              </div>
            )}
            {onShowAll && (
              <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "6px 8px 0", fontSize: 11 }}>
                {[false, true].map((all) => (
                  <button
                    key={String(all)}
                    type="button"
                    aria-pressed={showAll === all}
                    onClick={() => { if (showAll !== all) switchScope(); }}
                    style={{
                      padding: "2px 7px",
                      border: "1px solid",
                      borderColor: showAll === all ? "var(--border)" : "transparent",
                      borderRadius: 4,
                      background: showAll === all ? "var(--bg-hover)" : "none",
                      color: showAll === all ? "var(--text)" : "var(--text-muted)",
                      cursor: "pointer",
                      fontSize: 11,
                    }}
                  >
                    {t(all ? "chat.modelScopeAll" : "chat.modelScopeScoped")}
                  </button>
                ))}
                {!isMobile && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10 }}>Tab</span>}
              </div>
            )}
            {showFilter && (
              <div style={{ flexShrink: 0, padding: "6px 8px", borderBottom: "1px solid var(--border)" }}>
                <input
                  value={filter}
                  onChange={(event) => {
                    setFilter(event.target.value);
                    // Filtering → pre-highlight the first hit so Enter picks it directly; clearing → none.
                    suppressNearestScrollRef.current = false; // user-driven: keep the hit visible
                    setHighlightIndex(event.target.value.trim() ? 0 : -1);
                  }}
                  onKeyDown={(event) => {
                    // Tab stays reserved for the scoped/all scope switch (upstream #1503).
                    if (onShowAll && event.key === "Tab") {
                      event.preventDefault();
                      switchScope();
                      return;
                    }
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                      event.preventDefault();
                      moveHighlight(event.key === "ArrowDown" ? 1 : -1);
                      return;
                    }
                    if (event.key === "Home" || event.key === "End") {
                      if (navRows.length === 0) return;
                      event.preventDefault();
                      suppressNearestScrollRef.current = false; // user-driven
                      setHighlightIndex(event.key === "Home" ? 0 : navRows.length - 1);
                      return;
                    }
                    if (event.key === "Enter") {
                      if (navRows.length === 0) return;
                      event.preventDefault();
                      activateNavRow(navRows[activeHighlight >= 0 ? activeHighlight : 0]);
                    }
                  }}
                  placeholder={t("chat.filterModels")}
                  aria-label={t("chat.filterModels")}
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={panelId}
                  aria-autocomplete="list"
                  aria-activedescendant={activeHighlight >= 0 ? `${panelId}-row-${activeHighlight}` : undefined}
                  // No auto-focus on mobile: auto-focus immediately pops the keyboard, compressing
                  // the visible area and squeezing the just-opened list into a sliver; let the user
                  // browse first — the keyboard pops when they tap the filter box (the geometry
                  // tracking catches it)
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
            )}
            <div ref={(el) => { scrollListRef.current = el; listRef.current = el; }} style={{ minHeight: 0, overflowY: "auto", ...(isMobile ? { flex: 1 } : null) }}>
              <div style={{ minHeight: foldable ? heldSize?.height : undefined }}>
              {onRefresh && (
                <ModelRefreshRow
                  refreshing={refreshing}
                  label={t("chat.refreshModels")}
                  refreshingLabel={t("chat.refreshingModels")}
                  onClick={onRefresh}
                />
              )}
              {onClear && !filter.trim() && (
                <ModelOptionButton
                  id={rowDomId("clear")}
                  highlighted={navIndexByKey.get("clear") === activeHighlight}
                  active={!value}
                  label={emptyLabel ?? "Default"}
                  disabled={refreshing}
                  gutter={Boolean(onSetDefault)}
                  onClick={() => {
                  if (refreshing) return;
                  setOpen(false);
                  setFilter("");
                  restoreFocusAfterClose();
                  onClear();
                }} />
              )}
              {recentOptions.length > 0 && (
                <div key="recent">
                  <div style={{ padding: "6px 12px 4px", borderTop: onClear ? "1px solid var(--border)" : "none", color: "var(--text-dim)", fontSize: 10, fontWeight: 600, letterSpacing: 0, textTransform: "uppercase", display: "flex", alignItems: "center", gap: 5 }}>
                    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
                    {t("chat.recentModels")}
                  </div>
                  {recentOptions.map((option) => (
                    <ModelOptionButton
                      key={`recent:${option.provider}:${option.modelId}`}
                      id={rowDomId(`recent:${option.provider}:${option.modelId}`)}
                      highlighted={navIndexByKey.get(`recent:${option.provider}:${option.modelId}`) === activeHighlight}
                      active={option.modelId === value?.modelId && option.provider === value?.provider}
                      label={option.name}
                      // Catalog/price hint composed with the provider (no group header here);
                      // provider-only fallback keeps cross-provider same-named recents identifiable.
                      hint={recentRowHint(option)}
                      contextWindow={option.contextWindow}
                      status={option.status}
                      badge={option.badge}
                      disabled={refreshing}
                      gutter={Boolean(onSetDefault)}
                      star={starFor(option)}
                      onClick={() => choose(option)}
                    />
                  ))}
                </div>
              )}
              {filteredOptions.length === 0 ? (
                <div style={{ padding: "8px 12px", color: "var(--text-dim)", fontSize: 12, whiteSpace: "nowrap" }}>
                  {!listed ? t("agents.modelsLoading") : filter.trim() ? t("chat.noMatchingModels") : t("chat.noAvailableModels")}
                </div>
              ) : modelsByProvider.map((group, index) => (
                <div key={group.provider}>
                  {modelsByProvider.length > 1 && (
                    <button
                      type="button"
                      className="model-selector-provider"
                      aria-expanded={!isFolded(group.provider)}
                      disabled={!foldable}
                      title={group.providerName === group.provider ? undefined : group.provider}
                      onClick={() => toggleProvider(group.provider)}
                      style={{ borderTop: index > 0 || onClear || recentOptions.length > 0 ? "1px solid var(--border)" : "none" }}
                    >
                      {/* In the column of the rows' check mark. */}
                      <ChevronIcon size={10} strokeWidth={3} className={`session-tree-chevron${isFolded(group.provider) ? "" : " is-open"}`} />
                      <span className="model-selector-provider-name">{group.providerName}</span>
                      {group.options.some((o) => o.providerRL) && (
                        <span style={{ color: "#d97706", fontSize: 9, fontWeight: 700, textTransform: "none", letterSpacing: 0, padding: "0 6px", borderRadius: 999, border: "1px solid rgba(245,158,11,.55)", background: "rgba(245,158,11,.12)", whiteSpace: "nowrap" }} title={t("modelSel.providerRLTitle")}>{t("modelSel.providerRLBadge")}</span>
                      )}
                      {isFolded(group.provider) && <span className="model-selector-provider-count">{group.options.length}</span>}
                    </button>
                  )}
                  {!isFolded(group.provider) && group.options.map((option) => (
                    <ModelOptionButton
                      key={`${option.provider}:${option.modelId}`}
                      id={rowDomId(`main:${option.provider}:${option.modelId}`)}
                      highlighted={navIndexByKey.get(`main:${option.provider}:${option.modelId}`) === activeHighlight}
                      active={option.modelId === value?.modelId && option.provider === value?.provider}
                      label={option.name}
                      hint={option.hint ?? option.provider}
                      note={option.note}
                      contextWindow={option.contextWindow}
                      status={option.status}
                      badge={option.badge}
                      disabled={refreshing}
                      gutter={Boolean(onSetDefault)}
                      // The default is saved only from the scope: PUT /api/models/default refuses others.
                      star={onSetDefault && (!showAll || isListed(options, option)) ? starFor(option) : undefined}
                      onClick={() => choose(option)}
                    />
                  ))}
                </div>
              ))}
              </div>
            </div>
            {/* Dropdown footer action area (the model-wizard extension's "manage models" entry):
                the management UI lives entirely on the extension side — zero render, zero regression
                when unregistered; the core only hands over the collapse callback (collapse the
                dropdown before opening the wizard float).
                Positioned after the scroll list closes = a panel-level fixed bottom row that does
                not scroll with the list. */}
            <ExtSlot
              name="modelSelectorFooter"
              extra={{
                onClose: () => { setOpen(false); setFilter(""); },
                sessionId: sessionId ?? null,
                backendType: backendType ?? null,
                model: value ?? null,
                options,
                reloadModels: onReloadModels,
              }}
            />
          </div>
        );
      })()}
    </div>
  );
}

export function formatContextWindow(n: number | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "";
  if (n >= 1e6) return (n % 1e6 ? (n / 1e6).toFixed(1) : String(n / 1e6)) + "M";
  if (n >= 1000) return (n % 1000 ? (n / 1000).toFixed(1) : String(n / 1000)) + "K";
  return String(n);
}

/** Option row (exported solely for unit-test render assertions): name + provider suffix + availability status; the same information on desktop and small screens. */
export function ModelOptionButton({ active, label, hint, note, contextWindow, status, disabled = false, badge, star, gutter = Boolean(star), highlighted = false, id, onClick }: { active: boolean; label: string; hint?: string; note?: string; contextWindow?: number; status?: ModelSelectorOption["status"]; disabled?: boolean; /** Locale-keyed pill tag from ext catalog metadata ("New"/"Free"/off-peak promo); rendered in the active locale. */ badge?: ModelSelectorOption["badge"]; /** Upstream star contract (SelectorRow): static star on the default row, hover/focus-revealed save button elsewhere. */ star?: SelectorRowStar; /** Reserve the star gutter so every row of a star menu lines up. */ gutter?: boolean; /** Keyboard-navigation highlight from the filter input (ArrowUp/ArrowDown); visually the same as hover. */ highlighted?: boolean; /** DOM id of the option button (combobox aria-activedescendant target). */ id?: string; onClick: () => void }) {
  const { t, locale } = useI18n();
  const isMobile = useIsMobile();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const canSave = Boolean(star && !star.isDefault);
  const showSave = canSave && (hovered || focused || isMobile);
  // Server-disabled ext model (quota/plan state): greyed, not activatable (choose() guards too), pill explains why it is shown.
  const isDisabledModel = status === "disabled";
  const badgeText = badge ? (locale.toLowerCase().startsWith("zh") ? badge.zh : badge.en) : "";
  const contextWindowText = formatContextWindow(contextWindow);
  const statusMark = isDisabledModel
    ? <span style={{ flexShrink: 0, fontSize: 9, fontWeight: 700, color: "#b45309", padding: "0 6px", borderRadius: 999, border: "1px solid rgba(245,158,11,.55)", background: "rgba(245,158,11,.14)" }} title={t("modelSel.disabledTitle")}>{t("modelSel.disabledBadge")}</span>
    : status === "rl"
    ? <span style={{ flexShrink: 0, fontSize: 9, fontWeight: 700, color: "#b45309", padding: "0 6px", borderRadius: 999, border: "1px solid rgba(245,158,11,.55)", background: "rgba(245,158,11,.14)" }} title={t("modelSel.rlTitle")}>429</span>
    : status === "err"
      ? <span style={{ flexShrink: 0, fontSize: 9, fontWeight: 700, color: "#dc2626", padding: "0 6px", borderRadius: 999, border: "1px solid rgba(239,68,68,.5)", background: "rgba(239,68,68,.1)" }} title={t("modelSel.errTitle")}>{t("modelSel.errBadge")}</span>
      : status === "unprobed"
        ? <span style={{ flexShrink: 0, fontSize: 9, color: "var(--text-dim)", padding: "0 6px", borderRadius: 999, border: "1px solid var(--border)", background: "var(--bg-subtle,#f5f5f5)" }} title={t("modelSel.unprobedTitle")}>{t("modelSel.unprobedBadge")}</span>
        : null;
  return (
    <div
      style={{ position: "relative" }}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={active}
      disabled={disabled || isDisabledModel || undefined}
      title={isDisabledModel ? t("modelSel.disabledTitle") : undefined}
      onClick={onClick}
      style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: gutter ? "7px 36px 7px 12px" : "7px 12px", border: "none", background: active ? "var(--bg-selected)" : hovered || highlighted ? "var(--bg-hover)" : "none", color: active ? "var(--text)" : "var(--text-muted)", cursor: disabled || isDisabledModel ? "default" : "pointer", fontSize: 12, fontWeight: active ? 600 : 400, textAlign: "left", whiteSpace: "nowrap", opacity: (disabled || isDisabledModel) && !active ? 0.55 : undefined }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {active
        ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true"><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
        : <span style={{ width: 10, flexShrink: 0 }} />}
      <span title={label} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>
      {badgeText ? (
        // Catalog metadata pill ("New"/"Free"/off-peak promo) — green tint like the official CLI's badges.
        <span style={{ flexShrink: 0, fontSize: 9, fontWeight: 700, color: "#15803d", padding: "0 6px", borderRadius: 999, border: "1px solid rgba(34,197,94,.5)", background: "rgba(34,197,94,.12)" }}>{badgeText}</span>
      ) : null}
      {statusMark}
      {contextWindowText ? (
        <span
          data-model-context-window={contextWindow}
          style={{ marginLeft: "auto", flexShrink: 0, paddingLeft: 14, fontSize: 10, fontWeight: 500, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}
          title={contextWindowText}
        >
          {contextWindowText}
        </span>
      ) : null}
      {(note || hint) && (note || hint) !== label ? (
        // Small screens no longer hide the provider suffix (2026-09-13): the same information on
        // desktop and small screens — the small-screen panel is already fullscreen full-height
        // (plenty of width), and the "recents" section has no group headers, so with the suffix
        // hidden, same-named models across providers would be indistinguishable. maxWidth is a
        // backstop against an over-long provider squeezing out the model name (consistent on both).
        // A combo note takes precedence over the price/provider hint; the tooltip keeps both.
        <span style={{ marginLeft: contextWindowText ? 6 : "auto", flexShrink: 0, paddingLeft: contextWindowText ? 0 : 14, maxWidth: "45%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10, fontWeight: 400, color: "var(--text-dim)", opacity: 0.8 }} title={[note, hint].filter(Boolean).join(" · ")}>{note || hint}</span>
      ) : null}
    </button>
    {star?.isDefault && (
      <span
        role="img"
        aria-label={star.defaultLabel}
        title={star.defaultLabel}
        style={{ position: "absolute", top: "50%", right: 6, transform: "translateY(-50%)", display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, color: "var(--text-dim)" }}
      >
        <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}><polygon points="12 2.5 14.9 8.6 21.5 9.4 16.6 13.9 17.9 20.5 12 17.2 6.1 20.5 7.4 13.9 2.5 9.4 9.1 8.6" /></svg>
      </span>
    )}
    {star && canSave && (
      <button
        type="button"
        title={star.saveLabel}
        aria-label={star.saveLabel}
        tabIndex={showSave ? 0 : -1}
        onClick={(event) => {
          event.stopPropagation();
          star.onSave();
        }}
        style={{ position: "absolute", top: "50%", right: 6, transform: "translateY(-50%)", display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text-muted)", cursor: "pointer", opacity: showSave ? 1 : 0, pointerEvents: showSave ? "auto" : "none", transition: "opacity 0.1s, background 0.12s, color 0.12s, border-color 0.12s" }}
        onMouseEnter={(event) => {
          event.currentTarget.style.background = "var(--bg-selected)";
          event.currentTarget.style.color = "var(--accent)";
          event.currentTarget.style.borderColor = "rgba(37,99,235,0.35)";
        }}
        onMouseLeave={(event) => {
          event.currentTarget.style.background = "var(--bg-hover)";
          event.currentTarget.style.color = "var(--text-muted)";
          event.currentTarget.style.borderColor = "var(--border)";
        }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}><polygon points="12 2.5 14.9 8.6 21.5 9.4 16.6 13.9 17.9 20.5 12 17.2 6.1 20.5 7.4 13.9 2.5 9.4 9.1 8.6" /></svg>
      </button>
    )}
    </div>
  );
}

/** The dropdown-header "refresh model list" row (exported solely for unit-test render assertions). Spins + disabled while refreshing; clicking keeps the panel open. */
export function ModelRefreshRow({ refreshing, label, refreshingLabel, onClick }: { refreshing: boolean; label: string; refreshingLabel: string; onClick: () => void }) {
  return (
    <button
      type="button"
      data-model-refresh={refreshing ? "busy" : "idle"}
      disabled={refreshing || undefined}
      onClick={() => { if (!refreshing) onClick(); }}
      style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "8px 12px", background: "none", border: "none", borderBottom: "1px solid var(--border)", color: refreshing ? "var(--text-dim)" : "var(--text-muted)", cursor: refreshing ? "default" : "pointer", fontSize: 12, textAlign: "left" }}
    >
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={refreshing ? "model-refresh-spin" : undefined} style={{ flexShrink: 0 }}>
        <path d="M21 12a9 9 0 1 1-2.64-6.36" /><polyline points="21 3 21 9 15 9" />
      </svg>
      {refreshing ? refreshingLabel : label}
      {refreshing && <style>{"@keyframes pi-refresh-spin{to{transform:rotate(360deg)}}"}</style>}
    </button>
  );
}
