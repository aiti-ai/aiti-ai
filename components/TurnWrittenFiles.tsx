"use client";

import { useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { getFileName } from "@/lib/file-paths";
import { fileChipMenuItems } from "@/lib/context-menu-items";
import type { WrittenFile } from "@/lib/turn-written-files";
import { getFileIcon } from "./FileIcons.tsx";
import { useContextMenu, useContextMenuTrigger } from "./ContextMenu.tsx";

/**
 * Lists the files a turn actually wrote, as buttons that open each one in the
 * preview pane. Entries come from the turn's successful `write`/`edit` tool
 * calls — the reply text is never scanned for paths.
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
          <button
            key={filePath}
            type="button"
            title={filePath}
            aria-label={t("chat.openWrittenFile", { name })}
            data-ctx-surface="file-chip"
            data-file-path={filePath}
            onClick={() => onOpenFile?.(filePath)}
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
              alignItems: "center",
              gap: 4,
              padding: "2px 8px",
              fontSize: 12,
              fontFamily: "var(--font-mono)",
              color: "var(--text)",
              background: "var(--bg-subtle)",
              border: "1px solid var(--border)",
              borderRadius: 6,
              cursor: "pointer",
            }}
          >
            {getFileIcon(name, 12)}
            <span>{name}</span>
          </button>
        );
      })}
      {menu.element}
    </div>
  );
}
