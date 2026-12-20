/**
 * aiti-editor · notes entry for every non-image viewer (video/audio/PDF/text/archive...).
 *
 * Owns its notes state: the caller's anchor() supplies the anchor from the current viewer
 * state; sending delivers text only
 * (a marked copy only makes sense for images, which use ImageViewer's own notes surface).
 */
import { useEffect, useRef, useState } from "react";
import { formatNotesBlock, type NotesAnchor, type NotesKind } from "@aiti-ai/ext-shared/media-notes";
import { t } from "../host-shim";
import { NotesPanel } from "./NotesPanel";
import { useMediaNotes } from "./notes-model";
import { deliverNotes } from "./notes-delivery";
import { useNotesEnabled } from "./notes-feature";

export function NotesDock(props: {
  identity: string;
  kind: NotesKind;
  title: string;
  anchor: () => NotesAnchor;
  hint?: string;
}) {
  const notesEnabled = useNotesEnabled();
  const media = useMediaNotes(props.identity);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const timer = useRef<any>(null);
  const isDark = (() => { try { return window.matchMedia("(prefers-color-scheme: dark)").matches; } catch { return false; } })();
  const uiBg = isDark ? "rgba(30,30,34,0.92)" : "rgba(255,255,255,0.94)";
  const uiFg = isDark ? "#ddd" : "#333";
  const uiBorder = isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)";
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const flash = (text: string) => {
    setFeedback(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { timer.current = null; setFeedback(null); }, 2400);
  };

  const add = () => {
    const id = media.add(props.anchor());
    if (id) setOpen(true);
  };

  const send = async () => {
    const kept = media.notes.filter((note) => note.text.trim());
    const text = formatNotesBlock(kept, { kind: props.kind, title: props.title, label: t("批注") });
    if (!text) return;
    setSending(true);
    try {
      const result = await deliverNotes({ text, image: null, delivery: media.delivery });
      if (!result.text) {
        flash(t("没有可用的聊天输入框"));
        return;
      }
      media.clear();
      flash(t("已插入文本，未发送"));
    } catch {
      flash(t("发送失败"));
    } finally {
      setSending(false);
    }
  };

  if (!notesEnabled) return null;

  return (
    <>
      <button type="button" title={t("批注（Notes）")} onClick={() => setOpen(true)}
        style={{ position: "absolute", right: 16, bottom: 16, zIndex: 6,
          display: open ? "none" : "inline-flex", width: 34, height: 34,
          borderRadius: 17, border: `1px solid ${uiBorder}`, background: uiBg, color: uiFg,
          cursor: "pointer", fontSize: 16, lineHeight: 1,
          alignItems: "center", justifyContent: "center", boxShadow: "0 2px 10px rgba(0,0,0,0.22)" }}>
        ✎
      </button>
      {open ? (
        <NotesPanel notes={media.notes} activeId={null} onActivate={() => {}}
          onEdit={media.edit} onRemove={media.remove} onClear={media.clear}
          onSend={() => void send()} onAdd={add} onClose={() => setOpen(false)} delivery={media.delivery}
          onDelivery={media.setDelivery} showDelivery={false}
          canSend={media.notes.some((note) => note.text.trim().length > 0)} sending={sending}
          uiFg={uiFg} uiBg={uiBg} uiBorder={uiBorder} isDark={isDark}
          hint={props.hint || t("添加一条文件批注")} />
      ) : null}
      {feedback ? (
        <div style={{ position: "absolute", bottom: 62, right: 16, zIndex: 7, padding: "5px 12px",
          borderRadius: 999, background: "rgba(0,0,0,0.62)", color: "#fff", fontSize: 12,
          whiteSpace: "nowrap", pointerEvents: "none" }}>
          {feedback}
        </div>
      ) : null}
    </>
  );
}
