"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { getFileName } from "@/lib/file-paths";
import { fileChipMenuItems } from "@/lib/context-menu-items";
import type { WrittenFile } from "@/lib/turn-written-files";
import { getFileIcon } from "./FileIcons.tsx";
import { CheckIcon, CopyIcon } from "./SidebarIcons.tsx";
import { useContextMenu, useContextMenuTrigger } from "./ContextMenu.tsx";

/**
 * Lists the files a turn actually wrote, as chips that open each one in the
 * preview pane, each with a button that copies its absolute path. Entries come
 * from the turn's successful `write`/`edit` tool calls — the reply text is
 * never scanned for paths.
 *
 * A right-click (or long press) on a chip opens the same file actions as the
 * `⋯` menus elsewhere: open, copy path, copy relative path, show in the tree.
 */
export function TurnWrittenFiles({ files, onOpenFile, onRevealFile, cwd }: {
  files: WrittenFile[];
  onOpenFile?: (filePath: string) => void;
  onRevealFile?: (filePath: string) => void;
  cwd?: string;
}) {
  const { t } = useI18n();
  const menu = useContextMenu();
  const target = useRef<{ filePath: string; element: HTMLElement } | null>(null);
  // Touch long press stays with the browser (same ruling as message file chips): on a
  // phone it selects the path text instead of popping the menu over the selection.
  const trigger = useContextMenuTrigger(menu.open, () => {
    const current = target.current;
    if (!current) return null;
    const items = fileChipMenuItems(current.filePath, t, { cwd, onOpen: onOpenFile, onReveal: onRevealFile });
    if (items.length === 0) return null;
    return { items, opts: { ariaLabel: t("ctx.aria.file"), surface: "file-chip", element: current.element } };
  }, { touchLongPress: false });
  if (files.length === 0) return null;

  return (
    <div aria-label={t("chat.filesWritten")} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 6 }}>
      {files.map(({ filePath }) => {
        const name = getFileName(filePath);
        return (
          <span
            key={filePath}
            data-ctx-surface="file-chip"
            data-file-path={filePath}
            onContextMenu={(event) => {
              target.current = { filePath, element: event.currentTarget };
              trigger.onContextMenu(event);
            }}
            onPointerDown={(event) => {
              target.current = { filePath, element: event.currentTarget };
              trigger.onPointerDown(event);
            }}
            onPointerMove={trigger.onPointerMove}
            onPointerUp={trigger.onPointerUp}
            onPointerCancel={trigger.onPointerCancel}
            style={{
              display: "inline-flex",
              alignItems: "stretch",
              fontSize: 12,
              fontFamily: "var(--font-mono)",
              color: "var(--text)",
              background: "var(--bg-subtle)",
              border: "1px solid var(--border)",
              borderRadius: 6,
            }}
          >
            <button
              type="button"
              title={filePath}
              aria-label={t("chat.openWrittenFile", { name })}
              onClick={() => onOpenFile?.(filePath)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "2px 6px 2px 8px",
                fontFamily: "inherit",
                fontSize: "inherit",
                lineHeight: "inherit",
                color: "inherit",
                background: "none",
                border: "none",
                borderRadius: "5px 0 0 5px",
                cursor: "pointer",
              }}
            >
              {getFileIcon(name, 12)}
              <span>{name}</span>
            </button>
            <WrittenFileCopyButton filePath={filePath} name={name} />
          </span>
        );
      })}
      {menu.element}
    </div>
  );
}

/** Copies a written file's absolute path; the native title alone cannot be selected. */
function WrittenFileCopyButton({ filePath, name }: { filePath: string; name: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);
  const copy = () => {
    // A refused copy is silent: no "Copied", and the rejection is handled
    // so it never surfaces as an unhandled one (lib/clipboard.ts).
    copyText(filePath).then(() => {
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };
  return (
    <button
      type="button"
      onClick={copy}
      title={copied ? t("files.copiedPath") : t("files.copyPath")}
      aria-label={copied ? t("files.copiedPath") : t("chat.copyWrittenFilePath", { name })}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 22,
        padding: 0,
        background: "none",
        border: "none",
        borderInlineStart: "1px solid var(--border)",
        borderRadius: "0 5px 5px 0",
        color: copied ? "var(--accent)" : "var(--text-dim)",
        cursor: "pointer",
        transition: "color 0.12s",
      }}
      onMouseEnter={(event) => { if (!copied) event.currentTarget.style.color = "var(--accent)"; }}
      onMouseLeave={(event) => { if (!copied) event.currentTarget.style.color = "var(--text-dim)"; }}
    >
      {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
    </button>
  );
}
