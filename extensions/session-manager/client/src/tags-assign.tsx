/**
 * session-manager · centered tag-assign dialog host (app-center "Session tags" card).
 *
 * The card calls the `session-manager.tags.open` client service. This host owns that
 * dialog from the always-mounted `dialogs` slot instead of the top-bar widget instance:
 * on a phone the top-bar tags widget is clipped into the app-center overflow and never
 * mounted, so a top-bar-owned modal never opened (the card tap only showed its press
 * state). The dialogs slot is rendered on every viewport, so the flag is always observed.
 *
 * Portal-rendered to document.body (a transformed ancestor cannot degrade its fixed
 * positioning). Bound tags are removable chips; the inline TagPicker assigns tags to the
 * current session, or queues pending paths for a new session (cwd-keyed localStorage map,
 * merged by the top-bar widget once the session exists).
 */
import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { t } from "./host-shim";
import { useStore, useFlag, tagsAssignOpen, act, ensureTags, loadPendingMap, savePendingMap, EMPTY_TAGS } from "./store";
import { tagPath, sessionTagIds } from "./helpers";
import { TagChip, TagPicker } from "./tag-ui";

export function TagsAssignDialogHost(props: any) {
  const s = useStore();
  const open = useFlag(tagsAssignOpen);
  const session = props.currentSession;
  const newSessionCwd: string | null = props.newSessionCwd ?? null;
  const isNewSession = !session && !!newSessionCwd;
  const [pending, setPending] = useState<string[]>([]);
  // Every open re-reads the pending map: the top-bar editor may have queued paths meanwhile.
  useEffect(() => {
    if (!open) return;
    void ensureTags();
    const m = loadPendingMap();
    setPending(isNewSession && newSessionCwd && Array.isArray(m[newSessionCwd]) ? m[newSessionCwd] : []);
  }, [open, isNewSession, newSessionCwd]);
  if (!open) return null;
  const data = s.tagData ?? EMPTY_TAGS;
  const tagIds: string[] = session ? sessionTagIds(session.id, data) : [];
  const close = () => tagsAssignOpen.onClose();
  const updatePending = (fn: (p: string[]) => string[]) => {
    setPending((prev) => {
      const next = fn(prev);
      if (newSessionCwd) {
        const m = loadPendingMap();
        if (next.length) m[newSessionCwd] = [...next];
        else delete m[newSessionCwd];
        savePendingMap(m);
      }
      return next;
    });
  };
  return createPortal(
    <div
      role="dialog" aria-modal="true"
      onClick={close}
      style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "flex-start", justifyContent: "center" }}
    >
      <div
        onClick={(e: any) => e.stopPropagation()}
        style={{ position: "relative", marginTop: 80, width: "min(340px, 92vw)", maxHeight: "70vh", overflowY: "auto", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 12, boxShadow: "0 12px 40px rgba(0,0,0,0.4)", padding: 12 }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: "var(--text)" }}>
            {isNewSession ? `${t("sm.tags")} · ${t("sm.noSession")}` : t("sm.tags")}
          </span>
          <button
            title="✕" aria-label="✕"
            onClick={close}
            style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-dim)", fontSize: 14, padding: "0 4px" }}
          >✕</button>
        </div>
        {/* Bound tags as colored chips (matches the top-bar chips). Pending paths for a
            new session resolve back to the node id for the chip. */}
        {(isNewSession ? pending : tagIds).map((tidOrPath) => {
          const nodeId = isNewSession
            ? (data.tags.find((n: any) => tagPath(n.id, data) === tidOrPath)?.id ?? tidOrPath)
            : tidOrPath;
          return (
            <div key={tidOrPath} style={{ display: "flex", alignItems: "center", padding: "3px 2px" }}>
              <TagChip
                tagId={nodeId}
                data={data}
                onRemove={isNewSession
                  ? () => updatePending((p) => p.filter((x) => x !== tidOrPath))
                  : () => void act("unassign", { sessionId: session!.id, tagId: tidOrPath })}
              />
            </div>
          );
        })}
        {/* Inline form (no position prop): the fixed floating form needs an anchor rect. */}
        <TagPicker
          sessionId={!isNewSession ? (session?.id ?? null) : null}
          onClose={close}
          onPick={(tagId) => {
            if (isNewSession) {
              const path = tagPath(tagId, data);
              updatePending((p) => (p.includes(path) ? p : [...p, path]));
            } else if (session) {
              void act("assignTag", { sessionId: session.id, tagId });
            }
            close();
          }}
        />
      </div>
    </div>,
    document.body,
  );
}
