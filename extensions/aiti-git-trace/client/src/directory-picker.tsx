/**
 * aiti-git-trace · directory picker binding (shared dialog).
 *
 * The dialog body lives in extensions/_shared/directory-picker.tsx; this module only
 * hands it this extension's host-shim facilities (basePath URL builder, i18n, portal,
 * cross-extension service reader). Dictionary keys directoryPicker.* / i18n.* live in
 * index.ts ui.i18n.
 */
import { apiUrl, createPortal, extSvc, t } from "./host-shim";
import { DirectoryPicker as SharedDirectoryPicker, type DirectoryPickerProps } from "@aiti-ai/ext-shared/directory-picker";

export type { DirectoryPickerProps };

const HOST = { apiUrl, t, getExtService: extSvc, createPortal };

export function DirectoryPicker(props: DirectoryPickerProps) {
  return <SharedDirectoryPicker {...props} host={HOST} />;
}
