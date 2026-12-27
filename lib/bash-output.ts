import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";

export const MAX_INLINE_BASH_OUTPUT_BYTES = 5 * 1024 * 1024;

export function resolveBashOutputPath(filePath: string, tempRoot: string): string | null {
  const resolvedPath = resolve(filePath);
  if (dirname(resolvedPath) !== resolve(tempRoot)) return null;
  if (!/^pi-bash-[A-Za-z0-9_-]+\.log$/.test(basename(resolvedPath))) return null;
  return resolvedPath;
}

/**
 * Bash output only ever lives under the system temp root; the route's tighter
 * check (direct child of the temp dir, pi-bash-*.log name) runs first. Bounds
 * every sink here to that root.
 */
function resolveWithinTempRoot(filePath: string): string {
  if (filePath.includes("\0")) throw new Error("Bash output path is outside the temp directory");
  const resolved = resolve(filePath);
  const tempRoot = resolve(tmpdir());
  if (resolved !== tempRoot && !resolved.startsWith(tempRoot + sep)) {
    throw new Error("Bash output path is outside the temp directory");
  }
  return resolved;
}

export async function openRegularFileNoFollow(filePath: string) {
  const boundedPath = resolveWithinTempRoot(filePath);
  const pathInfo = await lstat(boundedPath);
  if (!pathInfo.isFile()) throw new Error("Bash output path is not a regular file");

  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const handle = await open(boundedPath, constants.O_RDONLY | noFollow);
  try {
    const fileInfo = await handle.stat();
    if (!fileInfo.isFile()) throw new Error("Bash output path is not a regular file");
    return { handle, fileInfo };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readUtf8FileWithinLimit(
  filePath: string,
  maxBytes = MAX_INLINE_BASH_OUTPUT_BYTES,
): Promise<{ tooLarge: true; size: number } | { tooLarge: false; content: string; size: number }> {
  const { handle, fileInfo } = await openRegularFileNoFollow(filePath);
  try {
    if (fileInfo.size > maxBytes) return { tooLarge: true, size: fileInfo.size };

    const buffer = Buffer.alloc(fileInfo.size);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    return {
      tooLarge: false,
      content: buffer.subarray(0, bytesRead).toString("utf8"),
      size: bytesRead,
    };
  } finally {
    await handle.close();
  }
}
