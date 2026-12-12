/**
 * aiti-editor · 图片预览（消息/输入框/markdown 图片，无磁盘路径）。
 *
 * 宿主入口（ImagePreview / MarkdownBody）经 window.__aitiEditor.openImagePreview(src, {alt})
 * 调用——宿主侧不再有 image tab 容器，图片预览统一由本扩展承载：
 *  - 单例（同一时刻一张图；后开替换内容）；
 *  - 形态状态机（_shared/ext-float-dock present，与文件三面同款）：默认浮窗；
 *    docked 态再开图 = 原位激活换图（不拽回浮窗）；浮窗面板声明 data-ext-float-dock
 *    → aiti-float 自动注入 ⇱ 位置菜单（停靠右栏）；任何路径关闭清形态偏好（关闭即忘）；
 *  - data-ext-float 契约（aiti-float 接管拖拽/边缘缩放/位置持久化/双击复位；
 *    小屏 data-ext-float-full 自动全屏；未装 aiti-float 时自身 fixed 样式兜底）；
 *  - 关闭 = ✕ / 点遮罩 / ESC。遮罩必须保留：aiti-float 默认把祖先链半透明遮罩中和成
 *    点击穿透（遮罩点击关闭随之失效），面板加 data-ext-float-keepmask="1" 豁免——
 *    查看器要的正是「遮罩压暗 + 点外关闭」的模态体验；ESC 走 window capture 监听兜底；
 *  - 内容 = 统一 ImageViewer（与磁盘图片同一查看器：缩放/平移/旋转/信息面板/复制/下载）。
 *
 * 渲染挂载：浮窗 = dialogs 插槽 item（宿主 AppShell <ExtSlot name="dialogs" /> 常挂；
 * item render 内 gate 判浮窗态，closed → null）；右栏停靠 = rightFileDock 插槽 item
 * （DockBody chrome="tab"，页签 ⇱/✕ 由宿主 TabBar 承担）。
 */
import { useEffect, useRef, useState } from "react";
import { addImages, t, getTopicItems } from "./host-shim.ts";
import {
  DockBody, present, presentState, useGate, clearDockPref, declareDockZones,
} from "@aiti-ai/ext-shared/ext-float-dock";
import { ImageViewer } from "./image-viewer";
import { middleEllipsisName } from "@aiti-ai/ext-shared/file-name";
import { FileTypeIcon as FileTypeIconBase } from "@aiti-ai/ext-shared/file-type-icons";
// FileTypeIconBase is typed `unknown`-returning (host h() flavor); retype so TSX accepts it.
const FileTypeIcon = FileTypeIconBase as (props: { name: string; size?: number; dir?: boolean; tint?: boolean }) => any;
import { estimateDataUrlBytes, guessImageExt } from "./lib";

const FLOAT_KEY = "aiti-editor:image-preview";

/** 可停靠位声明（右栏；aiti-float ⇱ 菜单 + 降级层注册表共用数据源）。 */
try { declareDockZones(FLOAT_KEY, ["right-panel"], "right-panel"); } catch { /* ignore */ }

type CurrentImage = { src: string; alt?: string; gallery?: GalleryPayload };

/** One image of the conversation sequence (host-computed; the viewer never reads the transcript). */
export type GalleryItem = {
  key: string;
  src: string;
  alt?: string;
  entryId?: string;
  /** Index of the message in the transcript (0-based; the label shows +1). */
  messageIndex: number;
  imageIndex: number;
  imageCount: number;
  role?: string;
};

/** The host's image sequence for the current transcript plus the clicked position. */
export type GalleryPayload = { items: readonly GalleryItem[]; index: number };

let current: CurrentImage | null = null;

/** Cross-bundle contract: ask the chat to scroll to the message carrying this image. Host side
 *  listens on the same name in ChatWindow (lib/message-image-gallery.ts owns the constant). */
const LOCATE_MESSAGE_EVENT = "aiti-editor:locate-message";
const listeners = new Set<() => void>();
function emit(): void {
  for (const l of listeners) { try { l(); } catch { /* 单个订阅异常不影响其它 */ } }
}

/** 打开（单例：后开替换内容）。返回 true = 已接管（宿主桥据此判断；false 时宿主回退 lightbox）。
 *  落位：docked 态原位激活换图；其余默认浮窗（present "float" 记偏好，不占用 "open" 的
 *  停靠优先语义——降级层 "open" 直达停靠，会违背「默认浮窗」）。 */
export function openImagePreview(src: string, options?: { alt?: string; gallery?: GalleryPayload }): boolean {
  if (!src) return false;
  // A resolved position is worth keeping even for a single image: the crosshair can still
  // locate it in the chat (stepping controls only render when there is more than one).
  const gallery = options?.gallery && options.gallery.index >= 0 ? options.gallery : undefined;
  current = { src, alt: options?.alt, gallery };
  emit();
  try {
    if (presentState(FLOAT_KEY).startsWith("docked:")) present(FLOAT_KEY, "open");
    else present(FLOAT_KEY, "float");
  } catch { /* 状态机异常不阻塞（当前图已入 state，gate 恢复即渲染） */ }
  return true;
}

export function closeImagePreview(): void {
  try { present(FLOAT_KEY, "close"); } catch { /* ignore */ }
}

/** Step the conversation image sequence by one (no-op past the ends or without a gallery). */
function stepImage(delta: -1 | 1): void {
  const gallery = current?.gallery;
  if (!gallery) return;
  const index = gallery.index + delta;
  const item = gallery.items[index];
  if (!item) return;
  current = { src: item.src, alt: item.alt, gallery: { items: gallery.items, index } };
  emit();
}

/** "3/12 · message #18" for the current image (null = no gallery / unresolved). */
function galleryLabel(img: CurrentImage): string | null {
  const gallery = img.gallery;
  if (!gallery) return null;
  const item = gallery.items[gallery.index];
  if (!item) return null;
  return (gallery.index + 1) + "/" + gallery.items.length + " · " + t("消息 #{n}", { n: item.messageIndex + 1 });
}

/** ←/→ step the sequence while a preview face is open (inputs and editable areas keep their keys). */
function useGalleryArrowKeys(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
      e.preventDefault();
      e.stopPropagation();
      stepImage(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active]);
}

/** Close the viewer and ask the chat to scroll to this image's message. */
function locateCurrentImage(): void {
  const gallery = current?.gallery;
  const item = gallery ? gallery.items[gallery.index] : null;
  if (!item?.entryId) return;
  try {
    window.dispatchEvent(new CustomEvent(LOCATE_MESSAGE_EVENT, {
      detail: { entryId: item.entryId, messageIndex: item.messageIndex, src: item.src, imageIndex: item.imageIndex },
    }));
  } catch { /* the host listener is best-effort */ }
  closeImagePreview();
}

/** Left/right step buttons + the position label, shared by the float and dock faces. */
function GalleryNav({ img }: { img: CurrentImage }) {
  const gallery = img.gallery;
  const label = galleryLabel(img);
  if (!gallery || !label) return null;
  const item = gallery.items[gallery.index];
  const canLocate = !!item?.entryId;
  const multi = gallery.items.length > 1;
  const arrow = (dir: -1 | 1, disabled: boolean) => ({
    position: "absolute" as const, top: "50%", transform: "translateY(-50%)",
    left: dir < 0 ? 12 : undefined, right: dir > 0 ? 12 : undefined,
    width: 36, height: 48, display: "inline-flex", alignItems: "center", justifyContent: "center",
    border: "1px solid rgba(255,255,255,0.22)", borderRadius: 10,
    background: "rgba(0,0,0,0.42)", color: "#fff", fontSize: 22, lineHeight: 1,
    cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.25 : 0.85,
    fontFamily: "inherit", padding: 0, zIndex: 6,
  });
  const chip = {
    position: "absolute" as const, top: 10, left: "50%", transform: "translateX(-50%)", zIndex: 6,
    display: "flex", alignItems: "center", gap: 6, pointerEvents: "none" as const,
  };
  const locateBtn = {
    pointerEvents: "auto" as const, display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 24, height: 22, padding: 0, border: "1px solid rgba(255,255,255,0.22)", borderRadius: 10,
    background: "rgba(0,0,0,0.38)", color: "rgba(255,255,255,0.85)", fontSize: 13, lineHeight: 1,
    cursor: "pointer", fontFamily: "inherit",
  };
  return (
    <>
      {multi ? (
        <>
          <button type="button" aria-label={t("上一个图片")} title={t("上一个图片")} disabled={gallery.index <= 0}
            onClick={(e) => { e.stopPropagation(); stepImage(-1); }} style={arrow(-1, gallery.index <= 0)}>‹</button>
          <button type="button" aria-label={t("下一个图片")} title={t("下一个图片")} disabled={gallery.index >= gallery.items.length - 1}
            onClick={(e) => { e.stopPropagation(); stepImage(1); }} style={arrow(1, gallery.index >= gallery.items.length - 1)}>›</button>
        </>
      ) : null}
      <div style={chip}>
        {canLocate ? (
          <button type="button" aria-label={t("定位到消息")} title={t("定位到消息")}
            onClick={(e) => { e.stopPropagation(); locateCurrentImage(); }} style={locateBtn}>⌖</button>
        ) : null}
        {multi ? (
          <span style={{ color: "rgba(255,255,255,0.78)", fontSize: 11, fontFamily: "var(--font-mono, ui-monospace, monospace)",
              background: "rgba(0,0,0,0.38)", padding: "2px 8px", borderRadius: 10, whiteSpace: "nowrap" }}>
            {label}
          </span>
        ) : null}
      </div>
    </>
  );
}

/* ── 关闭即忘：任何路径关闭（✕/遮罩/宿主 TabBar ✕/⋮）→ 清形态偏好，下次默认浮窗 ── */
if (typeof window !== "undefined") {
  try {
    window.addEventListener("piwe-float-present-change", ((e: CustomEvent<{ key?: string; state?: string }>) => {
      const d = (e as CustomEvent<{ key?: string; state?: string }>).detail;
      if (!d || d.state !== "closed" || d.key !== FLOAT_KEY) return;
      clearDockPref(FLOAT_KEY);
    }) as EventListener);
  } catch { /* ignore */ }
}

/** 当前图订阅（浮窗/停靠两面共用单例 current）。 */
function useCurrentImage(): CurrentImage | null {
  const [img, setImg] = useState<CurrentImage | null>(current);
  useEffect(() => {
    const l = () => setImg(current);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return img;
}

/** The previewed image as a File for the composer (data URL or same-origin URL). */
async function imageFileOf(src: string, name: string, fallbackMime: string): Promise<File> {
  const res = await fetch(src);
  if (!res.ok) throw new Error("image fetch failed: " + res.status);
  const blob = await res.blob();
  return new File([blob], name, { type: blob.type || fallbackMime });
}

/** 统一查看器（两面共用内容；容器由调用方给 flex 高度）。 */
function CurrentViewer({ img }: { img: CurrentImage }) {
  const altText = (img.alt || "").trim() || "image";
  const ext = guessImageExt(img.src) || "png";
  // 下载名：alt 本身像文件名（含扩展名）则沿用；否则按 src 类型补 image.<ext>
  const downloadName = altText.includes(".") ? altText : "image." + ext;
  // @ mention: attach the image (same download name) to the composer, no send; feedback fades after 1.8s
  const [mentionFb, setMentionFb] = useState<string | null>(null);
  const fbTimerRef = useRef<any>(null);
  useEffect(() => () => { if (fbTimerRef.current) clearTimeout(fbTimerRef.current); }, []);
  const showFeedback = (text: string) => {
    setMentionFb(text);
    if (fbTimerRef.current) clearTimeout(fbTimerRef.current);
    fbTimerRef.current = setTimeout(() => { fbTimerRef.current = null; setMentionFb(null); }, 1800);
  };
  const mention = async (): Promise<boolean> => {
    try {
      const file = await imageFileOf(img.src, downloadName, "image/" + ext);
      const ok = addImages([file]);
      showFeedback(ok ? t("已插入输入框，未发送") : t("没有可用的聊天输入框"));
      return ok;
    } catch {
      showFeedback(t("加入输入框失败"));
      return false;
    }
  };
  return (
    <>
      <ImageViewer
        src={img.src}
        displayName={altText}
        downloadName={downloadName}
        fileSize={estimateDataUrlBytes(img.src)}
        onMention={mention}
      />
      {mentionFb ? (
        <div style={{ position: "absolute", bottom: 64, left: "50%", transform: "translateX(-50%)", zIndex: 7,
            padding: "5px 12px", borderRadius: 999, background: "rgba(0,0,0,0.62)", color: "#fff",
            fontSize: 12, whiteSpace: "nowrap", pointerEvents: "none" }}>
          {mentionFb}
        </div>
      ) : null}
    </>
  );
}

function titleOf(img: CurrentImage): string {
  return (img.alt || "").trim() || t("图片预览");
}

/** 浮窗面（dialogs 插槽 item；gate = floating）。 */
export function ImageFloatFace() {
  const open = useGate(FLOAT_KEY, "float");
  const img = useCurrentImage();
  useGalleryArrowKeys(open && !!img);
  // ESC 关闭（capture：仅浮窗打开期间吃掉 ESC，不落入宿主全局快捷键）
  useEffect(() => {
    if (!open || !img) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeImagePreview();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, img]);
  if (!open || !img) return null;
  return (
    <div
      style={{ position: "fixed", inset: 0, zIndex: 311, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}
      onClick={closeImagePreview}
    >
      <div
        data-ext-float="1"
        data-ext-float-key={FLOAT_KEY}
        data-ext-float-full="1"
        data-ext-float-keepmask="1"
        data-ext-float-dock="right-panel"
        data-ext-float-dock-default="right-panel"
        style={{
          position: "fixed", width: "min(1100px, 94vw)", height: "min(760px, 88vh)",
          display: "flex", flexDirection: "column", overflow: "hidden",
          background: "var(--bg-panel, #1a1a1a)", border: "1px solid var(--border, #444)",
          borderRadius: 12, boxShadow: "0 18px 60px rgba(0,0,0,0.4)", color: "var(--text, #ddd)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px 6px", flexShrink: 0 }}>
          <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={titleOf(img)}>
            <span style={{ display: "inline-flex", verticalAlign: "-3px", marginRight: 6 }}><FileTypeIcon name={titleOf(img)} size={14} /></span>
            {middleEllipsisName(titleOf(img), 32)}
          </h3>
          {/* External image-viewer actions via editor-image-action topic (e.g. share).
              icon: plain string renders as text; { svg } renders as a 13px currentColor
              line icon (same form manifest declarative icons use). */}
          {getTopicItems<{ id: string; label: string; icon?: string | { svg: string }; onClick: (img: { src: string; alt: string }) => void }>("editor-image-action").map((a) => (
            <button key={a.id} type="button" title={a.label} aria-label={a.label}
              onClick={() => a.onClick({ src: img.src, alt: titleOf(img) })}
              style={{ background: "none", border: "none", color: "var(--text-muted, #888)", cursor: "pointer", fontSize: 13, padding: "2px 8px", fontFamily: "inherit", display: "inline-flex", alignItems: "center" }}
            >
              {a.icon && typeof a.icon === "object" && typeof a.icon.svg === "string" ? (
                <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}
                  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: a.icon.svg }} />
              ) : (a.icon as string) || "↗"}
            </button>
          ))}
          <button
            type="button" aria-label={t("关闭")} title={t("关闭")} onClick={closeImagePreview}
            style={{ background: "none", border: "none", color: "var(--text-muted, #888)", cursor: "pointer", fontSize: 14, padding: "2px 8px", fontFamily: "inherit" }}
          >✕</button>
        </div>
        <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
          <CurrentViewer img={img} />
          <GalleryNav img={img} />
        </div>
      </div>
    </div>
  );
}

/** 右栏停靠面（rightFileDock 插槽 item；gate = docked:right-panel）。
 *  chrome="tab"：无头行——页签 ⇱（位置菜单）/✕ 由宿主 TabBar 承担（文件 face 同款）。 */
export function ImageDockRightFace() {
  const open = useGate(FLOAT_KEY, { dock: "right-panel" });
  const img = useCurrentImage();
  useGalleryArrowKeys(open && !!img);
  if (!open || !img) return null;
  return (
    <DockBody
      itemKey={FLOAT_KEY}
      chrome="tab"
      kind="dockable"
      zones={["right-panel"]}
      defaultZone="right-panel"
      title={titleOf(img)}
      onClose={closeImagePreview}
    >
      <div style={{ position: "absolute", inset: 0 }}>
        <CurrentViewer img={img} />
        <GalleryNav img={img} />
      </div>
    </DockBody>
  );
}
