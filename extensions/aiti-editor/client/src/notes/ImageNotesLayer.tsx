/**
 * aiti-editor · image annotation overlay: shares the image transform (pan/zoom; annotation
 * mode forces rotation to 0),
 * click = pin, drag = box. Coordinates are always normalized 0..1.
 */
import { useState } from "react";
import { t } from "../host-shim";
import {
  boxFromDrag,
  normalizePoint,
  type MediaNote,
  type NotesAnchor
} from "@aiti-ai/ext-shared/media-notes";

type Drag = { start: { x: number; y: number }; current: { x: number; y: number } };

export function ImageNotesLayer(props: {
  width: number;
  height: number;
  scale: number;
  pos: { x: number; y: number };
  notes: MediaNote[];
  activeId: string | null;
  onActivate: (id: string | null) => void;
  onAdd: (anchor: NotesAnchor) => void;
}) {
  const { width, height, scale, pos, notes, activeId, onActivate, onAdd } = props;
  const [drag, setDrag] = useState<Drag | null>(null);

  const pointOf = (e: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return normalizePoint(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
  };

  const badge = (note: MediaNote, x: number, y: number, active: boolean) => (
    <span key={`badge-${note.id}`}
      onPointerEnter={() => onActivate(note.id)}
      onPointerLeave={() => onActivate(null)}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); onActivate(note.id); }}
      style={{ position: "absolute", left: `${x * 100}%`, top: `${y * 100}%`,
        transform: `translate(-50%, -50%) scale(${1 / Math.max(scale, 0.001)})`,
        transformOrigin: "center center", minWidth: 20, height: 20, padding: "0 4px",
        borderRadius: 10, background: "#e5484d", color: "#fff", fontSize: 11,
        fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center",
        border: `2px solid ${active ? "#fff" : "rgba(255,255,255,0.85)"}`,
        boxShadow: "0 1px 4px rgba(0,0,0,0.35)", pointerEvents: "auto", cursor: "pointer",
        userSelect: "none" }}>
      {note.n}
    </span>
  );

  return (
    <div
      role="application"
      tabIndex={0}
      aria-label={t("批注区域：点击添加图钉，拖拽添加区域框")}
      style={{ position: "absolute", left: "50%", top: "50%", width, height,
        transform: `translate(-50%, -50%) translate(${pos.x}px, ${pos.y}px) scale(${scale})`,
        transformOrigin: "center center", zIndex: 4, cursor: "crosshair",
        touchAction: "none", pointerEvents: "auto" }}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
        try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
        const p = pointOf(e);
        setDrag({ start: p, current: p });
      }}
      onPointerMove={(e) => {
        if (!drag) return;
        e.stopPropagation();
        setDrag({ start: drag.start, current: pointOf(e) });
      }}
      onPointerUp={(e) => {
        if (!drag) return;
        e.stopPropagation();
        const p = pointOf(e);
        const box = boxFromDrag(drag.start, p);
        onAdd(box ? { kind: "image-box", ...box } : { kind: "image-point", ...drag.start });
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {notes.map((note) => {
        const active = activeId === note.id;
        const anchor = note.anchor;
        if (anchor.kind === "image-box") {
          return (
            <div key={note.id}
              onPointerEnter={() => onActivate(note.id)}
              onPointerLeave={() => onActivate(null)}
              onPointerDown={(e) => e.stopPropagation()}
              style={{ position: "absolute", left: `${anchor.x * 100}%`, top: `${anchor.y * 100}%`,
                width: `${anchor.w * 100}%`, height: `${anchor.h * 100}%`,
                border: `${Math.max(1, 2 / Math.max(scale, 0.001))}px solid #e5484d`,
                background: "rgba(229,72,77,0.14)", pointerEvents: "auto", cursor: "pointer" }}>
              {badge(note, 0, 0, active)}
            </div>
          );
        }
        if (anchor.kind === "image-point") {
          return badge(note, anchor.x, anchor.y, active);
        }
        return null;
      })}
      {drag ? (() => {
        const box = boxFromDrag(drag.start, drag.current, 0);
        return box ? (
          <div style={{ position: "absolute", left: `${box.x * 100}%`, top: `${box.y * 100}%`,
            width: `${box.w * 100}%`, height: `${box.h * 100}%`,
            border: `${Math.max(1, 2 / Math.max(scale, 0.001))}px dashed #e5484d`,
            background: "rgba(229,72,77,0.10)", pointerEvents: "none" }} />
        ) : null;
      })() : null}
    </div>
  );
}
