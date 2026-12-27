/**
 * Preview media blocking (shared by the HTML preview client and server).
 *
 * Untrusted HTML previews must not fetch images/media. We keep the element and
 * its layout, swap the URL for a small SVG placeholder and remember the original
 * in a data attribute so the UI can offer "trust this document to load it".
 */

/** Tags whose `src`/`poster`/`srcset` are media fetches. */
export const MEDIA_TAGS = new Set(["IMG", "SOURCE", "VIDEO", "AUDIO", "TRACK", "INPUT"]);

/** data:/blob: are already in the document; about: is not a network fetch. */
export function isBlockableMediaUrl(url: string): boolean {
  const u = String(url == null ? "" : url).trim();
  if (!u) return false;
  return !/^(?:data|blob|about):/i.test(u);
}

function escapeXml(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Small "blocked" SVG as a data URI; `label` is the original path (basename shown). */
export function mediaPlaceholder(label: string): string {
  const name = String(label || "").split(/[\\/]/).pop() || "media";
  const text = escapeXml(name.slice(0, 56));
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="60" viewBox="0 0 320 60">'
    + '<rect x="0.5" y="0.5" width="319" height="59" rx="6" fill="#f6f8fa" stroke="#d0d7de" stroke-dasharray="4 3"/>'
    + '<text x="12" y="26" font-family="system-ui,sans-serif" font-size="11" fill="#57606a">blocked · trust this document to load</text>'
    + '<text x="12" y="46" font-family="ui-monospace,monospace" font-size="11" fill="#8b949e">' + text + '</text>'
    + '</svg>';
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
