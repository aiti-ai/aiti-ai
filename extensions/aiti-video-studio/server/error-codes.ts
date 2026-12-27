/**
 * Stable API error codes for UI localization.
 *
 * Server error strings remain English for logs/agents; the API response also gets
 * a machine-readable `code` so the browser can render a localized message without
 * pattern-matching human text.
 */
const RULES: Array<[RegExp, string]> = [
  [/^project required/i, "project_required"],
  [/^project not found/i, "project_not_found"],
  [/^workspace.*(not found|required|invalid|limit|unpinned)/i, "workspace_invalid"],
  [/^cacheDir not configured/i, "cache_dir_missing"],
  [/^ffmpeg download failed/i, "ffmpeg_download_failed"],
  [/^no portable ffmpeg asset/i, "ffmpeg_unsupported_platform"],
  [/^ffmpeg missing/i, "ffmpeg_missing"],
  [/^ffmpeg not found/i, "ffmpeg_missing"],
  [/^ffprobe not found/i, "ffprobe_missing"],
  [/^desktop host display not found/i, "desktop_display_missing"],
  [/^window not found/i, "desktop_window_missing"],
  [/^invalid window geometry/i, "desktop_window_invalid"],
  [/^capture preview failed/i, "desktop_capture_failed"],
  [/^(desktop|vnc) display/i, "desktop_display_failed"],
  [/^asset.*(too large|size)/i, "asset_too_large"],
  [/^asset not found/i, "asset_not_found"],
  [/still referenced by steps/i, "asset_referenced"],
  [/^tts.*(not found|missing|failed)/i, "tts_failed"],
  [/^scene.*(invalid|validation)/i, "scene_invalid"],
  [/^unknown action/i, "unknown_action"],
];

export function errorCodeFor(message: unknown): string | null {
  const text = String(message || "").trim();
  if (!text) return null;
  for (const [re, code] of RULES) if (re.test(text)) return code;
  return null;
}

export { API_ERROR_ZH } from "../shared/error-codes.ts";
