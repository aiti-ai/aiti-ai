/**
 * composerTools slot button (plan §9.1 ①): the always-visible composer-row
 * button shows the session's bound work-item count and opens a popover with
 * the binding list (unbind / bind more) plus entries to the rule panel and the
 * session-info surface. The manifest statically declares this slot, so the
 * button exists even before the client bundle materializes.
 */
import { useEffect, useState } from "react";
import { apiUrl, t } from "./host-shim";
import { currentSession, getBinding, unbindItems, bindPicked, type SessionBinding, type BoundItem } from "./session-binding";
import { openRulePanel, openBoundItem } from "./rule-panel";
import { pickWorkItems } from "./workitem-picker";
import { BINDING_CHANGE_EVENT } from "./binding-events";
import { toast } from "./ui";

/**
 * The popover's open state lives at module level, not in the component: the
 * host's two-stage static entry forwards its first click as meta.onClick
 * before this component has mounted, so a component useState would miss it.
 */
const popoverState: {
  open: boolean;
  anchor: { x: number; top: number; bottom: number } | null;
  listeners: Set<() => void>;
} = { open: false, anchor: null, listeners: new Set() };

function emitPopover(): void {
  for (const listener of popoverState.listeners) listener();
}

/** Close from any surface (outside click / rule-panel entry). */
export function closeRulePopover(): void {
  if (!popoverState.open) return;
  popoverState.open = false;
  emitPopover();
}

/**
 * Open/close from the composer button or from the manifest static
 * placeholder's forwarded click (meta.onClick). `trigger` supplies the anchor
 * rect; the forwarded path runs after materialization and may have to wait one
 * frame for the runtime button to exist, so it resolves the anchor then.
 */
export function toggleRulePopover(trigger?: HTMLElement | null): void {
  const next = !popoverState.open;
  popoverState.open = next;
  if (next) {
    const apply = (el: HTMLElement | null): void => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      popoverState.anchor = { x: r.left, top: r.top, bottom: r.bottom };
    };
    if (trigger) apply(trigger);
    else {
      const found = document.querySelector<HTMLElement>("[data-codehub-wi-button]");
      if (found) apply(found);
      else requestAnimationFrame(() => {
        if (!popoverState.open) return;
        apply(document.querySelector<HTMLElement>("[data-codehub-wi-button]"));
        emitPopover();
      });
    }
  }
  emitPopover();
}

export function useBindingCount(sessionId: string): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      void getBinding(sessionId).then((b) => {
        if (!cancelled) setCount(b?.items?.length || 0);
      });
    };
    load();
    const onChange = (): void => load();
    try { window.addEventListener(BINDING_CHANGE_EVENT, onChange); } catch { /* ignore */ }
    return () => {
      cancelled = true;
      try { window.removeEventListener(BINDING_CHANGE_EVENT, onChange); } catch { /* ignore */ }
    };
  }, [sessionId]);
  return count;
}

/** composerTools item render (host passes sessionId / cwd / isMobile). */
export function ComposerRuleButton(props: { sessionId?: string | null; cwd?: string | null; isMobile?: boolean }) {
  const sess = currentSession();
  const sessionId = typeof props.sessionId === "string" && props.sessionId ? props.sessionId : sess.sessionId;
  const count = useBindingCount(sessionId);
  const [, bumpPopover] = useState(0);
  const [binding, setBinding] = useState<SessionBinding | null>(null);
  const open = popoverState.open;
  const anchor = popoverState.anchor;
  useEffect(() => {
    const listener = (): void => bumpPopover((n) => n + 1);
    popoverState.listeners.add(listener);
    return () => { popoverState.listeners.delete(listener); };
  }, []);

  const loadBinding = (): void => {
    void getBinding(sessionId).then((b) => setBinding(b));
  };
  useEffect(() => {
    if (!open) return;
    loadBinding();
    const close = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("[data-codehub-wi-popover]") || target?.closest?.("[data-codehub-wi-button]")) return;
      closeRulePopover();
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open, sessionId]);

  const bindMore = async (): Promise<void> => {
    const picked = await pickWorkItems({
      bound: binding?.items,
      projectCwd: sess.cwd,
      onUnbind: async (b) => { setBinding(await unbindItems(sessionId, [b.ref])); },
    });
    if (!picked?.length) return;
    try {
      setBinding(await bindPicked(sessionId, sess.cwd, picked));
    } catch (e) {
      toast(String((e as Error)?.message || e));
    }
  };

  const unbind = async (ref: string): Promise<void> => {
    setBinding(await unbindItems(sessionId, [ref]));
  };

  const items: BoundItem[] = binding?.items || [];
  const title = t("ch.rule.buttonTitle", { count: items.length });
  // Placement: below the button by default, flipped above when the composer sits
  // near the bottom edge (the common case) and clamped to the viewport so the
  // list is never cut off.
  const popoverPlacement = (() => {
    if (!open) return null;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const top = anchor?.top ?? vh - 240;
    const bottom = anchor?.bottom ?? vh - 48;
    const spaceBelow = vh - bottom - 8;
    const spaceAbove = top - 8;
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    const width = Math.min(360, vw - 16);
    return {
      left: Math.min(Math.max(8, anchor?.x ?? 16), Math.max(8, vw - width - 8)),
      ...(openUp ? { bottom: vh - top + 6 } : { top: bottom + 6 }),
      maxHeight: Math.max(120, Math.min(420, (openUp ? spaceAbove : spaceBelow) - 6)),
      minWidth: Math.min(280, vw - 16),
      maxWidth: width,
    };
  })();
  return (
    <>
      <button
        type="button"
        data-codehub-wi-button="1"
        title={title}
        aria-label={title}
        onClick={(e: any) => toggleRulePopover(e?.currentTarget as HTMLElement | null)}
        onMouseEnter={(e: any) => { if (!open) e.currentTarget.style.background = "var(--bg-hover)"; }}
        onMouseLeave={(e: any) => { if (!open) e.currentTarget.style.background = "none"; }}
        style={{
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          width: props.isMobile ? 36 : 24, height: props.isMobile ? 36 : 28, padding: 0,
          background: open ? "var(--bg-hover)" : "none", border: "none", borderRadius: 9,
          color: count > 0 ? "var(--accent)" : "var(--text-muted)", cursor: "pointer",
          fontFamily: "var(--font-mono)", fontSize: 14, fontWeight: 600, lineHeight: 1, flexShrink: 0,
          position: "relative",
        }}
      >
        {count > 0 ? `#${count}` : "#"}
        {count > 0 ? <span style={{ position: "absolute", top: 3, right: 4, width: 5, height: 5, borderRadius: "50%", background: "var(--accent)" }} /> : null}
      </button>
      {open && popoverPlacement ? (
        <div
          data-codehub-wi-popover="1"
          style={{
            position: "fixed", ...popoverPlacement, zIndex: 320,
            overflowY: "auto",
            background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
            boxShadow: "0 12px 30px color-mix(in srgb, var(--text) 18%, transparent)",
            padding: "8px 10px", fontSize: 11.5, color: "var(--text)",
          }}
          onClick={(e: any) => e.stopPropagation()}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("ch.rule.boundTitle", { count: items.length })}</div>
          {items.length === 0 ? <div style={{ color: "var(--text-dim)", padding: "4px 0" }}>{t("ch.rule.noneBound")}</div> : items.map((it) => (
            <div key={it.ref} style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 0", borderBottom: "1px solid var(--border)" }}>
              <span
                onClick={() => { openBoundItem(it); }}
                style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, cursor: it.provider && it.key ? "pointer" : "default", fontFamily: "var(--font-mono)" }}
              >
                {it.ref}<span style={{ color: "var(--text-dim)", fontFamily: "inherit" }}> {it.title || ""}</span>
              </span>
              <button type="button" title={t("ch.rule.unbind")} onClick={() => void unbind(it.ref)}
                style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: "1px 4px" }}>✕</button>
            </div>
          ))}
          <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
            <button type="button" onClick={() => void bindMore()}
              style={{ flex: 1, height: 24, borderRadius: 6, fontSize: 11, cursor: "pointer", background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)" }}>
              ＋ {t("ch.rule.bindMore")}
            </button>
            <button type="button" onClick={() => { closeRulePopover(); openRulePanel(sess.cwd); }}
              style={{ height: 24, borderRadius: 6, fontSize: 11, cursor: "pointer", background: "var(--bg-hover)", color: "var(--text)", border: "1px solid var(--border)" }}>
              ⚙ {t("ch.rule.ruleEntry")}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}
