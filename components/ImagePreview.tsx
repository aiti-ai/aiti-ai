"use client";

import { useEffect, useRef, useState } from "react";
import { useBackToClose } from "@/hooks/useBackToClose";
import { useI18n } from "@/hooks/useI18n";
import { openImageInEditorViewer, type ImageGalleryPayload } from "./editor-image-preview.ts";
import { useImageGallery } from "./ImageGalleryContext.tsx";
import { resolveGalleryIndex } from "@/lib/message-image-gallery";

interface ImagePreviewProps {
  src: string;
  alt?: string;
  /** Entry id of the message carrying this image: lets the viewer open at the matching
   *  position in the conversation's image sequence (absent for composer/markdown images). */
  galleryEntryId?: string;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export function ImagePreview({ src, alt = "", galleryEntryId, children, className, style }: ImagePreviewProps) {
  const { t } = useI18n();
  const galleryOf = useImageGallery();
  const previewLabel = t("chat.previewImage");
  const triggerLabel = alt.trim() ? `${previewLabel}: ${alt}` : previewLabel;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // Click → the file-editor extension's unified viewer (floating dialog; lazily-loaded
  // extensions are materialized first); if the extension is unavailable → the upstream native lightbox.
  // The conversation's image sequence rides along so the viewer can step prev/next and
  // show which message the current image belongs to (read on click: no re-render cost).
  const openPreview = () => {
    const items = galleryOf?.() ?? [];
    const gallery: ImageGalleryPayload | undefined = items.length > 0
      ? { items, index: resolveGalleryIndex(items, { entryId: galleryEntryId, src }) }
      : undefined;
    void openImageInEditorViewer(src, { alt, gallery }).then((handled) => {
      if (!handled) setOpen(true);
    });
  };

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = triggerRef.current;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    closeButtonRef.current?.focus({ preventScroll: true });

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
      if (trigger?.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const closePreview = () => {
    if (dialogRef.current?.open) dialogRef.current.close();
    setOpen(false);
  };
  useBackToClose(open, closePreview);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={className}
        style={{
          display: "block",
          padding: 0,
          border: "none",
          background: "none",
          color: "inherit",
          cursor: "zoom-in",
          ...style,
        }}
        onClick={openPreview}
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={previewLabel}
      >
        {children}
      </button>
      {open && (
        <dialog
          ref={dialogRef}
          className="image-preview-dialog"
          aria-label={t("chat.previewImage")}
          onCancel={(event) => {
            event.preventDefault();
            event.stopPropagation();
            closePreview();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closePreview();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) closePreview();
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="image-preview-image motion-open-dialog" src={src} alt={alt} />
          <button
            ref={closeButtonRef}
            type="button"
            className="image-preview-close"
            onClick={closePreview}
            aria-label={t("chat.close")}
            title={t("chat.close")}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </dialog>
      )}
    </>
  );
}
