/**
 * aiti-editor · marked-copy save: @ file delivery drops the PNG in cache and returns its
 * absolute path.
 *
 * Image base64 only, magic bytes checked, file name sanitized; never writes the workspace.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const NOTES_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp"
};

export type NotesSaveResult = { ok: true; path: string } | { ok: false; error: string };

function matchesMagic(buf: Buffer, ext: string): boolean {
  if (ext === "png") return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (ext === "jpg") return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (ext === "webp") return buf.length > 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP";
  return false;
}

/** Writes one annotated image under `<cacheDir>/media-notes/`; the path is what @ references. */
export async function saveNotesImage(
  cacheDir: string,
  input: { data?: unknown; mimeType?: unknown; name?: unknown }
): Promise<NotesSaveResult> {
  const mimeType = typeof input.mimeType === "string" ? input.mimeType : "";
  const ext = MIME_EXT[mimeType];
  if (!ext) return { ok: false, error: "mimeType must be image/png, image/jpeg or image/webp" };
  const data = typeof input.data === "string" ? input.data.replace(/\s+/g, "") : "";
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { ok: false, error: "data must be base64" };
  const buf = Buffer.from(data, "base64");
  if (!buf.length) return { ok: false, error: "empty image" };
  if (buf.length > NOTES_IMAGE_MAX_BYTES) return { ok: false, error: "image is too large (max 8MB)" };
  if (!matchesMagic(buf, ext)) return { ok: false, error: "data does not match mimeType" };

  const rawName = typeof input.name === "string" ? input.name : "image";
  const base = rawName.replace(/\.[a-z0-9]{1,8}$/i, "").replace(/[^\w-]+/g, "_").slice(0, 80) || "image";
  const dir = join(cacheDir, "media-notes");
  try {
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${Date.now()}-${base}.${ext}`);
    await writeFile(path, buf);
    return { ok: true, path };
  } catch (error) {
    return { ok: false, error: "could not save the image: " + String((error as Error).message || error) };
  }
}
