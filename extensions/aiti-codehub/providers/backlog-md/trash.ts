/**
 * Moves a file to the operating system's trash.
 *
 * - Linux: the XDG Trash specification (`$XDG_DATA_HOME/Trash`).
 * - macOS: Finder through osascript; falls back to `~/.Trash` when Finder is unreachable
 *   (a headless SSH session), which is the same folder Finder shows.
 * - Windows: the Recycle Bin through Microsoft.VisualBasic.
 *
 * A failed trash never falls through to a permanent delete.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

function uniqueName(dir: string, name: string, suffix: string): string {
  let candidate = name;
  let index = 1;
  while (existsSync(join(dir, candidate)) || existsSync(join(dir, `${candidate}${suffix}`))) {
    candidate = `${name}.${index++}`;
  }
  return candidate;
}

function trashLinux(target: string): string {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const filesDir = join(dataHome, "Trash", "files");
  const infoDir = join(dataHome, "Trash", "info");
  mkdirSync(filesDir, { recursive: true });
  mkdirSync(infoDir, { recursive: true });
  const name = uniqueName(filesDir, basename(target), ".trashinfo");
  const dest = join(filesDir, name);
  const infoPath = join(infoDir, `${name}.trashinfo`);
  writeFileSync(
    infoPath,
    `[Trash Info]\nPath=${encodeURIComponent(target)}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`,
    { mode: 0o600 }
  );
  try {
    renameSync(target, dest);
  } catch (error) {
    if ((error as { code?: string }).code !== "EXDEV") {
      rmSync(infoPath, { force: true });
      throw error;
    }
    cpSync(target, dest, { recursive: true });
    rmSync(target, { recursive: true, force: true });
  }
  return dest;
}

function trashMac(target: string): string {
  try {
    // Backslashes first: escaping only quotes leaves `\\"` ambiguous inside the AppleScript string.
    const escaped = target.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    execFileSync(
      "osascript",
      ["-e", `tell application "Finder" to delete POSIX file "${escaped}"`],
      { timeout: 5000, stdio: "ignore" }
    );
    if (!existsSync(target)) return "macOS Trash";
  } catch {
    /* Finder unreachable: use the folder itself */
  }
  const dir = join(homedir(), ".Trash");
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, uniqueName(dir, basename(target), ""));
  renameSync(target, dest);
  return dest;
}

function trashWindows(target: string): string {
  const script = [
    "Add-Type -AssemblyName Microsoft.VisualBasic;",
    `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${target.replace(/'/g, "''")}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
  ].join(" ");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: 15_000,
    stdio: "ignore",
  });
  return "Recycle Bin";
}

export function moveToTrash(target: string): string {
  if (process.platform === "darwin") return trashMac(target);
  if (process.platform === "win32") return trashWindows(target);
  return trashLinux(target);
}
