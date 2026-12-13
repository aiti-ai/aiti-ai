/**
 * Cross-extension service: pick work items, returned formatted with the paste
 * template.
 *
 * Consumer: `getExtService("aiti-codehub.pickWorkItem")?.open()` →
 * Promise<PickResult | null> (single) or `pickWorkItems()` →
 * Promise<PickResult[] | null> (multi, used by the session binding entries).
 * aiti-folder's commit / group-commit dialogs use the single form to prepend a
 * `#id type title` header to the commit message.
 *
 * The overlay hosts the real work-items surface (WorkItemsPanel) instead of a
 * stripped copy: rows keep opening the detail — rendered inside this overlay,
 * so nothing can cover it — each row gains an inline select action, and the
 * detail toolbar gains a primary select. While a pick is active the same
 * select actions appear on every surface (docked panel / detail float), so the
 * user can also pick from there without touching the overlay.
 *
 * Multi mode keeps the overlay open: each select toggles membership in the
 * selection tray and the footer's primary button resolves with every selected
 * item at once ("1 to many"). Single mode resolves on the first select.
 */
import { useEffect, useState, t, extSvc } from "./host-shim";
import { createPortal } from "./host-shim";
import { addRecent, markUsage, type WorkItem } from "./api";
import { aliasOf, loadConfig, platformLabelOf } from "./store";
import { WorkItemsPanel } from "./workitems";
import { DetailBody, type DetailTarget } from "./detail";
import { formatWorkItemText } from "../../server/format.ts";
import { S, Btn } from "./ui";

export interface PickResult {
  /** Formatted with the paste template (e.g. `#123 Bug Fix login timeout`). */
  text: string;
  /** Instance id the item came from. */
  provider: string;
  item: WorkItem;
}

type PickOutcome = PickResult | PickResult[] | null;

/** Already-bound work item of the target session (offline binding snapshot). */
export interface BoundSnapshot {
  ref: string;
  key?: string;
  title?: string;
  provider?: string;
  scope?: { id?: string };
}

export interface PickOptions {
  /** Multi mode: items already bound to the session (shown in the footer, blocked in the list). */
  bound?: BoundSnapshot[];
  /** Multi mode: unbind one already-bound item (footer ✕). The caller owns the REST call. */
  onUnbind?: (item: BoundSnapshot) => void | Promise<void>;
  /** Project cwd for the footer "Project rules" shortcut (project settings shell). */
  projectCwd?: string;
}

interface PickRequest {
  multiple: boolean;
  /** Already-bound items passed by the caller (never selectable again). */
  bound: BoundSnapshot[];
  onUnbind?: (item: BoundSnapshot) => void | Promise<void>;
  projectCwd: string;
  /** Selected items keyed by provider + scope + id (toggled by submitPick). */
  selected: Map<string, PickResult>;
  resolve: (r: PickOutcome) => void;
}

let request: PickRequest | null = null;
/** Detail view inside the overlay (pick-scoped; null = list view). */
let detailTarget: DetailTarget | null = null;
const listeners = new Set<() => void>();
/** Surfaces re-render on this to show/hide their inline select actions. */
const modeListeners = new Set<() => void>();

function emit(): void {
  for (const l of [...listeners]) {
    try { l(); } catch { /* ignore */ }
  }
}

function emitMode(): void {
  for (const l of [...modeListeners]) {
    try { l(); } catch { /* ignore */ }
  }
}

function openPick(multiple: boolean, opts?: PickOptions): Promise<PickOutcome> {
  return new Promise((resolve) => {
    const prev = request;
    request = { multiple, bound: (opts?.bound || []).slice(), onUnbind: opts?.onUnbind, projectCwd: opts?.projectCwd || "", selected: new Map(), resolve };
    detailTarget = null;
    emit();
    emitMode();
    // A second request replaces the first: the old one is cancelled.
    try { prev?.resolve(null); } catch { /* ignore */ }
  });
}

/** Open the picker; resolves with the formatted header text, or null on cancel. */
export function pickWorkItem(): Promise<PickResult | null> {
  return openPick(false) as Promise<PickResult | null>;
}

/** Open the multi-select picker; resolves with every newly selected item, or null on cancel. */
export function pickWorkItems(opts?: PickOptions): Promise<PickResult[] | null> {
  return openPick(true, opts) as Promise<PickResult[] | null>;
}

function settle(r: PickOutcome): void {
  const req = request;
  request = null;
  detailTarget = null;
  emit();
  emitMode();
  try { req?.resolve(r); } catch { /* ignore */ }
}

function closePick(): void {
  settle(null);
}

/** Primary action of the multi-select footer: resolve with the whole tray. */
export function confirmPick(): void {
  if (!request?.multiple) return;
  settle([...request.selected.values()]);
}

/* ── pick mode shared with the other surfaces ── */

export function isPickMode(): boolean {
  return !!request;
}

/** Multi-select request in flight (the tray + Bind button are shown). */
export function isMultiPick(): boolean {
  return !!request?.multiple;
}

export function onPickModeChange(cb: () => void): () => void {
  modeListeners.add(cb);
  return () => { modeListeners.delete(cb); };
}

/** Reactive flag: surfaces render their inline select actions while true. */
export function usePickMode(): boolean {
  const [on, setOn] = useState(isPickMode());
  useEffect(() => onPickModeChange(() => setOn(isPickMode())), []);
  return on;
}

function pickKey(item: WorkItem, provider: string): string {
  return `${provider}:${item.scope?.id || item.scope?.label || ""}:${item.id}`;
}

function normRef(v?: string | number): string {
  return String(v ?? "").replace(/^#/, "").trim();
}

/** Match a listed item against the already-bound snapshot: provider + item key,
 * scope id compared only when both sides carry one (repo/project views differ). */
function boundMatches(provider: string, scopeId: string, key: string): boolean {
  const k = normRef(key);
  for (const b of request?.bound || []) {
    if ((b.provider || "") !== provider) continue;
    if (normRef(b.key || b.ref) !== k) continue;
    const bid = b.scope?.id || "";
    if (!bid || !scopeId || bid === scopeId) return true;
  }
  return false;
}

/** Whether the listed item is already bound to the target session. */
export function isBound(item: WorkItem, provider: string): boolean {
  return boundMatches(provider, item.scope?.id || "", item.key || item.id);
}

/** Same as isBound for rows that only carry (provider, scopeId, key) strings. */
export function isBoundId(provider: string, scopeId: string, key: string): boolean {
  return boundMatches(provider, scopeId, key);
}

/** The already-bound snapshots of the current request (footer chips). */
export function boundResults(): BoundSnapshot[] {
  return request?.bound || [];
}

/** Remove one already-bound item through the caller's onUnbind, then drop it locally. */
export async function dropBound(ref: string): Promise<void> {
  const req = request;
  const item = req?.bound.find((b) => b.ref === ref);
  if (!req?.onUnbind || !item) return;
  await req.onUnbind(item);
  if (request === req) req.bound = req.bound.filter((b) => b.ref !== ref);
  emit();
}

/** Whether the listed item is already in the multi-select tray. */
export function isPicked(item: WorkItem, provider: string): boolean {
  return !!request?.multiple && request.selected.has(pickKey(item, provider));
}

/** Same as isPicked for rows that only carry (provider, scopeId, id) strings. */
export function isPickedId(provider: string, scopeId: string, id: string): boolean {
  return !!request?.multiple && request.selected.has(`${provider}:${scopeId}:${id}`);
}

/** Current tray contents (footer chips + Bind count). */
export function pickedResults(): PickResult[] {
  return request?.multiple ? [...request.selected.values()] : [];
}

async function buildResult(item: WorkItem, provider: string): Promise<PickResult> {
  let tpl = "#{id} {type} {title}";
  try {
    const c = await loadConfig();
    tpl = (c as any)?.global?.templates?.paste || tpl;
  } catch { /* default template */ }
  const text = formatWorkItemText(item, platformLabelOf(provider), tpl, aliasOf(provider));
  void markUsage(provider, item.id, "paste").catch(() => { /* badge only */ });
  void addRecent(provider, "workitem", item.id, `#${item.key} ${item.title}`, item.scope?.label || "").catch(() => { /* recents only */ });
  return { text, provider, item };
}

/** Toggle an item in multi mode / complete the pick in single mode (no-op when
 * none is active). Feeds the ✎ badge and the recents list. */
export async function submitPick(item: WorkItem, provider: string): Promise<void> {
  const req = request;
  if (!req) return;
  if (req.multiple) {
    if (boundMatches(provider, item.scope?.id || "", item.key || item.id)) return;
    const key = pickKey(item, provider);
    if (req.selected.has(key)) {
      req.selected.delete(key);
      emit();
      emitMode();
      return;
    }
    const result = await buildResult(item, provider);
    // The request may have been cancelled/replaced while the template loaded.
    if (request !== req) return;
    req.selected.set(key, result);
    emit();
    emitMode();
    return;
  }
  settle(await buildResult(item, provider));
}

/** Open a work-item detail inside the overlay (pick mode keeps list + detail
 * in one stacking context, so the overlay can never cover the detail). */
export function openPickDetail(tgt: DetailTarget): void {
  if (!request) return;
  detailTarget = tgt;
  emit();
}

function backToList(): void {
  detailTarget = null;
  emit();
}

/* ── overlay face (always-mounted host via the dialogs slot) ── */

export function WorkItemPickFace() {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  if (!request) return null;
  const multi = request.multiple;
  const picked = pickedResults();
  const bound = boundResults();
  const projectSvc = (() => {
    if (!request.projectCwd) return undefined;
    try { return extSvc<{ open?: (cwd?: string) => void }>("session-manager.projectSettings"); } catch { return undefined; }
  })();
  return createPortal(
    <div
      onClick={() => closePick()}
      style={{ position: "fixed", inset: 0, zIndex: 2147483600, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}
    >
      <div
        onClick={(e: any) => e.stopPropagation()}
        data-ext-float="1"
        data-ext-float-full="1"
        data-ext-float-keepmask="1"
        data-ext-float-key="aiti-codehub:workitem-pick"
        data-ext-float-w="900"
        data-ext-float-h="680"
        style={{ width: 900, maxWidth: "94vw", height: 680, maxHeight: "88vh", display: "flex", flexDirection: "column", borderRadius: 10, background: "var(--bg, #1a1a1a)", border: "1px solid var(--border, #3a3a3a)", boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12.5, color: "var(--text, #ddd)", overflow: "hidden" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderBottom: "1px solid var(--border, #3a3a3a)", fontWeight: 600, flexShrink: 0 }}>
          {t("ch.pick.title")}
          <span style={{ ...S.dim, fontWeight: 400 }}>{multi ? t("ch.pick.multiHint") : t("ch.pick.pickHint")}</span>
          <span style={{ flex: 1 }} />
          <button type="button" onClick={() => closePick()} style={{ border: "none", background: "none", color: "var(--text-dim, #888)", cursor: "pointer", fontSize: 12, padding: "2px 4px" }}>✕</button>
        </div>
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {detailTarget
            ? <DetailBody target={detailTarget} onBack={backToList} />
            : <WorkItemsPanel />}
        </div>
        {multi ? (
          <div style={{ borderTop: "1px solid var(--border, #3a3a3a)", flexShrink: 0 }}>
            {bound.length ? (
              <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "6px 14px 0", flexWrap: "wrap", fontSize: 10.5, color: "var(--text-dim, #888)" }}>
                <span style={{ whiteSpace: "nowrap" }}>{t("ch.pick.boundCount", { count: bound.length })}</span>
                {bound.map((b) => (
                  <span
                    key={b.ref}
                    title={b.title || b.ref}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, maxWidth: 220, padding: "1px 7px", borderRadius: 9, background: "var(--bg-hover, rgba(255,255,255,0.04))", border: "1px dashed var(--border, #3a3a3a)", fontFamily: "var(--font-mono, monospace)", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}
                  >
                    ✓ {b.ref} <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{b.title || ""}</span>
                    {request?.onUnbind ? (
                      <span
                        title={t("ch.pick.unbind")}
                        onClick={() => void dropBound(b.ref)}
                        style={{ cursor: "pointer", padding: "0 2px", color: "var(--text-dim, #888)" }}
                      >✕</span>
                    ) : null}
                  </span>
                ))}
              </div>
            ) : null}
            <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 14px", flexWrap: "wrap" }}>
            <span style={{ ...S.dim, whiteSpace: "nowrap" }}>{t("ch.pick.selectedCount", { count: picked.length })}</span>
            <span style={{ display: "flex", gap: 4, flexWrap: "wrap", flex: 1, minWidth: 0 }}>
              {picked.map((p) => (
                <span
                  key={`${p.provider}:${p.item.scope?.id || ""}:${p.item.id}`}
                  title={`${p.item.title} · ${t("ch.pick.remove")}`}
                  onClick={() => void submitPick(p.item, p.provider)}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, maxWidth: 240, padding: "1px 7px", borderRadius: 9, cursor: "pointer", background: "var(--bg-hover, rgba(255,255,255,0.06))", border: "1px solid var(--border, #3a3a3a)", fontFamily: "var(--font-mono, monospace)", fontSize: 10.5, overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}
                >
                  #{p.item.key} <span style={{ color: "var(--text-dim, #888)", overflow: "hidden", textOverflow: "ellipsis" }}>{p.item.title}</span> ✕
                </span>
              ))}
            </span>
            {projectSvc?.open ? <Btn small onClick={() => projectSvc.open?.(request?.projectCwd)}>⚙ {t("ch.pick.projectRule")}</Btn> : null}
            <Btn small onClick={() => closePick()}>{t("ch.common.cancel")}</Btn>
            <Btn small primary disabled={picked.length === 0} onClick={() => confirmPick()}>{t("ch.pick.bindSelected", { count: picked.length })}</Btn>
            </div>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
