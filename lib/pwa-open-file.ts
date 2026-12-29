/**
 * PWA file handling (File Handling API): launchQueue consumer + upload/open
 * pipeline for installed Pi Web PWAs.
 *
 * The manifest's `file_handlers` can only declare MIME types and (last)
 * extensions, so it registers .html/.json candidates; this module enforces the
 * actual target names (*.ppt.html / scene.json), uploads the received File
 * into the active workspace's hidden .pi-attachments inbox and opens the
 * resulting server path through the same host open-file route.
 *
 * Pure helpers + injectable deps so everything except the browser globals is
 * unit-testable under node.
 */

export type PwaOpenKind = "ppt-deck" | "video-scene";

/** Hidden inbox under the active workspace (same directory the chat attaches to). */
export const PWA_INBOX_ROOT = ".pi-attachments";
/** Subfolder for files opened through the PWA file handler (keeps originals named). */
export const PWA_INBOX_SUBDIR = "pwa-open";

export function classifyPwaFileName(name: string): PwaOpenKind | null {
  const base = String(name ?? "").split(/[\\/]/).pop()?.toLowerCase() || "";
  if (base.endsWith(".ppt.html")) return "ppt-deck";
  if (base === "scene.json") return "video-scene";
  return null;
}

/** Unique per-launch subfolder: base36 clock + 8 hex chars (injectable for tests). */
export function pwaInboxId(now = Date.now(), random = Math.random): string {
  const rand = Math.floor(random() * 0xffffffff).toString(16).padStart(8, "0");
  return `${Number(now).toString(36)}-${rand}`;
}

export interface PwaUploadPlan {
  /** Absolute directory for the upload `directory` field. */
  directory: string;
  /** Relative path inside the directory (`pwa-open/<id>/<name>`). */
  uploadPath: string;
  /** Absolute server path handed to the host file viewer. */
  serverPath: string;
}

export function planPwaUpload({ name, cwd, id }: { name: string; cwd: string; id: string }): PwaUploadPlan {
  const base = String(cwd ?? "").replace(/[\\/]+$/, "");
  const directory = `${base}/${PWA_INBOX_ROOT}`;
  const uploadPath = `${PWA_INBOX_SUBDIR}/${id}/${name}`;
  return { directory, uploadPath, serverPath: `${directory}/${uploadPath}` };
}

export interface PwaLaunchFileHandle {
  name: string;
  getFile(): Promise<File>;
}

export type PwaOpenNotice =
  | { key: "pwaFile.unsupported"; params: { name: string } }
  | { key: "pwaFile.noWorkspace"; params: Record<string, never> }
  | { key: "pwaFile.uploadFailed"; params: { name: string; error: string } }
  | { key: "pwaFile.sceneNote"; params: Record<string, never> };

export interface PwaOpenDeps {
  /** Active workspace cwd, or the default-cwd fallback; null when none exists. */
  getCwd: () => string | null | Promise<string | null>;
  /** Upload `file` into `directory` at `uploadPath` (multipart /api/files/upload). */
  uploadFile: (file: File, directory: string, uploadPath: string) => Promise<{ ok: boolean; error?: string }>;
  /** Open the server-side path via the host file viewer (handleOpenFile). */
  openServerFile: (serverPath: string, fileName: string) => void;
  notify: (notice: PwaOpenNotice) => void;
  now?: () => number;
  random?: () => number;
}

/** Process one file-handler launch (files may be multi-selected in the OS). */
export async function handlePwaLaunchFiles(
  files: readonly PwaLaunchFileHandle[],
  deps: PwaOpenDeps,
): Promise<void> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  for (const handle of files) {
    const name = typeof handle?.name === "string" ? handle.name : "";
    const kind = classifyPwaFileName(name);
    if (!kind) {
      deps.notify({ key: "pwaFile.unsupported", params: { name: name || "(unknown)" } });
      continue;
    }
    let cwd: string | null = null;
    try {
      cwd = await deps.getCwd();
    } catch {
      cwd = null;
    }
    if (!cwd) {
      deps.notify({ key: "pwaFile.noWorkspace", params: {} });
      return;
    }
    let file: File;
    try {
      file = await handle.getFile();
    } catch (error) {
      deps.notify({ key: "pwaFile.uploadFailed", params: { name, error: String((error as Error)?.message || error) } });
      continue;
    }
    const plan = planPwaUpload({ name, cwd, id: pwaInboxId(now(), random) });
    const uploaded = await deps.uploadFile(file, plan.directory, plan.uploadPath);
    if (!uploaded?.ok) {
      deps.notify({ key: "pwaFile.uploadFailed", params: { name, error: String(uploaded?.error || "upload failed") } });
      continue;
    }
    if (kind === "video-scene") deps.notify({ key: "pwaFile.sceneNote", params: {} });
    deps.openServerFile(plan.serverPath, name);
  }
}

interface LaunchQueueLike {
  setConsumer?: (consumer: (params: { files?: PwaLaunchFileHandle[] }) => void) => void;
}

/**
 * Register the PWA file-handler consumer when the browser exposes it. Files
 * are queued by Chromium until the first consumer is set, so calling this on
 * AppShell mount (after the page is interactive) is safe.
 */
export function installPwaLaunchQueue(handler: (files: PwaLaunchFileHandle[]) => void | Promise<void>): boolean {
  const scope = globalThis as unknown as { launchQueue?: LaunchQueueLike };
  const queue = scope.launchQueue;
  if (!queue || typeof queue.setConsumer !== "function") return false;
  try {
    queue.setConsumer((params) => {
      const files = Array.isArray(params?.files) ? params.files : [];
      if (!files.length) return;
      void handler(files);
    });
  } catch {
    return false;
  }
  return true;
}
