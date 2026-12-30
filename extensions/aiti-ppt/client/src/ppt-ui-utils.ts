/** Pure helpers for the aiti-ppt workspace shell (stage-first layout). */

export type LeftPanelMode = "thumbs" | "source" | "hidden";

export const LEFT_PANEL_KEY = "aiti-ppt:left-panel";

/** Normalize a persisted left-panel value; unknown values fall back to the default. */
export function normalizeLeftPanel(raw: unknown, fallback: LeftPanelMode = "thumbs"): LeftPanelMode {
  return raw === "thumbs" || raw === "source" || raw === "hidden" ? raw : fallback;
}

/** Visible deck title from a project path (strips .ppt.html and directories). */
export function slideTitleFromPath(pathValue: string | undefined | null, fallback = "未命名演示"): string {
  const s = String(pathValue || "").trim();
  if (!s) return fallback;
  const base = s.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "";
  const name = base.replace(/\.ppt\.html$/i, "");
  return name || fallback;
}

/** Workspace display name (last path segment). */
export function workspaceNameFromPath(pathValue: string | undefined | null, fallback = "工作区"): string {
  const s = String(pathValue || "").trim().replace(/[\\/]+$/, "");
  if (!s) return fallback;
  const base = s.split(/[\\/]/).filter(Boolean).pop() || "";
  return base || fallback;
}

/** Virtualized thumbnail window: visible rows plus overscan. */
export function thumbVisibleRange(
  total: number,
  scrollTop: number,
  viewportH: number,
  rowH: number,
  overscan = 2,
): { start: number; end: number } {
  if (!Number.isFinite(total) || total <= 0) return { start: 0, end: -1 };
  const row = Math.max(1, Number(rowH) || 1);
  const vh = Math.max(row, Number(viewportH) || 0);
  const top = Math.max(0, Number(scrollTop) || 0);
  const first = Math.floor(top / row);
  const last = Math.floor((top + vh - 1) / row);
  const pad = Math.max(0, Math.floor(overscan));
  const start = Math.max(0, Math.min(total - 1, first - pad));
  const end = Math.min(total - 1, Math.max(start, last + pad));
  return { start, end };
}

/** Human label for the AI modification scope. */
export function aiScopeLabel(scope: "deck" | "page", current: number, total: number): string {
  if (scope === "page") return `仅第 ${current + 1} 页（共 ${total} 页）`;
  return `整份演示（共 ${total} 页；如果要求里指定了页码，只改那页）`;
}

/** Full chat message handed to the host agent for an AI edit instruction. */
export function buildAiInstructionMessage(params: {
  scope: "deck" | "page";
  current: number;
  total: number;
  instruction: string;
  filePath?: string | null;
  html?: string;
}): string {
  const context = params.filePath
    ? `文件：${params.filePath}`
    : `HTML：\n\`\`\`html\n${String(params.html || "").slice(0, 120000)}\n\`\`\``;
  const scope = aiScopeLabel(params.scope, params.current, params.total);
  return `[aiti-ppt] 调整演示文稿\n${context}\n范围：${scope}\n要求：${params.instruction}\n\n如果有文件路径，请直接编辑并保存该文件，完成后回复 done；否则请返回完整的新 HTML。`;
}

/** Chat message for the web editor's bottom AI composer (page/deck scope + file path). */
export function buildWebEditorAiMessage(params: {
  scope: "deck" | "page";
  current: number;
  total: number;
  instruction: string;
  filePath?: string | null;
  html?: string;
}): string {
  const context = params.filePath
    ? `文件：${params.filePath}`
    : `HTML：\n\`\`\`html\n${String(params.html || "").slice(0, 120000)}\n\`\`\``;
  const scope = aiScopeLabel(params.scope, params.current, params.total);
  return `[aiti-ppt] 网页编辑调整\n${context}\n范围：${scope}\n要求：${params.instruction}\n\n请直接编辑并保存该文件（网页编辑页会自动同步显示最新内容，无需重启或刷新）；如果无文件路径，请返回完整的新 HTML。`;
}

/** Format a deck mtime as a compact Chinese date label for the workspace list. */
export function formatDeckTime(ms: unknown): string {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "";
  const d = new Date(t);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `今天 ${hh}:${mm}`;
  }
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/** Detect the intended import kind from a file name / server path / URL; null when unrecognized. */
export function detectImportKind(nameOrAddr: unknown): "pptx" | "html" | null {
  const raw = String(nameOrAddr || "").trim().split(/[?#]/)[0].toLowerCase();
  if (!raw) return null;
  if (/\.pptx$/.test(raw)) return "pptx";
  if (/\.html?$/.test(raw)) return "html";
  return null;
}
