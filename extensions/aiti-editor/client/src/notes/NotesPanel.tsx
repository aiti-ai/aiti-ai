/**
 * aiti-editor · Notes panel: numbered list, inline editing, delete, delivery mode, send.
 *
 * Presentation + callbacks only: useMediaNotes owns the state and the caller sends.
 */
import { useEffect, useRef } from "react";
import type { MediaNote } from "@aiti-ai/ext-shared/media-notes";
import { t } from "../host-shim";
import type { NotesDelivery } from "./notes-model";

export type NotesPanelProps = {
  notes: MediaNote[];
  activeId: string | null;
  onActivate: (id: string | null) => void;
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  onSend: () => void;
  onClose?: () => void;
  onAdd?: () => void;
  delivery: NotesDelivery;
  onDelivery: (value: NotesDelivery) => void;
  /** False hides the image-delivery choice (text-only surfaces). */
  showDelivery?: boolean;
  canSend: boolean;
  sending?: boolean;
  hint?: string;
  uiFg: string;
  uiBg: string;
  uiBorder: string;
  isDark: boolean;
};

export function NotesPanel(props: NotesPanelProps) {
  const { notes, activeId, onActivate, onEdit, onRemove, onClear, onSend, onAdd, onClose,
    delivery, onDelivery, showDelivery = true, canSend, sending, hint, uiFg, uiBg, uiBorder, isDark } = props;
  const listRef = useRef<HTMLDivElement | null>(null);
  const prevIds = useRef<Set<string>>(new Set(notes.map((n) => n.id)));

  // Focus the text of a note that just appeared (click / drag added it).
  useEffect(() => {
    const added = notes.find((note) => !prevIds.current.has(note.id));
    prevIds.current = new Set(notes.map((note) => note.id));
    if (!added) return;
    const row = listRef.current?.querySelector<HTMLTextAreaElement>(`[data-note-id="${added.id}"]`);
    if (row) {
      row.focus();
      row.setSelectionRange(row.value.length, row.value.length);
    }
  }, [notes]);

  const small = (label: string, onClick: () => void, opts?: { danger?: boolean; active?: boolean; disabled?: boolean }) => (
    <button type="button" disabled={opts?.disabled} onClick={onClick}
      style={{ border: `1px solid ${opts?.active ? uiFg : uiBorder}`, background: opts?.active
          ? (isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.10)") : "transparent",
        color: opts?.danger ? "var(--danger, #f87171)" : uiFg, opacity: opts?.disabled ? 0.5 : 1,
        cursor: opts?.disabled ? "default" : "pointer", borderRadius: 6, fontSize: 11.5,
        padding: "3px 8px", fontFamily: "inherit", lineHeight: 1.4 }}>
      {label}
    </button>
  );

  return (
    <div
      style={{ position: "absolute", top: 12, right: 12, bottom: 64, width: "min(330px, 48%)",
        display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px", borderRadius: 12,
        background: uiBg, backdropFilter: "blur(8px)", border: `1px solid ${uiBorder}`,
        boxShadow: "0 4px 18px rgba(0,0,0,0.28)", color: uiFg, fontSize: 12, zIndex: 6,
        cursor: "default", pointerEvents: "auto" }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontWeight: 600 }}>{t("批注")}</span>
        <span style={{ opacity: 0.6 }}>{notes.length}</span>
        <span style={{ flex: 1 }} />
        {onAdd ? small(t("添加"), onAdd) : null}
        {notes.length > 0 ? small(t("清空"), onClear, { danger: true }) : null}
        {onClose ? small("×", onClose) : null}
      </div>

      <div ref={listRef} style={{ flex: 1, minHeight: 40, overflow: "auto", display: "flex",
        flexDirection: "column", gap: 6, paddingRight: 2 }}>
        {notes.length === 0 ? (
          <div style={{ opacity: 0.6, lineHeight: 1.6, padding: "6px 2px" }}>
            {hint || t("在查看器里点击或拖框，添加第一条批注")}
          </div>
        ) : notes.map((note) => (
          <div key={note.id}
            onMouseEnter={() => onActivate(note.id)}
            onMouseLeave={() => onActivate(null)}
            style={{ display: "flex", gap: 6, alignItems: "flex-start", padding: "5px 6px",
              borderRadius: 8, border: `1px solid ${activeId === note.id ? uiFg : uiBorder}`,
              background: activeId === note.id
                ? (isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)") : "transparent" }}>
            <span style={{ flex: "0 0 auto", minWidth: 18, height: 18, borderRadius: 9,
              background: "#e5484d", color: "#fff", fontSize: 11, fontWeight: 700,
              display: "inline-flex", alignItems: "center", justifyContent: "center", marginTop: 2 }}>
              {note.n}
            </span>
            <textarea
              data-note-id={note.id}
              value={note.text.trim() ? note.text : ""}
              onChange={(e) => onEdit(note.id, e.target.value)}
              placeholder={t("描述这里的问题…")}
              rows={2}
              style={{ flex: 1, minWidth: 0, resize: "vertical", border: "none", outline: "none",
                background: "transparent", color: uiFg, font: "inherit", fontSize: 12,
                lineHeight: 1.5, padding: 0 }}
            />
            <button type="button" title={t("删除")} onClick={() => onRemove(note.id)}
              style={{ border: "none", background: "transparent", color: uiFg, opacity: 0.55,
                cursor: "pointer", fontSize: 14, lineHeight: 1, padding: 2 }}>
              ×
            </button>
          </div>
        ))}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {showDelivery ? (
          <>
            <span style={{ opacity: 0.6 }}>{t("交付")}</span>
            {small(t("图片附件"), () => onDelivery("attach"), { active: delivery === "attach" })}
            {small(t("@ 文件"), () => onDelivery("mention"), { active: delivery === "mention" })}
          </>
        ) : null}
        <span style={{ flex: 1 }} />
        <button type="button" disabled={!canSend || sending} onClick={onSend}
          style={{ border: "none", borderRadius: 7, padding: "5px 12px", fontFamily: "inherit",
            fontSize: 12, fontWeight: 600, color: "#fff", background: "#e5484d",
            opacity: !canSend || sending ? 0.5 : 1, cursor: !canSend || sending ? "default" : "pointer" }}>
          {sending ? t("正在发送…") : t("发送到聊天")}
        </button>
      </div>
    </div>
  );
}
