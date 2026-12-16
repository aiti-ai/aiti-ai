/**
 * Pure item builders for the context menus: each surface's items are assembled
 * from these, so a unit test can hold them without a DOM. Labels come from the
 * caller's `t`; actions are the caller's own handlers.
 */
import type { SidebarMenuItem } from "@/components/SidebarMenu.tsx";
import type { Translate } from "./i18n/types.ts";
import { getRelativeFilePath } from "./file-paths.ts";
import { copyText } from "./clipboard.ts";

export interface FileChipMenuActions {
  /** Project root, for the relative-path item (omitted when it would equal the path). */
  cwd?: string;
  onOpen?: (filePath: string) => void;
  onReveal?: (filePath: string) => void;
}

/** Open / copy path / copy relative path / show in file tree (the parts the caller provides). */
export function fileChipMenuItems(filePath: string, t: Translate, actions: FileChipMenuActions = {}): SidebarMenuItem[] {
  const items: SidebarMenuItem[] = [];
  if (actions.onOpen) {
    items.push({ type: "item", id: "file-open", label: t("ctx.file.open"), onSelect: () => actions.onOpen?.(filePath) });
  }
  items.push({ type: "item", id: "file-copy-path", label: t("ctx.file.copyPath"), onSelect: () => { void copyText(filePath); } });
  const relative = actions.cwd ? getRelativeFilePath(filePath, actions.cwd) : filePath;
  if (relative !== filePath) {
    items.push({ type: "item", id: "file-copy-relative", label: t("ctx.file.copyRelative"), onSelect: () => { void copyText(relative); } });
  }
  if (actions.onReveal) {
    items.push({ type: "item", id: "file-reveal", label: t("ctx.file.reveal"), onSelect: () => actions.onReveal?.(filePath) });
  }
  return items;
}

export interface CodeBlockMenuActions {
  onCopy: () => void;
  onCopyMarkdown: () => void;
  onDownload: () => void;
}

/** Copy / copy as a Markdown fence / download (a code block's actions). */
export function codeBlockMenuItems(t: Translate, actions: CodeBlockMenuActions): SidebarMenuItem[] {
  return [
    { type: "item", id: "code-copy", label: t("ctx.code.copy"), onSelect: actions.onCopy },
    { type: "item", id: "code-copy-markdown", label: t("ctx.code.copyMarkdown"), onSelect: actions.onCopyMarkdown },
    { type: "item", id: "code-download", label: t("ctx.code.download"), onSelect: actions.onDownload },
  ];
}
