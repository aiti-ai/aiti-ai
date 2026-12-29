/**
 * Windows reserved device-name helpers.
 *
 * Real files/directories named after a DOS device (`nul`, `con`, `prn`, `aux`,
 * `com1`-`com9`, `lpt1`-`lpt9`, including `name.ext` forms) can exist on NTFS —
 * typically created in Git Bash by a cmd-style redirect such as `> nul`. Ordinary
 * Win32 paths resolve those names to the device (`lstat` -> ENOENT and the
 * `trash` helper fails), so removal has to go through the extended-length path
 * prefix `\\?\`.
 */
import { lstatSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { win32 } from "node:path";

const WIN_RESERVED_STEMS = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

/** True when any path segment has a Windows reserved device stem (case-insensitive). */
export function isWindowsReservedPath(p: string): boolean {
  return p.split(/[\\/]+/).filter(Boolean).some((seg) => {
    // Win32 resolves device names after stripping trailing dots/spaces from the stem.
    const stem = seg.split(".", 1)[0].replace(/[ .]+$/, "").toUpperCase();
    return WIN_RESERVED_STEMS.has(stem);
  });
}

/** Convert an absolute Windows path to the `\\?\` extended-length form. */
export function toExtendedWindowsPath(absPath: string): string {
  if (absPath.startsWith("\\\\?\\") || absPath.startsWith("\\\\.\\")) return absPath;
  const resolved = win32.resolve(absPath);
  return resolved.startsWith("\\\\")
    ? "\\\\?\\UNC\\" + resolved.slice(2)
    : "\\\\?\\" + resolved;
}

/** lstat that also reaches reserved device-name entries. */
export function lstatReserved(absPath: string) {
  return lstatSync(toExtendedWindowsPath(absPath));
}

/** Rename a reserved-name entry to a safe sibling name (same directory). */
export function renameReservedToSafe(absPath: string, safePath: string): { ok: boolean; error?: string } {
  try {
    renameSync(toExtendedWindowsPath(absPath), toExtendedWindowsPath(safePath));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) };
  }
}

/** Delete a reserved-name entry directly (file or directory) through `\\?\`. */
export function deleteReservedEntry(absPath: string): { ok: boolean; error?: string } {
  try {
    const ext = toExtendedWindowsPath(absPath);
    const st = lstatSync(ext);
    if (st.isDirectory()) rmSync(ext, { recursive: true, force: true });
    else unlinkSync(ext);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) };
  }
}
