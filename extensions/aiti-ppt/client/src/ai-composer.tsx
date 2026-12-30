/**
 * Shared PPT AI composer (main panel bottom bar + web editor footer).
 * Mirrors the composer input surface used by the chat window / new-session draft pad:
 * uncontrolled textarea (IME-safe), images, .pi-attachments uploads with @ mentions,
 * clipboard paste, voice affix, and the aiti-ai-input suggestion surface markers.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChangeEvent, ClipboardEvent, DragEvent, ReactNode } from "react";
import { apiUrl, createPortal, ensureMaterialized, extSvc, onExtServiceChange } from "./host-shim";
import {
  MAX_COMPOSER_IMAGES,
  MAX_COMPOSER_IMAGE_BYTES,
  attachmentMentionsFromUpload,
  composerEnterAction,
  dataUrlToImage,
  insertAtSelection,
  isImageFile,
  mergeComposerImages,
  uploadErrorsText,
  type ComposerImage,
  type UploadResponse,
} from "./ai-composer-utils";

export type ComposerSubmitResult = boolean | { ok: boolean; error?: string };

export interface PptAiComposerProps {
  surface: string;
  cwd?: string;
  placeholder?: string;
  busy?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  header?: ReactNode;
  maxTextHeight?: number;
  onSubmit: (text: string, images: ComposerImage[]) => Promise<ComposerSubmitResult> | ComposerSubmitResult;
}

/** Write a textarea value through the native setter AND resync React's value tracker (same as draft-pad). */
function writeTextareaValue(ta: HTMLTextAreaElement, nextValue: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  if (descriptor?.set) descriptor.set.call(ta, nextValue);
  else ta.value = nextValue;
  const tracker = (ta as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker;
  tracker?.setValue(nextValue);
}

/** Notify document-level composer listeners (aiti-ai-input suggestion/ghost) about a programmatic write. */
function notifyComposerWritten(ta: HTMLTextAreaElement): void {
  try { ta.dispatchEvent(new Event("input", { bubbles: true })); } catch { /* ignore */ }
}

/**
 * Give the uncontrolled textarea its dirty flag like a real keystroke so React never
 * rewrites the mount-time defaultValue over a programmatically written value.
 */
function markTextareaDirty(ta: HTMLTextAreaElement): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  const setValue = descriptor?.set;
  if (!setValue) return;
  const value = ta.value;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const scrollTop = ta.scrollTop;
  setValue.call(ta, `${value}\u200b`);
  setValue.call(ta, value);
  ta.scrollTop = scrollTop;
  if (document.activeElement === ta && start !== null && end !== null) {
    try { ta.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length)); } catch { /* ignore */ }
  }
}

function resizeTextarea(ta: HTMLTextAreaElement | null, maxHeight: number): void {
  if (!ta) return;
  try {
    if (!ta.value) {
      ta.style.height = "36px";
      ta.style.overflowY = "hidden";
      return;
    }
    ta.style.height = "auto";
    const next = Math.min(maxHeight, Math.max(36, ta.scrollHeight));
    ta.style.height = next + "px";
    ta.style.overflowY = ta.scrollHeight > maxHeight ? "auto" : "hidden";
  } catch { /* ignore */ }
}

function fileToImage(file: File): Promise<ComposerImage | null> {
  if (!isImageFile(file) || file.size > MAX_COMPOSER_IMAGE_BYTES) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(dataUrlToImage(String(reader.result || ""), file.type));
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

async function uploadComposerAttachments(files: File[], cwd: string): Promise<UploadResponse> {
  const form = new FormData();
  for (const file of files) {
    form.append("files", file, file.name);
    form.append("paths", file.name);
  }
  form.append("directory", `${cwd.replace(/[\\/]+$/, "")}/.pi-attachments`);
  const response = await fetch(apiUrl("/api/files/upload?conflict=skip&ensure=1"), { method: "POST", body: form });
  const data = (await response.json().catch(() => null)) as UploadResponse | null;
  if (response.status !== 200 && response.status !== 207) {
    throw new Error(data?.error ?? `HTTP ${response.status}`);
  }
  return data ?? {};
}

function ComposerLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      try { event.preventDefault(); event.stopPropagation(); } catch { /* ignore */ }
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  const node = (
    <div
      className="ppt-ac-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={onClose}
    >
      <img
        src={src}
        alt={alt}
        onClick={(event: any) => event.stopPropagation()}
      />
      <button
        type="button"
        className="ppt-ac-lightbox-x"
        aria-label="关闭图片预览"
        title="关闭"
        onClick={(event: any) => { event.stopPropagation(); onClose(); }}
      >
        ×
      </button>
    </div>
  );
  return createPortal(node, document.body) as any;
}

function AcIcon({ name, size = 15 }: { name: string; size?: number }) {
  const paths: Record<string, string[]> = {
    x: ["M18 6 6 18", "m6 6 12 12"],
    image: ["M3 3h18v18H3z", "M8.5 8.5h.01", "m21 15-4.5-4.5L5 21"],
    paperclip: ["M21.4 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"],
    clipboard: ["M8 2h8v4H8z", "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"],
    send: ["M12 19V5", "m5 12 7-7 7 7"],
    layers: ["m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z", "m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65", "m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"],
    page: ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z", "M8 8h8", "M8 12h8", "M8 16h5"],
    check: ["M20 6 9 17l-5-5"],
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {(paths[name] || []).map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}

/** Scope selector: desktop keeps the native select; narrow screens swap it for an icon button + popover menu. */
export function PptScopePicker(props: {
  scope: "deck" | "page";
  current: number;
  total: number;
  onChange: (scope: "deck" | "page") => void;
}) {
  const { scope, current, total, onChange } = props;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const totalSafe = Math.max(1, Number(total) || 1);
  const curSafe = Math.max(0, Math.min(totalSafe - 1, Number(current) || 0));
  const label = scope === "page" ? `当前页 · 第 ${curSafe + 1} 页` : "整份演示";

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (rootRef.current && target && rootRef.current.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      try { btnRef.current?.focus(); } catch { /* ignore */ }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const pick = (next: "deck" | "page"): void => {
    setOpen(false);
    if (next !== scope) onChange(next);
    requestAnimationFrame(() => { try { btnRef.current?.focus(); } catch { /* ignore */ } });
  };

  return (
    <div className="ppt-scope-picker" ref={rootRef}>
      <select
        className="ppt-ai-scope"
        aria-label="AI 修改范围"
        title="AI 修改范围"
        value={scope}
        onChange={(e: any) => onChange((e.target as HTMLSelectElement).value as "deck" | "page")}
      >
        <option value="deck">整份演示</option>
        <option value="page">当前页 · 第 {curSafe + 1} 页</option>
      </select>
      <button
        ref={btnRef}
        type="button"
        className="ppt-ai-scope-icon"
        title={`AI 修改范围：${label}`}
        aria-label={`AI 修改范围：${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <AcIcon name={scope === "page" ? "page" : "layers"} size={16} />
      </button>
      {open ? (
        <div className="ppt-scope-menu" role="menu" aria-label="AI 修改范围">
          <button
            type="button"
            className={"ppt-scope-item" + (scope === "page" ? " on" : "")}
            role="menuitemradio"
            aria-checked={scope === "page"}
            onClick={() => pick("page")}
          >
            <span className="ppt-scope-item-ic"><AcIcon name="page" size={15} /></span>
            <span className="ppt-scope-item-text"><b>当前页</b><small>只改第 {curSafe + 1} 页</small></span>
            <span className="ppt-scope-check">{scope === "page" ? <AcIcon name="check" size={14} /> : null}</span>
          </button>
          <button
            type="button"
            className={"ppt-scope-item" + (scope === "deck" ? " on" : "")}
            role="menuitemradio"
            aria-checked={scope === "deck"}
            onClick={() => pick("deck")}
          >
            <span className="ppt-scope-item-ic"><AcIcon name="layers" size={15} /></span>
            <span className="ppt-scope-item-text"><b>整份演示</b><small>修改全部 {totalSafe} 页</small></span>
            <span className="ppt-scope-check">{scope === "deck" ? <AcIcon name="check" size={14} /> : null}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function PptAiComposer(props: PptAiComposerProps) {
  const { surface, cwd = "", placeholder = "告诉 AI 怎么改，支持图片与附件", busy = false, disabled = false, disabledReason, header, maxTextHeight = 120, onSubmit } = props;
  const [text, setText] = useState("");
  const [images, setImages] = useState<ComposerImage[]>([]);
  const imagesRef = useRef<ComposerImage[]>([]);
  const [notice, setNotice] = useState<{ kind: "info" | "err"; text: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [, setSvcTick] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const pendingInsertRef = useRef("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      if (mountedRef.current) setNotice((cur) => (cur === notice ? null : cur));
    }, 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Re-render when the optional voice service arrives after this extension mounted.
  useEffect(() => onExtServiceChange((key: string) => {
    if (key === "aiti-ai-input.voice") setSvcTick((v) => v + 1);
  }), []);

  useLayoutEffect(() => {
    resizeTextarea(textareaRef.current, maxTextHeight);
  }, [maxTextHeight]);

  const pushNotice = (textValue: string, kind: "info" | "err" = "info"): void => {
    if (mountedRef.current) setNotice({ kind, text: textValue });
  };

  const setImagesBoth = (next: ComposerImage[]): void => {
    imagesRef.current = next;
    setImages(next);
  };

  const insertText = (insert: string): void => {
    if (!insert) return;
    if (isComposingRef.current) {
      pendingInsertRef.current += insert;
      return;
    }
    const ta = textareaRef.current;
    const current = ta ? ta.value : text;
    const start = ta?.selectionStart ?? current.length;
    const end = ta?.selectionEnd ?? start;
    const next = insertAtSelection(current, start, end, insert);
    if (ta) {
      writeTextareaValue(ta, next.text);
      markTextareaDirty(ta);
      notifyComposerWritten(ta);
      resizeTextarea(ta, maxTextHeight);
    }
    setText(next.text);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try { el.setSelectionRange(next.caret, next.caret); } catch { /* ignore */ }
    });
  };

  const addImages = (added: ComposerImage[]): void => {
    if (added.length === 0) return;
    const cur = imagesRef.current;
    const merged = mergeComposerImages(cur, added, MAX_COMPOSER_IMAGES);
    if (merged === cur) {
      if (cur.length >= MAX_COMPOSER_IMAGES) pushNotice(`最多添加 ${MAX_COMPOSER_IMAGES} 张图片`);
      return;
    }
    setImagesBoth(merged);
    if (cur.length + added.length > MAX_COMPOSER_IMAGES) pushNotice(`最多添加 ${MAX_COMPOSER_IMAGES} 张图片`);
  };

  const removeImage = (index: number): void => {
    setImagesBoth(imagesRef.current.filter((_, i) => i !== index));
  };

  const handleFiles = (files: File[]): void => {
    if (files.length === 0 || disabled) return;
    const imageFiles = files.filter((file) => isImageFile(file));
    const docFiles = files.filter((file) => !isImageFile(file));
    void (async () => {
      if (imageFiles.length > 0) {
        const imgs = (await Promise.all(imageFiles.map(fileToImage))).filter((img): img is ComposerImage => img !== null);
        if (imgs.length < imageFiles.length) {
          pushNotice(`${imageFiles.length - imgs.length} 张图片未添加（仅支持图片且单张不超过 10MB）`, "err");
        }
        addImages(imgs);
      }
      if (docFiles.length > 0) {
        if (!cwd) {
          pushNotice("未找到工作目录，无法上传附件", "err");
          return;
        }
        setUploading((n) => n + 1);
        try {
          const result = await uploadComposerAttachments(docFiles, cwd);
          const mentions = attachmentMentionsFromUpload(result);
          if (mentions) insertText(mentions);
          const errText = uploadErrorsText(result);
          if (errText) {
            pushNotice(`附件上传失败：${errText}`, "err");
          } else {
            const count = (result.uploaded?.length ?? 0) + (result.skipped?.length ?? 0);
            if (count > 0) pushNotice(`已上传 ${count} 个附件并插入引用`);
          }
        } catch (error) {
          pushNotice(`附件上传失败：${(error as Error)?.message || String(error)}`, "err");
        } finally {
          if (mountedRef.current) setUploading((n) => Math.max(0, n - 1));
        }
      }
    })();
  };

  const onImagePick = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length > 0) handleFiles(files);
  };

  const onFilePick = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length > 0) handleFiles(files);
  };

  const pasteFromClipboard = async (): Promise<void> => {
    setNotice(null);
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard) {
      pushNotice("无法读取剪贴板，请用 Ctrl+V 直接粘贴", "err");
      return;
    }
    try {
      if (typeof (clipboard as any).read === "function") {
        const items = await (clipboard as any).read();
        const imgs: ComposerImage[] = [];
        const texts: string[] = [];
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith("image/")) {
              const blob = await item.getType(type);
              const img = await fileToImage(new File([blob], "clipboard-image", { type }));
              if (img) imgs.push(img);
            } else if (type === "text/plain") {
              const blob = await item.getType(type);
              texts.push(await blob.text());
            }
          }
        }
        if (imgs.length > 0) addImages(imgs);
        if (texts.length > 0) insertText(texts.join("\n"));
        if (imgs.length === 0 && texts.length === 0) pushNotice("剪贴板中没有可粘贴的图片或文本");
        return;
      }
      if (typeof (clipboard as any).readText === "function") {
        const pasted = await (clipboard as any).readText();
        if (pasted) insertText(pasted);
        else pushNotice("剪贴板为空");
        return;
      }
      pushNotice("无法读取剪贴板，请用 Ctrl+V 直接粘贴", "err");
    } catch {
      pushNotice("无法读取剪贴板，请用 Ctrl+V 直接粘贴", "err");
    }
  };

  const openPreview = async (src: string, alt: string): Promise<void> => {
    type PreviewSvc = { open?: (src: string, opts?: { alt?: string }) => boolean };
    const tryOpen = (): boolean => {
      const open = extSvc<PreviewSvc>("aiti-editor.image-preview")?.open;
      return typeof open === "function" && open(src, { alt }) !== false;
    };
    if (tryOpen()) return;
    const pending = ensureMaterialized("aiti-editor");
    if (pending) {
      try {
        await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 1500))]);
      } catch { /* extension unavailable: use the built-in lightbox */ }
      if (tryOpen()) return;
    }
    setLightbox({ src, alt });
  };

  const uploadingNow = uploading > 0;
  const busyNow = busy || sending;
  const hasContent = Boolean(text.trim()) || images.length > 0;
  const canSubmit = !disabled && !busyNow && !uploadingNow && hasContent;
  const controlsDisabled = disabled || busyNow;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    const ta = textareaRef.current;
    const instruction = String(ta ? ta.value : text).trim();
    const imgs = imagesRef.current.slice();
    if (!instruction && imgs.length === 0) return;
    setSending(true);
    setNotice(null);
    try {
      const res = await onSubmit(instruction, imgs);
      const ok = typeof res === "boolean" ? res : !!res?.ok;
      if (!ok) {
        const err = typeof res === "object" && res && res.error ? res.error : "发送失败，请稍后重试";
        pushNotice(err, "err");
        return;
      }
      const el = textareaRef.current;
      if (el) {
        writeTextareaValue(el, "");
        markTextareaDirty(el);
        notifyComposerWritten(el);
        resizeTextarea(el, maxTextHeight);
      }
      setText("");
      pendingInsertRef.current = "";
      setImagesBoth([]);
    } catch (error) {
      pushNotice("发送失败：" + ((error as Error)?.message || String(error)), "err");
    } finally {
      if (mountedRef.current) setSending(false);
    }
  };

  const clearAll = (): void => {
    if (disabled || busyNow) return;
    const el = textareaRef.current;
    if (el) {
      writeTextareaValue(el, "");
      markTextareaDirty(el);
      notifyComposerWritten(el);
      resizeTextarea(el, maxTextHeight);
    }
    setText("");
    pendingInsertRef.current = "";
    setImagesBoth([]);
    setNotice(null);
    el?.focus();
  };

  const onKeyDown = (event: any): void => {
    if (event.defaultPrevented) return;
    const native = event.nativeEvent || {};
    const action = composerEnterAction({
      key: String(event.key || ""),
      shiftKey: !!event.shiftKey,
      composing: isComposingRef.current,
      nativeComposing: !!native.isComposing,
      keyCode: Number(native.keyCode) || 0,
      msSinceCompositionEnd: lastCompositionEndAtRef.current ? Date.now() - lastCompositionEndAtRef.current : -1,
    });
    if (action === "swallow") {
      event.preventDefault();
      return;
    }
    if (action === "send") {
      event.preventDefault();
      void submit();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (disabled) return;
    const files: File[] = [];
    for (const item of Array.from(event.clipboardData?.items ?? [])) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length === 0) return; // plain text keeps native paste behavior
    event.preventDefault();
    handleFiles(files);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (disabled) return;
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (!types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    const related = event.relatedTarget as Node | null;
    if (related && rootRef.current?.contains(related)) return;
    setDragOver(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (!types.includes("Files")) return;
    event.preventDefault();
    setDragOver(false);
    if (disabled) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) handleFiles(files);
  };

  const onCompositionStart = (): void => {
    isComposingRef.current = true;
  };

  const onCompositionEnd = (event: any): void => {
    isComposingRef.current = false;
    lastCompositionEndAtRef.current = Date.now();
    const el = event.currentTarget as HTMLTextAreaElement;
    setText(el.value);
    resizeTextarea(el, maxTextHeight);
    const pending = pendingInsertRef.current;
    if (pending) {
      pendingInsertRef.current = "";
      requestAnimationFrame(() => insertText(pending));
    }
  };

  const onChange = (event: any): void => {
    const el = event.target as HTMLTextAreaElement;
    setText(el.value);
    resizeTextarea(el, maxTextHeight);
  };

  const voiceRender = extSvc<{ renderAffix?: () => unknown }>("aiti-ai-input.voice")?.renderAffix;
  const voiceBtn = typeof voiceRender === "function" ? (voiceRender() as ReactNode) : null;

  const toolBtn = (label: string, icon: ReactNode, onClick: () => void, disabledNow: boolean, extraClass = "") => (
    <button
      type="button"
      className={"ppt-ac-btn" + (extraClass ? " " + extraClass : "")}
      title={label}
      aria-label={label}
      disabled={disabledNow}
      onClick={onClick}
    >
      {icon}
    </button>
  );

  return (
    <div
      ref={rootRef}
      className={"ppt-ac" + (dragOver ? " drag" : "")}
      data-composer-surface={surface}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {header ? <div className="ppt-ac-header">{header}</div> : null}
      {/* Local anchor for aiti-ai-input's suggestion bar / ghost text. Keep it before
          the input box so its negative-margin overlay floats above the composer. */}
      <div data-ac-bar="1" style={{ display: "none", width: "100%" }} />
      <div className="ppt-ac-box">
        {dragOver ? <div className="ppt-ac-drop">松开以添加图片 / 附件</div> : null}
        {images.length > 0 ? (
          <div className="ppt-ac-images">
            {images.map((image, index) => {
              const src = `data:${image.mimeType};base64,${image.data}`;
              const alt = `图片 ${index + 1}`;
              return (
                <span key={image.mimeType + index} className="ppt-ac-thumb">
                  <img src={src} alt={alt} title="点击预览" onClick={() => { void openPreview(src, alt); }} />
                  <button
                    type="button"
                    className="ppt-ac-thumb-x"
                    aria-label={`移除${alt}`}
                    title="移除图片"
                    onClick={() => removeImage(index)}
                  >
                    <AcIcon name="x" size={10} />
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}
        <div className="ppt-ac-line">
          <textarea
            ref={textareaRef}
            className="ppt-ac-ta"
            data-chat-input="1"
            rows={1}
            defaultValue=""
            placeholder={placeholder}
            aria-label={placeholder}
            disabled={disabled || busyNow}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
          />
          <div className="ppt-ac-tools">
            {toolBtn("清空输入", <AcIcon name="x" size={14} />, clearAll, controlsDisabled || !hasContent, "danger")}
            {voiceBtn ? (
              <span
                className="ppt-ac-voice"
                style={disabled ? { opacity: 0.4, pointerEvents: "none" } : undefined}
              >
                {voiceBtn}
              </span>
            ) : null}
            {toolBtn(
              `添加图片（${images.length}/${MAX_COMPOSER_IMAGES}）`,
              <AcIcon name="image" size={15} />,
              () => imageInputRef.current?.click(),
              controlsDisabled,
            )}
            {toolBtn(
              "添加附件（上传到 .pi-attachments 并插入 @ 引用）",
              <AcIcon name="paperclip" size={15} />,
              () => fileInputRef.current?.click(),
              controlsDisabled,
            )}
            {toolBtn(
              "粘贴剪贴板内容",
              <AcIcon name="clipboard" size={15} />,
              () => { void pasteFromClipboard(); },
              controlsDisabled,
            )}
            <button
              type="button"
              className="ppt-ac-send"
              disabled={!canSubmit}
              aria-label={busyNow ? "发送中…" : uploadingNow ? "上传中…" : "发给 AI"}
              title={disabledReason && disabled ? disabledReason : "发给 AI"}
              onClick={() => { void submit(); }}
            >
              <AcIcon name="send" size={13} />
              <span className="ppt-ac-send-label">{busyNow ? "发送中…" : uploadingNow ? "上传中…" : "发给 AI"}</span>
              <span className="ppt-ac-send-short">{busyNow || uploadingNow ? "…" : "AI"}</span>
            </button>
          </div>
        </div>
      </div>
      {disabled && disabledReason ? <div className="ppt-ac-reason">{disabledReason}</div> : null}
      {uploadingNow ? <div className="ppt-ac-notice" role="status">附件上传中…</div> : null}
      {notice ? (
        <div className={"ppt-ac-notice" + (notice.kind === "err" ? " err" : "")} role={notice.kind === "err" ? "alert" : "status"}>
          {notice.text}
        </div>
      ) : null}
      <input ref={imageInputRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={onImagePick} />
      <input ref={fileInputRef} type="file" multiple style={{ display: "none" }} onChange={onFilePick} />
      {lightbox ? (
        <ComposerLightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />
      ) : null}
    </div>
  );
}
