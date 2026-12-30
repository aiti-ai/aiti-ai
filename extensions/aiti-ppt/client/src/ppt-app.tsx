/** Rewrite relative CSS url(...) references inside a preview HTML string to the deck file endpoint. */
function resolvePreviewAssetUrls(html: string, deckPath?: string): string {
  if (!deckPath) return html;
  const base = apiUrl(API + "/deck/file");
  return String(html || "").replace(/url\((?:&quot;|&apos;|["'])?([^)"'&\s][^)"'&]*?)(?:&quot;|&apos;|["'])?\)/gi, (all, raw: string) => {
    const u = String(raw || "").trim();
    if (!u || /^(data:|https?:|blob:|#|var\(|\/)/i.test(u)) return all;
    const abs = base + "?deckPath=" + encodeURIComponent(deckPath) + "&rel=" + encodeURIComponent(u);
    return `url("${abs}")`;
  });
}

/**
 * aiti-ppt · panel UI (JSX, built to dist/aiti-ppt.mjs by vite lib mode).
 *
 * Left: HTML source (paste / upload / load demo).
 * Right: one-slide-at-a-time preview in a script-less same-origin iframe, scaled
 *        to the panel width.
 * Bottom: export (editable / image), optional .pptx template, download link and
 *        the export summary returned by skills/ppt-deck/scripts/export.mjs.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiUrl, ensureMaterialized, extSvc, getLocale, openFile, openFolder, sendChatMessage } from "./host-shim";
import { uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";
import { WebEditorModal } from "./web-editor";
import type { WebEditUi, WebEditConflict, WebHistUi } from "./web-editor";
import { PageSetupPanel } from "./page-setup";
import { slideSpans, slideHiddenFlags, extractSlideForEdit, replaceSlideHtml, insertSlideHtml, duplicateSlideHtml, deleteSlideHtml, setSlideHidden, blankSlideHtml, conflictPromptLang, buildConflictMergePrompt } from "./web-edit-utils";
import { normalizeLeftPanel, LEFT_PANEL_KEY, slideTitleFromPath, workspaceNameFromPath, thumbVisibleRange, buildAiInstructionMessage, buildWebEditorAiMessage, formatDeckTime, detectImportKind, type LeftPanelMode } from "./ppt-ui-utils";
import { PptAiComposer, PptScopePicker } from "./ai-composer";
import type { ComposerImage } from "./ai-composer-utils";

const API = "/api/extensions/aiti-ppt";

type VoiceEngine = "auto" | "edge" | "local" | "browser";
type MobileTab = "lib" | "edit" | "preview" | "export";
type VoiceSettings = {
  enabled: boolean;
  engine: VoiceEngine;
  edgeVoice: string;
  localProvider: string;
  localVoice: string;
  browserVoice: string;
  rate: string;
  volume: number;
  subtitles: boolean;
};
const VOICE_SETTINGS_KEY = "aiti-ppt:voice-settings";
const VOICE_RATES = ["-50%", "-25%", "-10%", "+0%", "+10%", "+25%", "+50%", "+100%"];
const LOCAL_PROVIDERS = [
  { id: "hojo-40m", label: "Hojo 40M · CPU · 内置音色" },
  { id: "hojo-80m", label: "Hojo 80M · 克隆音色" },
  { id: "qwen3-0.6b", label: "Qwen3 0.6B · 需 torch" },
  { id: "stub", label: "stub · 链路排障" },
];
const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: true,
  engine: "auto",
  edgeVoice: "zh-CN-XiaoxiaoNeural",
  localProvider: "hojo-40m",
  localVoice: "",
  browserVoice: "",
  rate: "+0%",
  volume: 1,
  subtitles: true,
};

function readVoiceSettings(): VoiceSettings {
  try {
    const raw = localStorage.getItem(VOICE_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_VOICE_SETTINGS };
    const v = JSON.parse(raw);
    const engine: VoiceEngine = ["auto", "edge", "local", "browser"].includes(v?.engine) ? v.engine : "auto";
    const legacyVoice = typeof v?.voice === "string" ? v.voice.trim() : "";
    return {
      enabled: v?.enabled !== false,
      engine,
      edgeVoice: typeof v?.edgeVoice === "string" && v.edgeVoice.trim() ? v.edgeVoice.trim() : (legacyVoice || DEFAULT_VOICE_SETTINGS.edgeVoice),
      localProvider: typeof v?.localProvider === "string" && v.localProvider.trim() ? v.localProvider.trim() : DEFAULT_VOICE_SETTINGS.localProvider,
      localVoice: typeof v?.localVoice === "string" ? v.localVoice.trim() : "",
      browserVoice: typeof v?.browserVoice === "string" ? v.browserVoice.trim() : "",
      rate: typeof v?.rate === "string" && /^[-+]?\d+(?:\.\d+)?%$/.test(v.rate) ? v.rate : DEFAULT_VOICE_SETTINGS.rate,
      volume: typeof v?.volume === "number" && Number.isFinite(v.volume) ? Math.max(0, Math.min(1, v.volume)) : 1,
      subtitles: v?.subtitles !== false,
    };
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

function rateMultiplier(rate: string): number {
  const m = /^([-+]?\d+(?:\.\d+)?)%$/.exec(String(rate || ""));
  if (!m) return 1;
  return Math.min(2, Math.max(0.5, 1 + Number(m[1]) / 100));
}

const CSS = `
.ppt-mask { position: fixed; inset: 0; z-index: 2147483000; background: rgba(0,0,0,.32); display: flex; align-items: center; justify-content: center; }
.ppt-panel { width: 1100px; max-width: calc(100vw - 20px); height: min(780px, 92vh); display: flex; flex-direction: column; overflow: hidden;
  background: var(--bg, #fff); color: var(--text, #1a1a1a); border: 1px solid var(--border, #e0e0e0); border-radius: 12px;
  box-shadow: 0 16px 64px rgba(0,0,0,.25); font-size: 13px; line-height: 1.5; }
.ppt-shell { flex: 1; min-height: 0; width: 100%; display: flex; flex-direction: column; max-height: 100vh; max-height: 100dvh; }
.ppt-embedwrap { width: 100%; height: 100%; min-height: 0; display: flex; }
.ppt-panel.embedded { width: 100%; height: 100%; max-width: none; border: none; border-radius: 0; box-shadow: none; }
.ppt-body { flex: 1; min-height: 0; display: flex; }
.ppt-work { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ppt-lib { width: 270px; flex-shrink: 0; border-right: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.ppt-lib-top { padding: 10px; display: flex; flex-direction: column; gap: 7px; border-bottom: 1px solid var(--border, #e0e0e0); flex-shrink: 0; }
.ppt-lib-row { display: flex; gap: 6px; align-items: center; }
.ppt-lib-row .ppt-btn { padding: 4px 9px; font-size: 11.5px; }
.ppt-lib-input { flex: 1; min-width: 0; padding: 5px 8px; border: 1px solid var(--border, #e0e0e0); border-radius: 6px; font-size: 12px; background: var(--bg, #fff); color: var(--text, #1a1a1a); outline: none; }
.ppt-lib-input:focus { border-color: var(--accent, #245bce); }
.ppt-lib-filters { display: flex; gap: 5px; flex-wrap: wrap; }
.ppt-lib-list { flex: 1; min-height: 0; overflow: auto; padding: 6px; }
.ppt-lib-item { padding: 7px 9px; border-radius: 7px; cursor: pointer; border: 1px solid transparent; margin-bottom: 2px; }
.ppt-lib-item:hover { background: var(--bg-hover, #eeeeee); }
.ppt-lib-item.on { background: var(--bg-selected, #e8e8e8); border-color: var(--border, #e0e0e0); }
.ppt-lib-name { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text, #1a1a1a); }
.ppt-lib-meta { font-size: 11px; color: var(--text-muted, #666); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-lib-foot { border-top: 1px solid var(--border, #e0e0e0); padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
.ppt-lib-chips { display: flex; gap: 5px; flex-wrap: wrap; }
.ppt-cap { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; background: var(--bg-panel, #f5f5f5); color: var(--text-dim, #888); border: 1px solid var(--border, #e0e0e0); }
.ppt-cap.ok { background: color-mix(in srgb, var(--ok, #15803d) 14%, var(--bg, #fff)); color: var(--ok, #15803d); border-color: color-mix(in srgb, var(--ok, #15803d) 35%, var(--border, #e0e0e0)); }
.ppt-lib-err { display: none; }
@media (max-width: 900px) {
  .ppt-body { flex-direction: column; }
  .ppt-lib { width: auto; max-height: 45vh; border-right: none; border-bottom: 1px solid var(--border, #e0e0e0); }
}
.ppt-head { display: flex; align-items: center; gap: 10px; padding: 11px 16px; border-bottom: 1px solid var(--border, #e0e0e0); flex-shrink: 0; background: var(--bg-panel, #f5f5f5); flex-wrap: nowrap; }
.ppt-title { font-size: 14px; font-weight: 700; white-space: nowrap; flex-shrink: 0; }
.ppt-sub { color: var(--text-dim, #888); font-size: 11.5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ppt-x { margin-left: auto; border: none; background: none; cursor: pointer; color: var(--text-dim, #888); font-size: 16px; line-height: 1; padding: 4px 6px; border-radius: 6px; }
.ppt-head:has(> [data-ext-corner-group]) > .ppt-x { margin-left: 0; }
.ppt-x:hover { background: var(--bg-hover, #eeeeee); color: var(--text, #1a1a1a); }
.ppt-bar { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--border, #e0e0e0); flex-wrap: wrap; flex-shrink: 0; }
.ppt-btn { display: inline-flex; align-items: center; gap: 5px; padding: 5px 12px; border: 1px solid var(--border, #e0e0e0); border-radius: 7px; cursor: pointer;
  background: var(--bg, #fff); color: var(--text, #1a1a1a); font-size: 12.5px; font-weight: 500; white-space: nowrap; }
.ppt-btn:hover { background: var(--bg-hover, #eeeeee); }
.ppt-btn:disabled { opacity: .5; cursor: not-allowed; }
.ppt-btn.primary { background: var(--accent, #245bce); border-color: var(--accent, #245bce); color: var(--accent-contrast, var(--bg, #fff)); }
.ppt-btn.primary:hover { background: var(--accent-hover, #1d4ed8); }
.ppt-sel { padding: 5px 8px; border: 1px solid var(--border, #e0e0e0); border-radius: 7px; background: var(--bg, #fff); color: var(--text, #1a1a1a); font-size: 12.5px; }
.ppt-pubmask { position: fixed; inset: 0; z-index: 2147483500; background: rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center; }
.ppt-pubbox { width: min(560px, calc(100vw - 24px)); background: var(--bg, #fff); color: var(--text, #1a1a1a); border: 1px solid var(--border, #e0e0e0); border-radius: 12px; box-shadow: 0 16px 64px rgba(0,0,0,.35); padding: 16px 18px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
html.dark .ppt-pubbox { color-scheme: dark; }
.ppt-pubhead { display: flex; align-items: center; gap: 8px; }
.ppt-pubhead b { font-size: 14px; }
.ppt-pubhead .ppt-x { margin-left: auto; color: var(--text-muted, #666); }
.ppt-pubhead .ppt-x:hover { background: var(--bg-hover, #eee); color: var(--text, #1a1a1a); }
.ppt-optsrow { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ppt-pubbox input[type="checkbox"] { accent-color: var(--accent, #245bce); }
.ppt-optslabel { font-weight: 600; font-size: 12.5px; color: var(--text, #374151); }
.ppt-optsdirrow { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ppt-optsdirrow .ppt-lib-input { flex: 1; min-width: 180px; background: var(--bg-panel, #f5f5f5); color: var(--text, #1a1a1a); border: 1px solid var(--border, #d8d8d8); border-radius: 7px; padding: 5px 8px; font-size: 12.5px; }
.ppt-optssub { color: var(--text-muted, #6b7280); font-size: 11.5px; line-height: 1.5; }
.ppt-optssub.warn { color: var(--warn, #d97706); }
.ppt-optsactions { display: flex; justify-content: flex-end; gap: 8px; }
.ppt-pubbox .ppt-btn { background: var(--bg-panel, #f5f5f5); color: var(--text, #1a1a1a); border: 1px solid var(--border, #d8d8d8); }
.ppt-pubbox .ppt-btn:hover { background: var(--bg-hover, #f0f0f0); }
.ppt-pubbox .ppt-btn.primary { background: var(--accent, #245bce); border-color: var(--accent, #245bce); color: var(--accent-contrast, #fff); }
.ppt-pubbox .ppt-btn.primary:hover { background: var(--accent-hover, #1d4ed8); }
.ppt-chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; background: var(--bg-panel, #f5f5f5); border: 1px solid var(--border, #e0e0e0); font-size: 11.5px; color: var(--text-muted, #666); }
.ppt-chip b { color: var(--text, #1a1a1a); font-weight: 600; }
.ppt-chip button { border: none; background: none; cursor: pointer; color: inherit; padding: 0 0 0 2px; }
.ppt-main { flex: 1; min-height: 0; display: flex; gap: 0; }
.ppt-left { flex: 0 0 var(--ppt-split-left, 46%); min-width: 0; min-height: 0; display: flex; flex-direction: column; border-right: none; }
.ppt-right { flex: 1 1 0; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--bg-panel, #f5f5f5); }
.ppt-splitter { flex: 0 0 7px; width: 7px; cursor: col-resize; position: relative; touch-action: none; user-select: none; background: transparent; }
.ppt-splitter::before { content: ""; position: absolute; top: 0; bottom: 0; left: 3px; width: 1px; background: var(--border, #e0e0e0); transition: background .12s ease, width .12s ease, left .12s ease; }
.ppt-splitter:hover::before, .ppt-splitter.on::before, .ppt-splitter:focus-visible::before { left: 2px; width: 3px; background: var(--accent, #245bce); }
.ppt-splitter:focus-visible { outline: none; }
.ppt-main.split-dragging { user-select: none; }
.ppt-main.split-dragging iframe { pointer-events: none; }
@media (min-width: 861px) and (min-height: 561px) {
  .ppt-main.left-hidden .ppt-left, .ppt-main.left-hidden .ppt-splitter { display: none; }
}
.ppt-ta { flex: 1; min-height: 0; width: 100%; box-sizing: border-box; resize: none; padding: 12px 14px; border: none; outline: none;
  background: var(--bg, #fff); color: var(--text, #1a1a1a); font: 12px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.ppt-pvhead { display: flex; align-items: center; gap: 8px; padding: 7px 12px; border-bottom: 1px solid var(--border, #e0e0e0); flex-shrink: 0; flex-wrap: wrap; }
.ppt-pvhead .ppt-btn { padding: 2px 9px; }
.ppt-pvhead .ppt-sel { padding: 2px 6px; font-size: 11.5px; max-width: 136px; }
.ppt-pvhead .ppt-count { font-size: 11.5px; color: var(--text-muted, #666); }
.ppt-framewrap { flex: 1; min-height: 0; overflow: auto; padding: 12px; display: flex; justify-content: center; align-items: flex-start; }
.ppt-frame { display: block; max-width: 100%; flex-shrink: 0; border: 1px solid var(--border, #e0e0e0); border-radius: 8px; background: var(--bg, #fff); }
.ppt-foot { flex-shrink: 0; border-top: 1px solid var(--border, #e0e0e0); padding: 8px 14px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-height: 38px; }
.ppt-msg { font-size: 12px; }
.ppt-msg.ok { color: var(--ok, #15803d); }
.ppt-msg.err { color: var(--danger, #b71c1c); white-space: pre-wrap; word-break: break-word; max-height: 72px; overflow: auto; }
.ppt-msg.warn { color: var(--warn, #b45309); }
.ppt-muted { color: var(--text-dim, #888); font-size: 11.5px; }
.ppt-link { color: var(--accent, #245bce); font-weight: 600; text-decoration: none; }
.ppt-link:hover { text-decoration: underline; }
.ppt-linkbtn { border: none; background: none; padding: 0; font: inherit; color: var(--accent, #245bce); font-weight: 600; cursor: pointer; text-align: left; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ppt-linkbtn:hover { text-decoration: underline; }
.ppt-pubres { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ppt-spin { display: inline-block; width: 11px; height: 11px; border: 2px solid color-mix(in srgb, currentColor 35%, transparent); border-top-color: currentColor; border-radius: 50%; animation: ppt-spin .8s linear infinite; }
@keyframes ppt-spin { to { transform: rotate(360deg); } }
.ppt-present { position: fixed; inset: 0; z-index: 2147483600; background: var(--ppt-p-bg, #0b0d12); color: var(--ppt-p-fg, #e5e7eb); display: flex; flex-direction: column; }
.ppt-present:fullscreen { width: 100vw; height: 100vh; }
.ppt-present:-webkit-full-screen { width: 100vw; height: 100vh; }
/* Forced orientation when native screen lock is unavailable: rotate the whole overlay
   and swap viewport axes so the stage still gets a full-width landscape/portrait frame. */
.ppt-present.ppt-rot-landscape {
  position: fixed; inset: auto; top: 0; left: 100vw; left: 100dvw;
  width: 100vh; height: 100vw; width: 100dvh; height: 100dvw;
  max-width: none; max-height: none; transform: rotate(90deg); transform-origin: top left; overflow: hidden;
}
.ppt-present.ppt-rot-portrait {
  position: fixed; inset: auto; top: 100vh; left: 0; top: 100dvh;
  width: 100vh; height: 100vw; width: 100dvh; height: 100dvw;
  max-width: none; max-height: none; transform: rotate(-90deg); transform-origin: top left; overflow: hidden;
}
.ppt-present:focus { outline: none; }
.ppt-present-top { position: absolute; top: 0; left: 0; right: 0; z-index: 7; height: 44px; display: flex; align-items: center; gap: 12px; padding: 0 14px; background: color-mix(in srgb, var(--ppt-p-panel, #11141b) 90%, transparent); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); border-bottom: 1px solid var(--ppt-p-border, #232a36); scrollbar-width: none; -ms-overflow-style: none; }
.ppt-present-top::-webkit-scrollbar { display: none; }
/* Controls overlay the stage instead of shrinking it: full-screen slides stay centered
   (no asymmetric top gap when chrome is hidden) and use the full viewport height. */
.ppt-present-count { font-size: 12px; color: var(--ppt-p-muted, #9aa4b2); font-variant-numeric: tabular-nums; }
.ppt-present-hint { font-size: 11.5px; color: var(--ppt-p-muted, #68717f); }
.ppt-present-hint-touch { display: none; }
.ppt-present-lbl-short { display: none; }
.ppt-present-actions { margin-left: auto; display: flex; gap: 8px; align-items: center; }
.ppt-present-actions .ppt-btn { background: var(--ppt-p-panel, #1a202b); color: var(--ppt-p-fg, #e5e7eb); border-color: var(--ppt-p-border, #2c3543); }
.ppt-present-actions .ppt-btn:hover { background: var(--ppt-p-border, #232c3a); }
.ppt-present-actions .ppt-btn.on { color: var(--ppt-p-accent, #4f8cff); border-color: var(--ppt-p-accent, #4f8cff); }
.ppt-present-actions .ppt-sel { background: var(--ppt-p-panel, #1a202b); color: var(--ppt-p-fg, #e5e7eb); border-color: var(--ppt-p-border, #2c3543); max-width: 150px; }
.ppt-present-actions .ppt-btn.exit { background: #3a1b22; border-color: #7f2a39; color: #fecdd3; }
.ppt-present-actions .ppt-btn.exit:hover { background: #4c2029; }
/* Hide chrome without removing it from flex layout: the slide stage must keep
   the exact same size/position when controls toggle (no height/scale jump). */
.ppt-present.chrome-hidden .ppt-present-top,
.ppt-present.chrome-hidden .ppt-progress,
.ppt-present.chrome-hidden .ppt-notes { visibility: hidden; pointer-events: none; }
.ppt-present.chrome-hidden .ppt-nav { visibility: hidden; pointer-events: none; }
.ppt-present-stage { flex: 1; min-height: 0; position: relative; touch-action: none; -webkit-user-select: none; user-select: none; }
@media (hover: none) and (pointer: coarse) {
  .ppt-present-hint-desktop { display: none; }
  .ppt-present-hint-touch { display: inline; }
  .ppt-present-actions .ppt-btn { padding: 9px 12px; font-size: 13px; }
  .ppt-nav { width: 48px; height: 48px; }
}
@media (max-width: 720px) {
  .ppt-present-top { height: auto; min-height: 44px; flex-wrap: wrap; padding: 6px 10px; gap: 6px; }
  .ppt-present-hint { display: none !important; }
  .ppt-present-actions { flex-wrap: wrap; }
  .ppt-present-actions .ppt-btn { padding: 6px 10px; }
}
.ppt-present-stage iframe { display: block; width: 100%; height: 100%; border: none; background: var(--ppt-p-bg, #0b0d12); }
.ppt-subtitle { position: absolute; left: 50%; bottom: 24px; transform: translateX(-50%); max-width: 86%; padding: 8px 18px; border-radius: 8px;
  background: rgba(0,0,0,.72); color: #fff; font-size: clamp(16px, 2.4vmin, 28px); line-height: 1.5; text-align: center;
  white-space: pre-wrap; pointer-events: none; z-index: 2; text-shadow: 0 1px 2px rgba(0,0,0,.6); }
.ppt-nav { position: absolute; top: 50%; transform: translateY(-50%); width: 42px; height: 42px; border-radius: 50%; border: 1px solid rgba(255,255,255,.18); background: rgba(15,20,28,.75); color: #fff; font-size: 22px; line-height: 1; cursor: pointer; opacity: .55; }
.ppt-nav:hover { opacity: 1; }
.ppt-nav.left { left: 14px; }
.ppt-nav.right { right: 14px; }
.ppt-notes { flex-shrink: 0; max-height: 28vh; overflow: auto; padding: 10px 16px; background: var(--ppt-p-panel, #11141b); border-top: 1px solid var(--ppt-p-border, #232a36); font-size: 13px; line-height: 1.6; white-space: pre-wrap; color: var(--ppt-p-fg, #c9d1dc); }
.ppt-voice-mask { position: absolute; inset: 0; z-index: 20; background: rgba(0,0,0,.45); display: flex; align-items: flex-start; justify-content: center; padding-top: 56px; }
.ppt-voice-pop { width: min(480px, calc(100vw - 24px)); max-height: calc(100vh - 80px); overflow: auto; background: #151a24; color: #e5e7eb; border: 1px solid #2c3543; border-radius: 12px; box-shadow: 0 18px 60px rgba(0,0,0,.5); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
.ppt-voice-head { display: flex; align-items: center; justify-content: space-between; }
.ppt-voice-head b { font-size: 14px; }
.ppt-voice-x { border: none; background: none; color: #9aa4b2; cursor: pointer; font-size: 16px; line-height: 1; padding: 2px 4px; }
.ppt-voice-row, .ppt-voice-field { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ppt-voice-field > span { flex-shrink: 0; min-width: 60px; color: #b6c0ce; }
.ppt-voice-field select { flex: 1; min-width: 0; background: #1e2530; color: #e5e7eb; border: 1px solid #2c3543; border-radius: 6px; padding: 5px 8px; font-size: 12.5px; }
.ppt-voice-field input[type=range] { flex: 1; min-width: 0; accent-color: #4f8cff; }
.ppt-voice-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 2px; }
.ppt-voice-foot .ppt-muted { flex: 1; min-width: 120px; color: #8b96a5; font-size: 11.5px; }
.ppt-voice-box { border: 1px solid #2c3543; border-radius: 8px; padding: 9px 10px; display: flex; flex-direction: column; gap: 8px; background: #11161f; }
.ppt-voice-boxhd { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; color: #cdd5e1; }
.ppt-voice-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #2b3340; color: #b6c0ce; white-space: nowrap; }
.ppt-voice-badge.ok { background: #163a27; color: #6ee7a8; }
.ppt-voice-badge.warn { background: #3d2a15; color: #fbbf24; }
.ppt-voice-mini { font-size: 11px; color: #8b96a5; line-height: 1.45; }
.ppt-voice-mini.warn { color: #fbbf24; }
.ppt-voice-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ppt-progress { position: absolute; top: 0; left: 0; right: 0; z-index: 8; height: 3px; background: var(--ppt-p-border, #232a36); pointer-events: none; }
.ppt-progress > div { height: 100%; background: var(--ppt-p-accent, #4f8cff); transition: width .25s ease; }
.ppt-present-stage { margin-top: 0; }
.ppt-airow { display: flex; align-items: center; gap: 8px; padding: 9px 14px; border-bottom: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); flex-wrap: wrap; }
.ppt-aiinput { flex: 1; min-width: 220px; padding: 6px 10px; border: 1px solid var(--border, #e0e0e0); border-radius: 7px; font-size: 12.5px; outline: none; background: var(--bg, #fff); color: var(--text, #1a1a1a); }
.ppt-aiinput:focus { border-color: var(--accent, #245bce); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #245bce) 22%, transparent); }
.ppt-aihint { font-size: 11.5px; color: var(--text-muted, #666); }
.ppt-tabs { display: flex; gap: 4px; padding: 6px 10px 0; border-bottom: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); flex-shrink: 0; }
.ppt-tab { padding: 5px 12px; border: 1px solid transparent; border-bottom: none; border-radius: 7px 7px 0 0; cursor: pointer; background: none; font-size: 12.5px; color: var(--text-muted, #666); }
.ppt-tab.on { background: var(--bg, #fff); border-color: var(--border, #e0e0e0); color: var(--text, #1a1a1a); font-weight: 600; }
.ppt-narr { flex: 1; min-height: 0; overflow: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; background: var(--bg, #fff); }
.ppt-narr-row { border: 1px solid var(--border, #e0e0e0); border-radius: 8px; padding: 8px 10px; background: var(--bg-panel, #f5f5f5); }
.ppt-narr-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; font-size: 12px; }
.ppt-narr-head input[type=number] { width: 64px; padding: 2px 6px; border: 1px solid var(--border, #e0e0e0); border-radius: 5px; }
.ppt-narr-row textarea { width: 100%; box-sizing: border-box; min-height: 52px; resize: vertical; padding: 6px 8px; border: 1px solid var(--border, #e0e0e0); border-radius: 6px; font: 12px/1.6 inherit; color: var(--text, #1a1a1a); background: var(--bg, #fff); }
.ppt-narr-actions { display: flex; gap: 8px; align-items: center; padding-top: 2px; flex-wrap: wrap; }
.ppt-btn.on { background: var(--accent, #245bce); border-color: var(--accent, #245bce); color: var(--accent-contrast, var(--bg, #fff)); }
.ppt-dock { flex-shrink: 0; border-top: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); display: flex; flex-direction: column; max-height: 320px; }
.ppt-dock-tabs { display: flex; gap: 4px; align-items: center; padding: 4px 10px 0; }
.ppt-dock-body { padding: 8px 12px 10px; display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap; overflow: auto; min-height: 0; }
.ppt-dock-body .ppt-aiinput { flex: 1; }
.ppt-dock .ppt-narr-head, .ppt-dock .ppt-narr-actions { width: 100%; }
.ppt-dock:has(.ppt-es) { max-height: min(62vh, 580px); }
.ppt-es { flex-direction: column; align-items: stretch; gap: 8px; padding: 10px 12px 12px; font-size: 12px; color: var(--text, #1a1a1a); }
.ppt-es-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12px; color: var(--text-muted, #666); }
.ppt-es-scope { display: inline-flex; align-items: center; gap: 6px; }
.ppt-es-meta { font-variant-numeric: tabular-nums; }
.ppt-es-note { font-size: 11px; color: var(--text-muted, #666); font-weight: 400; }
.ppt-es-banner { width: 100%; box-sizing: border-box; margin: 0; }
.ppt-es-cards { display: flex; gap: 10px; align-items: stretch; flex-wrap: wrap; }
.ppt-es-card { flex: 1 1 320px; min-width: 270px; display: flex; flex-direction: column; gap: 7px; padding: 9px 10px 10px; background: var(--bg, #fff); border: 1px solid var(--border, #e0e0e0); border-radius: 8px; box-sizing: border-box; }
.ppt-es-cardhd { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-weight: 600; font-size: 12px; color: var(--text, #1a1a1a); }
.ppt-es-fieldrow { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-height: 26px; }
.ppt-es-k { width: 32px; flex-shrink: 0; color: var(--text-muted, #666); font-size: 11.5px; }
.ppt-es-inline { display: inline-flex; align-items: center; gap: 4px; color: var(--text-muted, #666); white-space: nowrap; font-size: 11.5px; }
.ppt-es-check { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; cursor: pointer; color: var(--text-muted, #666); font-size: 11.5px; }
.ppt-es-check input[type="checkbox"], .ppt-es input[type="checkbox"] { accent-color: var(--accent, #245bce); margin: 0; }
.ppt-es .ppt-lib-input, .ppt-es .ppt-sel { height: 26px; box-sizing: border-box; padding: 2px 7px; border: 1px solid var(--border, #e0e0e0); border-radius: 6px; background: var(--bg, #fff); color: var(--text, #1a1a1a); font-size: 12px; line-height: 1.4; outline: none; }
.ppt-es .ppt-lib-input:focus, .ppt-es .ppt-sel:focus { border-color: var(--accent, #245bce); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #245bce) 22%, transparent); }
.ppt-es-fieldrow > .ppt-lib-input { flex: 1 1 74px; min-width: 60px; }
.ppt-es-grow { flex: 1 1 120px; min-width: 100px; }
.ppt-es .ppt-es-num { width: 62px; flex: 0 0 auto; padding: 2px 5px; text-align: right; font-variant-numeric: tabular-nums; }
.ppt-es .ppt-btn { height: 26px; padding: 0 10px; font-size: 12px; border-radius: 6px; box-sizing: border-box; }
.ppt-es-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: auto; padding-top: 2px; }
.ppt-es input[type="color"] { appearance: none; -webkit-appearance: none; width: 30px; height: 24px; padding: 2px; border: 1px solid var(--border, #e0e0e0); border-radius: 6px; background: var(--bg, #fff); cursor: pointer; box-sizing: border-box; }
.ppt-es input[type="color"]::-webkit-color-swatch-wrapper { padding: 0; }
.ppt-es input[type="color"]::-webkit-color-swatch { border: none; border-radius: 4px; }
.ppt-es input[type="color"]:disabled { opacity: .45; cursor: default; }
.ppt-es-hex { font: 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--text-muted, #666); min-width: 48px; }
.ppt-lib-item { position: relative; }
.ppt-rename { position: absolute; right: 6px; top: 6px; border: none; background: transparent; color: var(--text-dim, #888); cursor: pointer; font-size: 12px; padding: 2px 4px; border-radius: 5px; display: none; }
.ppt-lib-item:hover .ppt-rename { display: inline-flex; }
.ppt-rename:hover { background: var(--bg-hover, #eee); color: var(--text, #1a1a1a); }
.ppt-newmask { position: fixed; inset: 0; z-index: 2147483500; background: rgba(15,23,42,.45); display: flex; align-items: center; justify-content: center; padding: 12px; box-sizing: border-box; }
.ppt-newbox { width: min(1100px, calc(100vw - 24px)); height: min(840px, calc(100vh - 24px)); background: var(--bg, #fff); color: var(--text, #1a1a1a); border-radius: 14px; box-shadow: 0 24px 80px rgba(0,0,0,.35); display: flex; flex-direction: column; overflow: hidden; font-size: 13px; }
.ppt-newhead { padding: 13px 18px; border-bottom: 1px solid var(--border, #e0e0e0); display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.ppt-newhead b { font-size: 15px; }
.ppt-newhead .ppt-sub { color: var(--text-muted, #666); }
.ppt-newhead .ppt-x { margin-left: auto; }
.ppt-newlang { display: inline-flex; border: 1px solid var(--border, #e0e0e0); border-radius: 7px; overflow: hidden; flex-shrink: 0; }
.ppt-newlang button { border: none; background: var(--bg, #fff); color: var(--text-muted, #666); font-size: 11.5px; padding: 4px 9px; cursor: pointer; }
.ppt-newlang button + button { border-left: 1px solid var(--border, #e0e0e0); }
.ppt-newlang button.on { background: var(--accent, #245bce); color: var(--accent-contrast, var(--bg, #fff)); font-weight: 600; }
.ppt-newbody { flex: 1; min-height: 0; display: flex; }
.ppt-newleft { flex: 1; min-width: 0; display: flex; flex-direction: column; border-right: 1px solid var(--border, #e0e0e0); }
.ppt-newtoolbar { padding: 12px 14px 6px; display: flex; gap: 8px; align-items: center; flex-shrink: 0; }
.ppt-newtoolbar .ppt-lib-input { flex: 1; }
.ppt-newtags { padding: 0 14px 8px; display: flex; gap: 6px; flex-wrap: wrap; flex-shrink: 0; max-height: 64px; overflow: auto; }
.ppt-newtag { border: 1px solid var(--border, #e0e0e0); background: var(--bg, #fff); color: var(--text-muted, #666); border-radius: 999px; padding: 3px 10px; font-size: 11px; cursor: pointer; }
.ppt-newtag:hover { background: var(--bg-hover, #eeeeee); }
.ppt-newtag.on { background: var(--accent, #245bce); border-color: var(--accent, #245bce); color: var(--accent-contrast, var(--bg, #fff)); }
.ppt-newgrid { flex: 1; min-height: 0; overflow: auto; padding: 10px 14px 16px; display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 12px; align-content: start; }
.ppt-newcard { border: 2px solid transparent; border-radius: 10px; background: var(--bg-panel, #f5f5f5); padding: 6px; cursor: pointer; display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.ppt-newcard:hover { background: var(--bg-hover, #eeeeee); border-color: var(--border, #e0e0e0); }
.ppt-newcard.on { border-color: var(--accent, #245bce); background: var(--bg-selected, #e8e8e8); }
.ppt-newthumb { width: 100%; aspect-ratio: 16 / 9; border-radius: 7px; overflow: hidden; background: var(--bg-panel, #f5f5f5); border: 1px solid var(--border, #e0e0e0); display: flex; align-items: center; justify-content: center; }
.ppt-newthumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ppt-newthumb.blank { border-style: dashed; flex-direction: column; gap: 4px; color: var(--text-muted, #666); font-size: 26px; background: var(--bg-panel, #f5f5f5); }
.ppt-newthumb.blank small { font-size: 11px; }
.ppt-newname { font-size: 12.5px; font-weight: 700; color: var(--text, #1a1a1a); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-newname span { font-weight: 400; font-size: 10.5px; color: var(--text-muted, #666); margin-left: 5px; }
.ppt-newtagsrow { display: flex; gap: 4px; flex-wrap: wrap; }
.ppt-newtagchip { font-size: 10px; color: var(--text-muted, #666); background: var(--bg-hover, #eeeeee); border-radius: 999px; padding: 1px 6px; }
.ppt-newerr { grid-column: 1 / -1; color: var(--danger, #b71c1c); font-size: 12px; padding: 10px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ppt-newright { width: 340px; flex-shrink: 0; background: var(--bg-panel, #f5f5f5); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; overflow: auto; box-sizing: border-box; }
.ppt-newselected { font-size: 12px; color: var(--text-muted, #666); background: var(--bg, #fff); border: 1px solid var(--border, #e0e0e0); border-radius: 8px; padding: 8px 10px; }
.ppt-newselected b { color: var(--text, #1a1a1a); }
.ppt-newfield { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--text-muted, #666); }
.ppt-newfield textarea, .ppt-newfield input { width: 100%; box-sizing: border-box; border: 1px solid var(--border, #e0e0e0); border-radius: 7px; padding: 8px 10px; font: 12.5px/1.55 inherit; color: var(--text, #1a1a1a); background: var(--bg, #fff); outline: none; }
.ppt-newfield textarea { min-height: 138px; resize: vertical; }
.ppt-newfield textarea:focus, .ppt-newfield input:focus { border-color: var(--accent, #245bce); }
.ppt-newhint { font-size: 11.5px; line-height: 1.55; color: var(--text-muted, #666); word-break: break-all; }
.ppt-newmsg { font-size: 12px; line-height: 1.5; color: var(--warn, #b45309); background: color-mix(in srgb, var(--warn, #b45309) 14%, var(--bg, #fff)); border: 1px solid color-mix(in srgb, var(--warn, #b45309) 35%, var(--border, #e0e0e0)); border-radius: 7px; padding: 8px 10px; white-space: pre-wrap; word-break: break-word; }
.ppt-newactions { margin-top: auto; display: flex; gap: 8px; justify-content: flex-end; padding-top: 8px; }
.ppt-newbtn { width: 100%; justify-content: center; }
@media (max-width: 860px) {
  .ppt-newbody { flex-direction: column; }
  .ppt-newleft { border-right: none; border-bottom: 1px solid var(--border, #e0e0e0); }
  .ppt-newgrid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ppt-newright { width: auto; max-height: 48%; border-top: none; }
  .ppt-newbox { height: calc(100vh - 16px); height: calc(100dvh - 16px); }
}

.ppt-plib-pickrow { display: flex; gap: 6px; align-items: center; }
.ppt-plib-pickrow .ppt-sel { flex: 1; min-width: 0; }
.ppt-plibmask { position: fixed; inset: 0; z-index: 2147483500; background: rgba(0,0,0,.4); display: flex; align-items: center; justify-content: center; padding: 12px; box-sizing: border-box; }
.ppt-plibbox { width: min(1040px, calc(100vw - 24px)); height: min(780px, calc(100vh - 24px)); display: flex; flex-direction: column; background: var(--bg-panel, #fff); color: var(--text, #1a1a1a); border: 1px solid var(--border, #e0e0e0); border-radius: 12px; box-shadow: 0 24px 80px rgba(0,0,0,.35); overflow: hidden; font-size: 13px; }
.ppt-plibhead { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--border, #e0e0e0); flex-shrink: 0; }
.ppt-plibhead b { font-size: 15px; flex-shrink: 0; }
.ppt-plibhead .ppt-sub { flex: 1; min-width: 0; }
.ppt-plibheadactions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; margin-left: auto; }
.ppt-plibhead .ppt-x { margin-left: 0; }
.ppt-plibbody { flex: 1; min-height: 0; display: flex; }
.ppt-plibleft { width: 286px; flex-shrink: 0; border-right: 1px solid var(--border, #e0e0e0); background: var(--bg, #f8f9fb); display: flex; flex-direction: column; min-height: 0; }
.ppt-plibleftop { padding: 10px; display: flex; gap: 6px; align-items: center; border-bottom: 1px solid var(--border, #e5e7eb); }
.ppt-plibleftop .ppt-lib-input { flex: 1; min-width: 0; }
.ppt-pliblist { flex: 1; min-height: 0; overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 3px; }
.ppt-plibsec { font-size: 10.5px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--text-muted, #7b8494); padding: 8px 4px 4px; }
.ppt-plibitem { display: flex; align-items: center; gap: 8px; width: 100%; border: 1px solid transparent; background: transparent; color: var(--text, #1a1a1a); border-radius: 7px; padding: 7px 8px; text-align: left; cursor: pointer; font-size: 12.5px; }
.ppt-plibitem:hover { background: var(--bg-hover, #eef2f9); }
.ppt-plibitem.on { background: var(--accent-soft, #e3ecff); border-color: var(--border, #b8ccf8); }
.ppt-plibdot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; border: 1px solid rgba(0,0,0,.15); }
.ppt-plibname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.ppt-plibtag { font-size: 10px; color: var(--text-muted, #7b8494); background: var(--bg, #f1f3f6); border: 1px solid var(--border, #e5e7eb); padding: 1px 6px; border-radius: 999px; white-space: nowrap; }
.ppt-plibright { flex: 1; min-width: 0; min-height: 0; overflow: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.ppt-plibtitle { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ppt-plibtitle b { font-size: 15px; }
.ppt-plibrow2 { display: flex; gap: 12px; align-items: flex-start; }
.ppt-plibrow2 > .ppt-newfield { flex: 1; min-width: 0; }
.ppt-newfield select { width: 100%; box-sizing: border-box; border: 1px solid var(--border, #d8d8d8); border-radius: 7px; padding: 6px 8px; font: 12.5px/1.5 inherit; background: var(--bg, #fff); color: var(--text, #1a1a1a); }
.ppt-plibcolor { display: flex; align-items: center; gap: 6px; }
.ppt-plibcolor input[type="color"] { width: 32px; height: 30px; padding: 0; border: 1px solid var(--border, #d8d8d8); border-radius: 6px; background: none; flex-shrink: 0; }
.ppt-plibcolor input:not([type="color"]) { flex: 1; min-width: 0; width: 100%; border: 1px solid var(--border, #d8d8d8); border-radius: 7px; padding: 6px 8px; font-size: 12px; background: var(--bg, #fff); color: var(--text, #1a1a1a); }
.ppt-plibchecks { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; }
.ppt-plibchecks label { display: inline-flex; align-items: center; gap: 4px; }
.ppt-plibta { width: 100%; box-sizing: border-box; min-height: 62px; border: 1px solid var(--border, #d8d8d8); border-radius: 7px; padding: 7px 9px; font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--bg, #fff); color: var(--text, #1a1a1a); resize: vertical; }
.ppt-plibmsg { font-size: 12px; color: #b54708; background: #fff7e6; border: 1px solid #f5d9a8; border-radius: 7px; padding: 7px 10px; }
.ppt-plibactions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: auto; padding-top: 6px; }
.ppt-plibcodebtns { display: flex; gap: 6px; }
.ppt-plibcodehead { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--text-muted, #64748b); margin-top: 4px; }
.ppt-plibcodehead .ppt-btn { padding: 2px 8px; font-size: 11px; }
.ppt-plibdetails { border: 1px solid var(--border, #e0e4ec); border-radius: 8px; padding: 8px 10px; background: var(--bg, #f8f9fb); }
.ppt-plibdetails summary { cursor: pointer; font-size: 12px; color: var(--text-muted, #64748b); }
.ppt-plibdetails[open] summary { margin-bottom: 4px; }
.ppt-btn.danger { color: #fff; background: #dc2626; border-color: #dc2626; }
@media (max-width: 760px) {
  .ppt-plibbody { flex-direction: column; }
  .ppt-plibleft { width: auto; max-height: 40%; border-right: none; border-bottom: 1px solid var(--border, #e0e0e0); }
  .ppt-plibrow2 { flex-direction: column; }
}
@media (max-width: 640px) {
  .ppt-plibmask { padding: 0; }
  .ppt-plibbox { width: 100vw; height: 100vh; height: 100dvh; border-radius: 0; }
  .ppt-plibhead { padding: 10px 12px; gap: 6px; }
  .ppt-plibhead .ppt-sub { display: none; }
  .ppt-plibright { padding: 10px 12px; }
  .ppt-plibactions .ppt-btn, .ppt-plibcodehead .ppt-btn { padding: 6px 10px; font-size: 12.5px; }
}
.ppt-fixmask { position: fixed; inset: 0; z-index: 2147483500; background: rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center; }
.ppt-fixbox { width: min(580px, calc(100vw - 24px)); background: var(--bg, #fff); color: var(--text, #1a1a1a); border-radius: 12px; box-shadow: 0 16px 64px rgba(0,0,0,.3); padding: 16px 18px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
.ppt-fixhead { display: flex; align-items: center; gap: 8px; }
.ppt-fixhead b { font-size: 14px; }
.ppt-fixhead .ppt-x { margin-left: auto; }
.ppt-fixopt { display: flex; align-items: center; gap: 8px; cursor: pointer; font-size: 13px; }
.ppt-fixactions { display: flex; justify-content: flex-end; gap: 8px; }
.ppt-narr-ta { flex: 1 1 100%; width: 100%; box-sizing: border-box; min-height: 70px; resize: vertical; padding: 7px 9px; border: 1px solid var(--border, #e0e0e0); border-radius: 7px; font: 12px/1.6 inherit; color: var(--text, #1a1a1a); background: var(--bg, #fff); }
@media (max-width: 860px) { .ppt-main { flex-direction: column; } .ppt-left { border-right: none; border-bottom: 1px solid var(--border, #e0e0e0); flex-basis: 45%; } .ppt-splitter, .ppt-src-toggle { display: none !important; } }

/* Small screens: one pane at a time via tabs (library / editor / preview / export) so
   flex children never squeeze or overlap each other in a phone-sized viewport. */
.ppt-mobile-tabs { display: none; }
@media (max-width: 860px), (max-height: 560px) {
  .ppt-mask { height: 100vh; height: 100dvh; }
  .ppt-shell { padding-top: env(safe-area-inset-top); padding-bottom: env(safe-area-inset-bottom); box-sizing: border-box; }
  .ppt-head { padding: 8px 10px; gap: 6px; }
  .ppt-title { font-size: 14.5px; }
  .ppt-sub { display: none; }
  .ppt-x { padding: 6px 8px; font-size: 18px; }
  .ppt-mobile-tabs { display: flex; flex-shrink: 0; background: var(--bg-panel, #f5f5f5); border-bottom: 1px solid var(--border, #e0e0e0); }
  .ppt-mtab { flex: 1 1 0; min-width: 0; border: none; border-bottom: 2px solid transparent; background: none; padding: 10px 4px; font-size: 13px; font-weight: 500; color: var(--text-muted, #666); cursor: pointer; }
  .ppt-mtab.on { color: var(--accent, #245bce); border-bottom-color: var(--accent, #245bce); font-weight: 700; }
  .ppt-body { flex-direction: column; }
  .ppt-lib { display: none; width: auto; max-height: none; flex: 1 1 auto; min-height: 0; border-right: none; border-bottom: none; overflow: hidden; }
  .ppt-panel.ppt-m-lib .ppt-lib { display: flex; }
  .ppt-lib-head, .ppt-lib-strip { display: none; }
  .ppt-panel.ppt-m-lib .ppt-work { display: none; }
  .ppt-work { flex: 1 1 auto; }
  .ppt-main { flex-direction: column; flex: 1 1 auto; min-height: 0; }
  .ppt-left, .ppt-right { flex: 1 1 auto; min-height: 0; }
  .ppt-splitter, .ppt-src-toggle { display: none !important; }
  .ppt-left { border-right: none; border-bottom: none; }
  .ppt-panel.ppt-m-edit .ppt-right, .ppt-panel.ppt-m-preview .ppt-left { display: none; }
  .ppt-panel.ppt-m-edit .ppt-ta { padding: 10px 12px; font-size: 12.5px; }
  .ppt-bar { display: none; }
  .ppt-panel.ppt-m-export .ppt-bar { display: flex; flex: 1 1 auto; min-height: 0; flex-direction: column; flex-wrap: nowrap; align-items: stretch; gap: 8px; padding: 10px; overflow-y: auto; }
  .ppt-panel.ppt-m-export .ppt-bar .ppt-btn, .ppt-panel.ppt-m-export .ppt-bar .ppt-sel { width: 100%; min-height: 40px; justify-content: center; box-sizing: border-box; font-size: 13.5px; }
  .ppt-panel.ppt-m-export .ppt-bar .ppt-chip { align-self: flex-start; }
  .ppt-panel.ppt-m-export .ppt-main, .ppt-panel.ppt-m-export .ppt-dock, .ppt-panel.ppt-m-lib .ppt-dock { display: none; }
  .ppt-lib-top { padding: 8px; gap: 6px; }
  .ppt-lib-foot { padding: 8px; }
  .ppt-lib-item { padding: 10px; }
  .ppt-lib-row .ppt-btn, .ppt-lib-filters .ppt-btn { padding: 7px 10px; font-size: 12.5px; }
  .ppt-panel.ppt-m-lib .ppt-lib-err { display: block; }
  .ppt-lib-input, .ppt-sel { min-height: 36px; box-sizing: border-box; font-size: 13px; }
  .ppt-pvhead { flex-wrap: wrap; padding: 6px 8px; gap: 6px; }
  .ppt-pvhead .ppt-btn { padding: 7px 12px; font-size: 13px; }
  .ppt-pvhead .ppt-muted { display: none; }
  .ppt-framewrap { padding: 8px; }
  .ppt-dock { max-height: 46vh; }
  .ppt-dock-tabs { padding: 4px 8px 0; }
  .ppt-tab { padding: 8px 12px; }
  .ppt-dock-body { padding: 8px; gap: 8px; }
  .ppt-aiinput { min-width: 0; flex-basis: 100%; }
  .ppt-foot { padding: 6px 10px; gap: 6px; max-height: 28vh; overflow-y: auto; font-size: 11.5px; }
  .ppt-foot-tool { display: none; }
  .ppt-present-top { height: auto; min-height: 44px; flex-wrap: nowrap; overflow-x: auto; gap: 6px; padding: 6px 8px; -webkit-overflow-scrolling: touch; }
  .ppt-present-count { flex-shrink: 0; }
  .ppt-present-hint { display: none !important; }
  .ppt-present-actions { margin-left: 0; flex-wrap: nowrap; flex-shrink: 0; gap: 3px; }
  .ppt-present-actions .ppt-btn { padding: 8px 6px; font-size: 12.5px; }
  .ppt-present-actions .ppt-sel { max-width: 106px; }
  .ppt-present-lbl-full { display: none; }
  .ppt-present-lbl-short { display: inline; }
  .ppt-notes { max-height: 32vh; }
  .ppt-voice-mask { padding-top: 12px; }
  .ppt-voice-pop { max-height: calc(100vh - 24px); max-height: calc(100dvh - 24px); }
  .ppt-fixactions { flex-wrap: wrap; }
  .ppt-framewrap { align-items: center; }
}
@media (max-width: 350px) {
  .ppt-present-top { flex-wrap: wrap; }
  .ppt-present-actions { flex-wrap: wrap; }
}

/* ---- web editor modal (GrapesJS host chrome) ---- */
.ppt-framewrap { position: relative; }
.ppt-hidden-tag { display: inline-flex; align-items: center; font-size: 10.5px; color: #6b7280; background: #eef0f3; border: 1px solid #d9dee7; border-radius: 999px; padding: 1px 7px; white-space: nowrap; }
.ppt-hidden-badge { position: absolute; top: 22px; right: 22px; background: rgba(15,23,42,.72); color: #fff; font-size: 11px; padding: 2px 9px; border-radius: 999px; pointer-events: none; z-index: 2; }
.ppt-btn.danger { color: #fff; background: #dc2626; border-color: #dc2626; }
.ppt-btn.danger:hover { background: #b91c1c; }
.ppt-wemask { position: fixed; inset: 0; z-index: 2147480000; background: rgba(15,23,42,.45); display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; }
.ppt-webox { position: relative; width: min(1360px, 96vw); height: min(900px, 94vh); background: var(--bg, #fff); color: var(--text, #1a1a1a); border: 1px solid var(--border, #e0e0e0); border-radius: 12px; box-shadow: 0 24px 80px rgba(0,0,0,.35); display: flex; flex-direction: column; overflow: hidden; font-size: 13px; }
.ppt-wehead { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border-bottom: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); flex-shrink: 0; flex-wrap: wrap; }
.ppt-wehead b { font-size: 14px; }
.ppt-wegroups { display: flex; align-items: center; gap: 4px; padding-right: 8px; border-right: 1px solid var(--border, #e0e0e0); }
.ppt-wegroups .ppt-btn { padding: 3px 8px; font-size: 12px; }
.ppt-wecount { white-space: nowrap; }
.ppt-weheadspace { flex: 1; min-width: 8px; }
.ppt-westatus { font-size: 11.5px; border-radius: 999px; padding: 1px 9px; white-space: nowrap; border: 1px solid transparent; }
.ppt-westatus.loading, .ppt-westatus.saving, .ppt-westatus.syncing, .ppt-westatus.ai { color: #b45309; background: #fff7e6; border-color: #f5d9a8; }
.ppt-westatus.ready, .ppt-westatus.saved { color: #15803d; background: #ecfdf3; border-color: #bbf7d0; }
.ppt-westatus.conflict, .ppt-westatus.error { color: #b91c1c; background: #fef2f2; border-color: #fecaca; }
.ppt-weconfirm { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: #fff7e6; border-bottom: 1px solid #f5d9a8; color: #92400e; font-size: 12px; flex-shrink: 0; }
.ppt-weconflict { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: #fef2f2; border-bottom: 1px solid #fecaca; color: #991b1b; font-size: 12px; flex-shrink: 0; flex-wrap: wrap; }
.ppt-weconflict-title { font-weight: 700; }
.ppt-weconflict-files { color: #b45309; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ppt-webody { flex: 1; min-height: 0; display: flex; background: #fff; position: relative; }
.ppt-weframe { width: 100%; height: 100%; border: none; display: block; }
.ppt-welock { position: absolute; inset: 0; background: rgba(255,255,255,.72); display: flex; align-items: center; justify-content: center; z-index: 5; }
.ppt-welockbox { background: #fff; border: 1px solid var(--border, #e0e0e0); border-radius: 10px; padding: 12px 18px; font-size: 13px; box-shadow: 0 8px 32px rgba(0,0,0,.18); color: #374151; max-width: 460px; text-align: center; }
.ppt-hismask { position: absolute; inset: 0; z-index: 12; background: rgba(15,23,42,.35); display: flex; justify-content: flex-end; }
.ppt-hisbox { width: min(470px, 94%); height: 100%; background: var(--bg, #fff); border-left: 1px solid var(--border, #e0e0e0); display: flex; flex-direction: column; box-shadow: -12px 0 40px rgba(0,0,0,.18); min-height: 0; }
.ppt-hishead { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); flex-shrink: 0; }
.ppt-hishead b { font-size: 13.5px; }
.ppt-hishead .ppt-muted { flex: 1; }
.ppt-hismsg { padding: 7px 12px; background: #ecfdf3; border-bottom: 1px solid #bbf7d0; color: #15803d; font-size: 12px; flex-shrink: 0; }
.ppt-hislist { flex: 1; min-height: 0; overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
.ppt-hisitem { border: 1px solid var(--border, #e5e7eb); border-radius: 8px; padding: 7px 9px; display: flex; flex-direction: column; gap: 5px; background: var(--bg, #fff); }
.ppt-hisitem.on { border-color: var(--accent, #245bce); box-shadow: 0 0 0 1px var(--accent, #245bce); }
.ppt-hisrow { display: flex; align-items: center; gap: 6px; }
.ppt-hiskind { font-size: 10.5px; font-weight: 700; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--border, #e0e0e0); background: #f8f9fb; color: #4b5563; white-space: nowrap; }
.ppt-hiskind.conflict { color: #b91c1c; background: #fef2f2; border-color: #fecaca; }
.ppt-hiskind.save { color: #15803d; background: #ecfdf3; border-color: #bbf7d0; }
.ppt-hiskind.restore { color: #1d4ed8; background: #eff6ff; border-color: #bfdbfe; }
.ppt-hiskind.base { color: #6b7280; }
.ppt-histime { font-size: 11.5px; color: var(--text-muted, #4b5563); }
.ppt-hishash { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; color: var(--text-dim, #9ca3af); margin-left: auto; }
.ppt-hispreview { font-size: 12px; color: var(--text, #374151); line-height: 1.45; word-break: break-word; }
@media (max-width: 760px) {
  .ppt-wemask { padding: 0; }
  .ppt-webox { width: 100vw; height: 100vh; height: 100dvh; border-radius: 0; }
  .ppt-wehead { padding: 8px 10px; gap: 6px; }
  .ppt-wehead .ppt-wegroups { border-right: none; padding-right: 0; }
  .ppt-weai { padding: 6px 8px 8px; }
  .ppt-weai .ppt-ac-hint { display: none; }
}
`;

const CSS_V2 = `
/* ================= stage-first workspace UI (v2) ================= */
.ppt-panel { position: relative; }
.ppt-shell { position: relative; }
.ppt-ic { display: block; flex: 0 0 auto; }
.ppt-head { height: 48px; padding: 0 12px; gap: 8px; background: var(--bg-panel, #f5f5f5); border-bottom: 1px solid var(--border, #e0e0e0); overflow: visible; position: relative; z-index: 20; }
.ppt-v2-doc { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.ppt-v2-title { font-size: 13.5px; font-weight: 600; letter-spacing: -.1px; color: var(--text, #1a1a1a); max-width: 220px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-v2-save { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--text-dim, #888); white-space: nowrap; }
.ppt-v2-save.dirty { color: var(--warn, #b45309); font-weight: 600; }
.ppt-v2-save .ppt-ic { color: var(--ok, #15803d); }
.ppt-v2-spacer { flex: 1; min-width: 4px; }
.ppt-v2-actions { display: flex; align-items: center; gap: 4px; }
.ppt-menuhost { position: relative; display: inline-flex; }
.ppt-hbtn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--text, #1a1a1a); font-size: 12.5px; font-weight: 500; white-space: nowrap; cursor: pointer; transition: background .12s ease, border-color .12s ease; }
.ppt-hbtn:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); }
.ppt-hbtn:disabled { opacity: .5; cursor: not-allowed; }
.ppt-hbtn.primary { background: var(--accent, #245bce); color: var(--accent-contrast, #fff); font-weight: 600; padding: 0 12px; }
.ppt-hbtn.primary:hover:not(:disabled) { background: var(--accent-hover, #1d4ed8); }
.ppt-hbtn.outline { border-color: var(--border, #e0e0e0); }
.ppt-hbtn.active { background: color-mix(in srgb, var(--accent, #245bce) 14%, transparent); color: var(--accent, #245bce); }
.ppt-hbtn.sm { height: 26px; padding: 0 8px; font-size: 11.5px; border-color: var(--border, #e0e0e0); }
.ppt-hbtn.warn { color: var(--warn, #b45309); border-color: color-mix(in srgb, var(--warn, #b45309) 45%, var(--border, #e0e0e0)); }
.ppt-hbtn .ppt-chev { width: 13px; height: 13px; opacity: .7; }
.ppt-hbtn-label { max-width: 120px; overflow: hidden; text-overflow: ellipsis; }
.ppt-icbtn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: none; border-radius: 7px; background: transparent; color: var(--text-muted, #666); cursor: pointer; flex: 0 0 auto; }
.ppt-icbtn:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); color: var(--text, #1a1a1a); }
.ppt-icbtn:disabled { opacity: .45; cursor: not-allowed; }
.ppt-head .ppt-x { margin-left: 2px; }
.ppt-head:has(> [data-ext-corner-group]) > .ppt-x { margin-left: 0; }
.ppt-hbtn:focus-visible, .ppt-icbtn:focus-visible, .ppt-sbtn:focus-visible, .ppt-btn:focus-visible, .ppt-input:focus-visible, .ppt-ai-input:focus-visible, .ppt-ai-scope:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent, #245bce) 55%, transparent); outline-offset: 2px; }
.ppt-hbtn:focus:not(:focus-visible), .ppt-btn:focus:not(:focus-visible) { outline: none; }

/* menus */
.ppt-menu { position: absolute; z-index: 60; min-width: 250px; padding: 6px; display: flex; flex-direction: column; background: var(--bg, #fff); border: 1px solid var(--border, #e0e0e0); border-radius: 11px; box-shadow: 0 18px 50px rgba(0,0,0,.35); color: var(--text, #1a1a1a); font-size: 12.5px; }
.ppt-menu.right { right: 0; top: calc(100% + 6px); }
.ppt-menu.left { left: 0; top: calc(100% + 6px); }
.ppt-menu-title { padding: 5px 9px 4px; font-size: 11px; color: var(--text-dim, #888); }
.ppt-menu-item { width: 100%; display: flex; align-items: flex-start; gap: 9px; text-align: left; border: none; background: transparent; color: inherit; padding: 7px 9px; border-radius: 7px; cursor: pointer; }
.ppt-menu-item:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); }
.ppt-menu-item:disabled { opacity: .45; cursor: not-allowed; }
.ppt-menu-ic { width: 16px; height: 16px; margin-top: 2px; color: var(--text-muted, #666); display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; }
.ppt-menu-check { width: 16px; margin-top: 2px; color: var(--accent, #245bce); display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; }
.ppt-menu-txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ppt-menu-txt b { font-size: 12.5px; font-weight: 500; }
.ppt-menu-txt small { font-size: 11px; color: var(--text-dim, #888); }
.ppt-menu-sep { height: 1px; background: var(--border, #e0e0e0); margin: 5px 4px; opacity: .6; }
.ppt-menu-row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 9px; border: none; background: transparent; border-radius: 7px; color: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.ppt-menu-row:hover { background: var(--bg-hover, #eeeeee); }

/* workspace popover */
.ppt-wspop { width: 376px; max-width: calc(100vw - 24px); padding: 0; overflow: hidden; }
.ppt-ws-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px 8px; }
.ppt-ws-title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ppt-ws-title b { font-size: 12.5px; font-weight: 600; }
.ppt-ws-path { font-size: 10.5px; color: var(--text-dim, #888); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.ppt-ws-chips { display: flex; gap: 5px; flex-wrap: wrap; padding: 0 12px 9px; }
.ppt-ws-chip { border: 1px solid var(--border, #e0e0e0); background: transparent; color: var(--text-muted, #666); font-size: 11px; padding: 2px 9px; border-radius: 999px; cursor: pointer; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ppt-ws-chip:hover { background: var(--bg-hover, #eeeeee); color: var(--text, #1a1a1a); }
.ppt-ws-chip.on { background: color-mix(in srgb, var(--accent, #245bce) 14%, transparent); border-color: color-mix(in srgb, var(--accent, #245bce) 45%, var(--border, #e0e0e0)); color: var(--accent, #245bce); font-weight: 600; }
.ppt-ws-chip.add { border-style: dashed; }
.ppt-ws-addrow { display: flex; gap: 6px; padding: 0 10px 8px; align-items: center; }
.ppt-input { width: 100%; height: 32px; border: 1px solid var(--border, #e0e0e0); border-radius: 8px; background: var(--bg, #fff); color: var(--text, #1a1a1a); padding: 0 10px; font-size: 12.5px; outline: none; box-sizing: border-box; }
.ppt-input::placeholder { color: var(--text-dim, #888); }
.ppt-input:focus { border-color: var(--accent, #245bce); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #245bce) 20%, transparent); }
.ppt-ws-searchrow { display: flex; align-items: center; gap: 6px; margin: 0 10px 6px; height: 30px; padding: 0 8px; border: 1px solid var(--border, #e0e0e0); border-radius: 8px; background: var(--bg, #fff); color: var(--text-dim, #888); }
.ppt-ws-searchrow input { flex: 1; min-width: 0; border: none; outline: none; background: transparent; font-size: 12px; color: var(--text, #1a1a1a); }
.ppt-ws-sec { padding: 6px 12px 4px; font-size: 10.5px; color: var(--text-dim, #888); display: flex; justify-content: space-between; }
.ppt-ws-list { max-height: 268px; overflow: auto; padding: 0 6px 6px; display: flex; flex-direction: column; gap: 1px; }
.ppt-ws-item { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; border: none; background: transparent; padding: 6px 7px; border-radius: 7px; color: var(--text, #1a1a1a); cursor: pointer; }
.ppt-ws-item:hover { background: var(--bg-hover, #eeeeee); }
.ppt-ws-item.on { background: var(--bg-selected, #e8e8e8); }
.ppt-ws-ico { width: 26px; height: 26px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; background: var(--bg, #fff); border: 1px solid var(--border, #e0e0e0); color: var(--text-muted, #666); flex: 0 0 auto; }
.ppt-ws-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.ppt-ws-main b { font-size: 12px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-ws-main small { font-size: 10.5px; color: var(--text-dim, #888); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-ws-chk { color: var(--accent, #245bce); display: inline-flex; flex: 0 0 auto; }
.ppt-ws-foot { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 8px 10px; border-top: 1px solid var(--border, #e0e0e0); background: color-mix(in srgb, var(--bg-panel, #f5f5f5) 60%, transparent); }
.ppt-sbtn { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--border, #e0e0e0); background: transparent; color: var(--text, #1a1a1a); font-size: 11.5px; white-space: nowrap; cursor: pointer; }
.ppt-sbtn:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); }
.ppt-sbtn:disabled { opacity: .5; cursor: not-allowed; }
.ppt-sbtn.primary { background: var(--accent, #245bce); border-color: var(--accent, #245bce); color: var(--accent-contrast, #fff); font-weight: 600; }
.ppt-sbtn.primary:hover:not(:disabled) { background: var(--accent-hover, #1d4ed8); }

/* workspace layout */
.ppt-main { flex: 1; min-height: 0; min-width: 0; display: flex; position: relative; overflow: hidden; }
.ppt-rail { width: 156px; flex: 0 0 156px; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: color-mix(in srgb, var(--bg-panel, #f5f5f5) 88%, var(--bg, #fff)); border-right: 1px solid var(--border, #e0e0e0); overflow: hidden; }
.ppt-rail-head { height: 38px; flex: 0 0 38px; display: flex; align-items: center; justify-content: space-between; padding: 0 4px 0 12px; color: var(--text-muted, #666); font-size: 11.5px; font-weight: 600; }
.ppt-rail-count { color: var(--text-dim, #888); font-weight: 500; margin-left: 4px; }
.ppt-rail-list { flex: 1; min-height: 0; overflow-y: auto; padding: 2px 8px 8px; scrollbar-width: thin; }
.ppt-rail-foot { flex: 0 0 auto; padding: 8px; border-top: 1px solid var(--border, #e0e0e0); }
.ppt-rail-new { width: 100%; height: 32px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; border-radius: 8px; border: 1px solid var(--border, #e0e0e0); background: transparent; color: var(--text-muted, #666); font-size: 12px; font-weight: 500; cursor: pointer; }
.ppt-rail-new:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); color: var(--text, #1a1a1a); }
.ppt-rail-new:disabled { opacity: .5; cursor: not-allowed; }
.ppt-thumb-item { display: block; width: 100%; height: 104px; padding: 6px; margin: 0 0 4px; border: none; border-radius: 8px; background: transparent; color: var(--text, #1a1a1a); text-align: left; box-sizing: border-box; cursor: pointer; }
.ppt-thumb-item:hover { background: var(--bg-hover, #eeeeee); }
.ppt-thumb-item.active { background: var(--bg-selected, #e8e8e8); }
.ppt-thumb-meta { display: flex; align-items: center; justify-content: space-between; height: 16px; margin-bottom: 4px; }
.ppt-thumb-num { font-size: 11px; color: var(--text-dim, #888); line-height: 1; padding-left: 2px; font-variant-numeric: tabular-nums; }
.ppt-thumb-item.active .ppt-thumb-num { color: var(--accent, #245bce); font-weight: 700; }
.ppt-thumb-hidden { display: inline-flex; color: var(--text-dim, #888); }
.ppt-thumb-item.is-hidden .ppt-thumb-clip { opacity: .45; }
.ppt-thumb-clip { display: block; position: relative; width: 128px; height: 72px; border-radius: 5px; overflow: hidden; background: #fff; box-shadow: 0 0 0 1px rgba(0,0,0,.16); }
.ppt-thumb-item.active .ppt-thumb-clip { box-shadow: 0 0 0 2px var(--accent, #245bce), 0 2px 8px rgba(0,0,0,.18); }
.ppt-thumb-frame { position: absolute; left: 0; top: 0; border: 0; transform-origin: top left; pointer-events: none; background: transparent; display: block; }
.ppt-thumb-ph { display: block; width: 100%; height: 100%; background: color-mix(in srgb, var(--bg-panel, #f5f5f5) 80%, var(--bg, #fff)); }

/* source drawer */
.ppt-left.ppt-source-pane { background: var(--bg, #fff); border-right: 1px solid var(--border, #e0e0e0); }
.ppt-source-inner { display: flex; flex-direction: column; height: 100%; min-height: 0; flex: 1; }
.ppt-source-head { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 12px; border-bottom: 1px solid var(--border, #e0e0e0); flex: 0 0 auto; background: var(--bg-panel, #f5f5f5); font-size: 12px; }
.ppt-source-head b { font-weight: 600; }
.ppt-source-head .muted { flex: 1; min-width: 0; color: var(--text-dim, #888); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-source-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 10px; border-top: 1px solid var(--border, #e0e0e0); flex: 0 0 auto; background: var(--bg-panel, #f5f5f5); }
.ppt-source-hint { width: 100%; color: var(--text-dim, #888); font-size: 11px; }
.ppt-source-modebar { display: flex; gap: 8px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--border, #e0e0e0); flex-wrap: wrap; flex-shrink: 0; }
.ppt-source-pane .ppt-ta { background: var(--bg, #fff); }
.ppt-left.ppt-source-pane > div[style] { height: 100%; } /* legacy lazy container resets if any */

/* stage */
.ppt-stage { flex: 1; min-width: 0; min-height: 0; position: relative; display: flex; flex-direction: column; background: color-mix(in srgb, var(--bg-panel, #f5f5f5) 72%, #000 4%); overflow: hidden; }
.ppt-framewrap { flex: 1; min-height: 0; overflow: auto; padding: 20px; display: flex; justify-content: center; align-items: center; position: relative; }
.ppt-frame { display: block; max-width: 100%; flex-shrink: 0; border: 1px solid var(--border, #e0e0e0); border-radius: 7px; background: var(--bg, #fff); box-shadow: 0 10px 34px rgba(0,0,0,.16); }
.ppt-hidden-badge { top: 22px; right: 22px; }
.ppt-stage-arrow { position: absolute; top: 50%; transform: translateY(-50%); width: 34px; height: 34px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--border, #e0e0e0); background: color-mix(in srgb, var(--bg, #fff) 88%, transparent); color: var(--text-muted, #666); z-index: 4; cursor: pointer; opacity: .75; }
.ppt-stage-arrow:hover:not(:disabled) { opacity: 1; color: var(--text, #1a1a1a); }
.ppt-stage-arrow:disabled { opacity: .25; cursor: default; }
.ppt-stage-arrow.left { left: 12px; }
.ppt-stage-arrow.right { right: 12px; }
.ppt-empty { width: 100%; display: flex; align-items: center; justify-content: center; }
.ppt-empty-card { width: min(520px, 92%); background: var(--bg, #fff); border: 1px solid var(--border, #e0e0e0); border-radius: 14px; padding: 28px 24px; text-align: center; box-shadow: 0 10px 34px rgba(0,0,0,.12); }
.ppt-empty-card h2 { margin: 0 0 6px; font-size: 16px; font-weight: 600; color: var(--text, #1a1a1a); }
.ppt-empty-card p { margin: 0 0 18px; font-size: 12.5px; color: var(--text-dim, #888); }
.ppt-empty-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; }
.ppt-stage-banners { position: absolute; top: 10px; left: 50%; transform: translateX(-50%); z-index: 12; max-width: min(760px, 92%); display: flex; flex-direction: column; align-items: center; gap: 6px; width: max-content; pointer-events: none; }
.ppt-stage-banner { max-width: 100%; display: flex; align-items: center; gap: 8px; padding: 7px 10px 7px 12px; border-radius: 9px; border: 1px solid var(--border, #e0e0e0); background: var(--bg, #fff); box-shadow: 0 8px 24px rgba(0,0,0,.18); font-size: 12px; color: var(--text, #1a1a1a); pointer-events: auto; }
.ppt-stage-banner.err { border-color: color-mix(in srgb, var(--danger, #b71c1c) 45%, var(--border, #e0e0e0)); color: var(--danger, #b71c1c); }
.ppt-stage-banner.warn { border-color: color-mix(in srgb, var(--warn, #b45309) 45%, var(--border, #e0e0e0)); color: var(--warn, #b45309); }
.ppt-stage-banner span { min-width: 0; overflow-wrap: anywhere; }
.ppt-pagepill { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 6; display: inline-flex; align-items: center; gap: 2px; height: 34px; padding: 3px; border-radius: 999px; background: color-mix(in srgb, var(--bg, #fff) 92%, transparent); border: 1px solid var(--border, #e0e0e0); box-shadow: 0 6px 20px rgba(0,0,0,.22); backdrop-filter: blur(10px); }
.ppt-pill-arrow { border: none; background: transparent; color: var(--text-muted, #666); width: 28px; height: 26px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.ppt-pill-arrow:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); color: var(--text, #1a1a1a); }
.ppt-pill-arrow:disabled { opacity: .35; cursor: not-allowed; }
.ppt-pill-mid { border: none; background: transparent; color: var(--text, #1a1a1a); height: 26px; border-radius: 999px; display: inline-flex; align-items: center; gap: 5px; padding: 0 10px; font-size: 12px; font-variant-numeric: tabular-nums; cursor: pointer; }
.ppt-pill-mid:hover, .ppt-pill-mid.open { background: var(--bg-hover, #eeeeee); }
.ppt-pill-mid b { font-weight: 600; }
.ppt-pill-mid .total { color: var(--text-dim, #888); }
.ppt-pagepop { position: absolute; left: 50%; bottom: 56px; transform: translateX(-50%); width: min(340px, 92%); z-index: 30; display: flex; flex-direction: column; background: var(--bg, #fff); border: 1px solid var(--border, #e0e0e0); border-radius: 12px; box-shadow: 0 18px 50px rgba(0,0,0,.35); overflow: hidden; }
.ppt-pagepop-list { max-height: 310px; overflow: auto; padding: 6px; }
.ppt-pagepop-item { width: 100%; display: flex; align-items: center; gap: 8px; text-align: left; border: none; background: transparent; border-radius: 7px; padding: 7px 8px; color: var(--text, #1a1a1a); cursor: pointer; }
.ppt-pagepop-item:hover { background: var(--bg-hover, #eeeeee); }
.ppt-pagepop-item.active { background: color-mix(in srgb, var(--accent, #245bce) 14%, transparent); }
.ppt-pagepop-item .n { width: 22px; text-align: right; color: var(--text-dim, #888); font-size: 11.5px; font-variant-numeric: tabular-nums; flex: 0 0 auto; }
.ppt-pagepop-item.active .n { color: var(--accent, #245bce); font-weight: 700; }
.ppt-pagepop-item .t { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12px; }
.ppt-pagepop-item.is-hidden .t { color: var(--text-dim, #888); }
.ppt-pagepop-item .hidden-ic { color: var(--text-dim, #888); display: inline-flex; }
.ppt-pagepop-foot { border-top: 1px solid var(--border, #e0e0e0); padding: 6px; display: flex; flex-wrap: wrap; gap: 4px; }
.ppt-pagepop-foot button { border: none; background: transparent; border-radius: 7px; padding: 5px 8px; font-size: 11.5px; color: var(--text-muted, #666); display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.ppt-pagepop-foot button:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); color: var(--text, #1a1a1a); }
.ppt-pagepop-foot button:disabled { opacity: .45; cursor: not-allowed; }
.ppt-pagepop-foot button.danger:hover:not(:disabled) { color: var(--danger, #b71c1c); background: color-mix(in srgb, var(--danger, #b71c1c) 10%, transparent); }

/* right task pane */
.ppt-pane { width: 360px; flex: 0 0 360px; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--bg-panel, #f5f5f5); border-left: 1px solid var(--border, #e0e0e0); overflow: hidden; }
.ppt-pane-head { height: 42px; flex: 0 0 42px; display: flex; align-items: center; gap: 8px; padding: 0 6px 0 14px; border-bottom: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); }
.ppt-pane-head b { font-size: 12.5px; font-weight: 600; white-space: nowrap; }
.ppt-pane-head .sub { color: var(--text-dim, #888); font-size: 11.5px; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-pane-body { flex: 1; min-height: 0; overflow: auto; padding: 12px 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.ppt-pane .ppt-dock-body { flex: 1; min-height: 0; overflow: auto; padding: 12px 14px 16px; display: flex; flex-direction: column; gap: 10px; align-items: stretch; flex-wrap: nowrap; }
.ppt-pane .ppt-narr-head, .ppt-pane .ppt-narr-actions { width: 100%; margin-bottom: 0; }
.ppt-pane .ppt-narr-ta { min-height: 150px; flex: 1 1 auto; }
.ppt-pane .ppt-narr-actions .ppt-muted { flex: 1 1 100%; }
@media (max-width: 1180px) {
  .ppt-pane { position: absolute; right: 0; top: 0; bottom: 0; z-index: 25; width: min(360px, 94%); flex: none; box-shadow: -12px 0 34px rgba(0,0,0,.25); background: var(--bg, #fff); }
}

/* AI command bar */
.ppt-ai { flex: 0 0 auto; min-height: 58px; background: var(--bg-panel, #f5f5f5); border-top: 1px solid var(--border, #e0e0e0); display: flex; align-items: center; padding: 8px 14px; z-index: 15; }
.ppt-ai-inner { width: 100%; max-width: 1480px; margin: 0 auto; display: flex; align-items: flex-end; gap: 8px; }
.ppt-ai-inner > .ppt-ai-mark, .ppt-ai-inner > .ppt-scope-picker { margin-bottom: 6px; }
.ppt-ai-mark { display: inline-flex; align-items: center; gap: 5px; color: var(--accent, #245bce); font-weight: 700; font-size: 12px; flex: 0 0 auto; padding: 0 2px; }
.ppt-ai-scope { height: 32px; border-radius: 8px; border: 1px solid var(--border, #e0e0e0); background: var(--bg, #fff); color: var(--text-muted, #666); font-size: 11.5px; padding: 0 6px; max-width: 150px; flex: 0 0 auto; outline: none; }
/* Scope picker: desktop select + narrow-screen icon popover */
.ppt-scope-picker { position: relative; flex: 0 0 auto; display: flex; align-items: center; }
.ppt-ai-scope-icon { display: none; width: 32px; height: 32px; padding: 0; border: 1px solid var(--border, #e0e0e0); border-radius: 8px; background: var(--bg, #fff); color: var(--text-muted, #666); align-items: center; justify-content: center; cursor: pointer; flex: 0 0 auto; }
.ppt-ai-scope-icon:hover { color: var(--text, #1a1a1a); background: var(--bg-hover, #eeeeee); }
.ppt-ai-scope-icon:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent, #245bce) 55%, transparent); outline-offset: 2px; }
.ppt-scope-menu { position: absolute; left: 0; bottom: calc(100% + 6px); z-index: 70; min-width: 196px; padding: 5px; display: flex; flex-direction: column; gap: 2px; background: var(--bg, #fff); color: var(--text, #1a1a1a); border: 1px solid var(--border, #e0e0e0); border-radius: 10px; box-shadow: 0 12px 32px rgba(0, 0, 0, .2); }
.ppt-scope-item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 8px; border: none; border-radius: 7px; background: transparent; color: var(--text, #1a1a1a); text-align: left; font-family: inherit; cursor: pointer; }
.ppt-scope-item:hover { background: var(--bg-hover, #eeeeee); }
.ppt-scope-item.on { background: color-mix(in srgb, var(--accent, #245bce) 12%, transparent); color: var(--accent, #245bce); }
.ppt-scope-item-ic { display: inline-flex; align-items: center; justify-content: center; width: 20px; flex: 0 0 auto; }
.ppt-scope-item-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ppt-scope-item-text b { font-size: 12px; font-weight: 600; line-height: 1.3; }
.ppt-scope-item-text small { font-size: 10.5px; line-height: 1.3; color: var(--text-dim, #888); }
.ppt-scope-item.on .ppt-scope-item-text small { color: inherit; opacity: .78; }
.ppt-scope-check { display: inline-flex; align-items: center; justify-content: center; width: 16px; flex: 0 0 auto; }
/* Shared AI composer (main bottom bar + web editor footer) */
.ppt-ac { position: relative; flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.ppt-ac.drag { outline: 1.5px dashed var(--accent, #245bce); outline-offset: 2px; border-radius: 10px; }
.ppt-ac-header { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.ppt-ac-header .ppt-ai-scope { height: 26px; font-size: 11px; }
.ppt-ac-header .ppt-ai-scope-icon { width: 26px; height: 26px; border-radius: 7px; }
.ppt-ac-hint { font-size: 11px; color: var(--text-dim, #888); min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-ac-box { position: relative; display: flex; flex-direction: column; border: 1px solid var(--border, #e0e0e0); border-radius: 10px; background: var(--bg, #fff); transition: border-color .12s ease, box-shadow .12s ease; }
.ppt-ac-box:focus-within { border-color: var(--accent, #245bce); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #245bce) 20%, transparent); }
.ppt-ac.drag .ppt-ac-box { border-color: var(--accent, #245bce); }
.ppt-ac-images { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 9px 0; }
.ppt-ac-thumb { position: relative; display: inline-flex; }
.ppt-ac-thumb img { width: 44px; height: 44px; object-fit: cover; border-radius: 6px; border: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); cursor: zoom-in; display: block; }
.ppt-ac-thumb-x { position: absolute; top: -5px; right: -5px; width: 16px; height: 16px; padding: 0; border: 1px solid var(--border, #d0d0d0); border-radius: 50%; background: var(--bg, #fff); color: var(--text-muted, #666); display: inline-flex; align-items: center; justify-content: center; line-height: 1; cursor: pointer; }
.ppt-ac-line { display: flex; align-items: flex-end; gap: 4px; padding: 3px 6px 4px 0; flex-wrap: nowrap; }
.ppt-ac-ta { flex: 1 1 0; min-width: 80px; width: auto; min-height: 36px; max-height: 120px; resize: none; border: none; outline: none; background: transparent; color: var(--text, #1a1a1a); font-family: inherit; font-size: 12.5px; line-height: 1.5; padding: 8px 4px 8px 10px; box-sizing: border-box; overflow-y: hidden; }
.ppt-ac-ta::placeholder { color: var(--text-dim, #888); }
.ppt-ac-ta:disabled { opacity: .6; cursor: not-allowed; }
.ppt-ac-tools { display: inline-flex; align-items: center; gap: 1px; flex: 0 0 auto; margin-left: auto; padding-bottom: 3px; }
.ppt-ac-voice { display: inline-flex; align-items: center; }
.ppt-ac-btn { width: 26px; height: 26px; border: none; border-radius: 6px; background: transparent; color: var(--text-muted, #666); display: inline-flex; align-items: center; justify-content: center; padding: 0; cursor: pointer; flex: 0 0 auto; }
.ppt-ac-btn:hover:not(:disabled) { background: var(--bg-hover, #eeeeee); color: var(--text, #1a1a1a); }
.ppt-ac-btn:disabled { opacity: .4; cursor: not-allowed; }
.ppt-ac-btn.danger:hover:not(:disabled) { color: var(--danger, #b71c1c); background: color-mix(in srgb, var(--danger, #b71c1c) 10%, transparent); }
.ppt-ac-btn:focus-visible, .ppt-ac-send:focus-visible, .ppt-ac-thumb-x:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent, #245bce) 55%, transparent); outline-offset: 1px; }
.ppt-ac-send { height: 28px; margin-left: 3px; padding: 0 11px; border-radius: 8px; border: 1px solid transparent; background: var(--accent, #245bce); color: var(--accent-contrast, #fff); display: inline-flex; align-items: center; gap: 5px; font-family: inherit; font-size: 12px; font-weight: 600; white-space: nowrap; cursor: pointer; }
.ppt-ac-send-short { display: none; }
.ppt-ac-send:hover:not(:disabled) { background: var(--accent-hover, #1d4ed8); }
.ppt-ac-send:disabled { opacity: .5; cursor: not-allowed; }
.ppt-ac-notice { padding: 0 3px; font-size: 11px; line-height: 1.45; color: var(--text-muted, #666); word-break: break-word; }
.ppt-ac-notice.err { color: var(--danger, #b71c1c); }
.ppt-ac-reason { padding: 0 3px; font-size: 11px; line-height: 1.45; color: var(--warn, #b45309); }
.ppt-ac-drop { position: absolute; inset: 0; z-index: 2; display: flex; align-items: center; justify-content: center; border-radius: 10px; background: color-mix(in srgb, var(--accent, #245bce) 8%, var(--bg, #fff)); color: var(--accent, #245bce); font-size: 11.5px; font-weight: 600; pointer-events: none; }
.ppt-ac-lightbox { position: fixed; inset: 0; z-index: 2147483100; background: rgba(0, 0, 0, .82); display: flex; align-items: center; justify-content: center; cursor: zoom-out; }
.ppt-ac-lightbox img { max-width: 92vw; max-height: 92vh; object-fit: contain; border-radius: 6px; cursor: default; }
.ppt-ac-lightbox-x { position: absolute; top: 12px; right: 16px; width: 30px; height: 30px; border: none; border-radius: 50%; background: rgba(255, 255, 255, .12); color: #fff; font-size: 18px; line-height: 30px; padding: 0; cursor: pointer; }
.ppt-weai { position: relative; z-index: 2; flex: 0 0 auto; padding: 8px 12px 9px; border-top: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); }
.ppt-weai .ppt-ac { gap: 4px; }
.ppt-weai-notice { position: absolute; top: 56px; right: 14px; z-index: 13; padding: 6px 12px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--ok, #15803d) 40%, var(--border, #e0e0e0)); background: var(--bg, #fff); color: var(--ok, #15803d); font-size: 12px; font-weight: 600; box-shadow: 0 6px 20px rgba(0, 0, 0, .15); pointer-events: none; }
.ppt-ai-input { flex: 1; min-width: 0; height: 36px; max-height: 92px; resize: none; padding: 8px 12px; border-radius: 10px; border: 1px solid var(--border, #e0e0e0); background: var(--bg, #fff); color: var(--text, #1a1a1a); outline: none; font-size: 12.5px; line-height: 1.5; font-family: inherit; box-sizing: border-box; }
.ppt-ai-input::placeholder { color: var(--text-dim, #888); }
.ppt-ai-input:focus { border-color: var(--accent, #245bce); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #245bce) 20%, transparent); }
.ppt-ai-input:disabled { opacity: .6; }
.ppt-ai-send { height: 36px; padding: 0 16px; border-radius: 10px; border: 1px solid transparent; background: var(--accent, #245bce); color: var(--accent-contrast, #fff); font-size: 12.5px; font-weight: 600; flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.ppt-ai-send:hover:not(:disabled) { background: var(--accent-hover, #1d4ed8); }
.ppt-ai-send:disabled { opacity: .5; cursor: not-allowed; }

/* dialogs / toasts */
.ppt-dlg-mask { position: absolute; inset: 0; z-index: 70; background: rgba(0,0,0,.42); display: flex; align-items: center; justify-content: center; padding: 20px; }
.ppt-dlg { width: min(560px, 100%); max-height: calc(100% - 24px); background: var(--bg, #fff); color: var(--text, #1a1a1a); border: 1px solid var(--border, #e0e0e0); border-radius: 14px; box-shadow: 0 22px 70px rgba(0,0,0,.42); display: flex; flex-direction: column; overflow: hidden; }
.ppt-dlg.wide { width: min(660px, 100%); }
.ppt-dlg-head { display: flex; align-items: center; gap: 8px; padding: 13px 14px 12px 16px; border-bottom: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); flex: 0 0 auto; }
.ppt-dlg-head b { font-size: 14px; font-weight: 600; }
.ppt-dlg-sub { font-size: 11.5px; color: var(--text-dim, #888); flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ppt-dlg-tabs { display: flex; gap: 2px; padding: 0 10px; border-bottom: 1px solid var(--border, #e0e0e0); flex: 0 0 auto; background: var(--bg-panel, #f5f5f5); }
.ppt-dlg-tab { border: none; background: transparent; padding: 9px 12px 8px; font-size: 12.5px; color: var(--text-muted, #666); border-bottom: 2px solid transparent; cursor: pointer; }
.ppt-dlg-tab:hover { color: var(--text, #1a1a1a); }
.ppt-dlg-tab.on { color: var(--accent, #245bce); border-bottom-color: var(--accent, #245bce); font-weight: 600; }
.ppt-dlg-body { padding: 14px 16px 16px; overflow: auto; display: flex; flex-direction: column; gap: 4px; }
.ppt-dlg-section { margin-bottom: 14px; }
.ppt-dlg-section:last-child { margin-bottom: 0; }
.ppt-dlg-label { display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--text, #1a1a1a); margin-bottom: 7px; }
.ppt-dlg-label .opt { font-weight: 400; color: var(--text-dim, #888); font-size: 11px; }
.ppt-dlg-hint { font-size: 11px; line-height: 1.55; color: var(--text-dim, #888); margin-top: 7px; word-break: break-word; }
.ppt-dlg-hint code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; color: var(--text-muted, #666); background: var(--bg-panel, #f5f5f5); border: 1px solid var(--border, #e0e0e0); border-radius: 4px; padding: 1px 4px; word-break: break-all; }
.ppt-dlg-hint.err { color: var(--danger, #b71c1c); }
.ppt-seg { display: inline-flex; background: var(--bg-panel, #f5f5f5); border: 1px solid var(--border, #e0e0e0); border-radius: 9px; padding: 3px; gap: 2px; max-width: 100%; flex-wrap: wrap; }
.ppt-seg button { display: inline-flex; align-items: center; gap: 5px; border: none; background: transparent; color: var(--text-muted, #666); font-size: 12px; padding: 5px 11px; border-radius: 7px; cursor: pointer; white-space: nowrap; }
.ppt-seg button:hover { color: var(--text, #1a1a1a); }
.ppt-seg button.on { background: color-mix(in srgb, var(--accent, #245bce) 14%, transparent); color: var(--accent, #245bce); font-weight: 600; }
.ppt-pathrow { display: flex; gap: 7px; align-items: center; }
.ppt-pathrow .ppt-input { flex: 1; min-width: 0; }
.ppt-pathrow .ppt-sbtn { height: 32px; white-space: nowrap; }
.ppt-dropzone { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; width: 100%; border: 1.5px dashed var(--border, #e0e0e0); border-radius: 10px; padding: 26px 16px; text-align: center; background: var(--bg-panel, #f5f5f5); color: var(--text-muted, #666); font-size: 12.5px; cursor: pointer; box-sizing: border-box; }
.ppt-dropzone:hover { border-color: var(--accent, #245bce); color: var(--text, #1a1a1a); }
.ppt-dropzone b { font-weight: 500; }
.ppt-dropzone small { color: var(--text-dim, #888); font-size: 11px; }
.ppt-dropzone .ppt-ic { color: var(--text-dim, #888); }
.ppt-radio-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.ppt-radio-card { display: flex; align-items: flex-start; gap: 8px; padding: 10px 11px; border: 1px solid var(--border, #e0e0e0); border-radius: 9px; background: var(--bg, #fff); cursor: pointer; }
.ppt-radio-card:hover { background: var(--bg-hover, #eeeeee); }
.ppt-radio-card.on { border-color: color-mix(in srgb, var(--accent, #245bce) 60%, var(--border, #e0e0e0)); background: color-mix(in srgb, var(--accent, #245bce) 10%, transparent); }
.ppt-radio-card input { accent-color: var(--accent, #245bce); margin: 2px 0 0; }
.ppt-radio-card b { display: block; font-size: 12px; font-weight: 600; }
.ppt-radio-card small { display: block; font-size: 10.5px; color: var(--text-dim, #888); line-height: 1.4; margin-top: 2px; }
.ppt-dlg-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 16px; border-top: 1px solid var(--border, #e0e0e0); background: var(--bg-panel, #f5f5f5); flex: 0 0 auto; }
.ppt-dlg-foot .ppt-sbtn { height: 32px; padding: 0 13px; font-size: 12.5px; }
.ppt-dlg-foot .ppt-sbtn.primary { padding: 0 16px; }
.ppt-dlg-result { margin-top: 10px; padding: 8px 10px; border: 1px solid var(--border, #e0e0e0); border-radius: 8px; background: var(--bg-panel, #f5f5f5); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
.ppt-dlg-result .ppt-msg { margin: 0; }
.ppt-toasts { position: absolute; left: 50%; bottom: 70px; transform: translateX(-50%); z-index: 50; width: min(640px, calc(100% - 32px)); display: flex; flex-direction: column; gap: 8px; align-items: center; pointer-events: none; }
.ppt-toast { pointer-events: auto; width: 100%; display: flex; align-items: center; gap: 10px; padding: 8px 10px 8px 12px; background: var(--bg, #fff); color: var(--text, #1a1a1a); border: 1px solid var(--border, #e0e0e0); border-radius: 10px; box-shadow: 0 10px 30px rgba(0,0,0,.25); font-size: 12px; }
.ppt-toast.ok { border-color: color-mix(in srgb, var(--ok, #15803d) 40%, var(--border, #e0e0e0)); }
.ppt-toast.err { border-color: color-mix(in srgb, var(--danger, #b71c1c) 45%, var(--border, #e0e0e0)); color: var(--danger, #b71c1c); }
.ppt-toast.warn { border-color: color-mix(in srgb, var(--warn, #b45309) 45%, var(--border, #e0e0e0)); }
.ppt-toast-msg { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.ppt-toast-act { border: none; background: transparent; color: var(--accent, #245bce); font-size: 11.5px; font-weight: 600; padding: 4px 6px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.ppt-toast-act:hover { background: color-mix(in srgb, var(--accent, #245bce) 12%, transparent); }
.ppt-toast-x { border: none; background: transparent; color: var(--text-dim, #888); display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; cursor: pointer; flex: 0 0 auto; }
.ppt-toast-x:hover { background: var(--bg-hover, #eeeeee); }
.ppt-optsrow, .ppt-optssub, .ppt-optslabel { display: flex; }
.ppt-optsrow { align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; color: var(--text, #1a1a1a); padding: 4px 0; }
.ppt-optssub { font-size: 11px; line-height: 1.5; color: var(--text-dim, #888); margin-top: 2px; }
.ppt-optssub.warn { color: var(--warn, #b45309); }
.ppt-optslabel { font-size: 12px; font-weight: 600; margin: 6px 0 4px; color: var(--text, #1a1a1a); }
.ppt-mobile-export { display: none; }
.ppt-compact-only { display: none !important; }
.ppt-lib { position: relative; }
.ppt-lib-head { height: 34px; flex: 0 0 34px; display: flex; align-items: center; justify-content: space-between; padding: 0 4px 0 12px; border-bottom: 1px solid var(--border, #e0e0e0); font-size: 11.5px; font-weight: 600; color: var(--text-muted, #666); }
.ppt-lib.collapsed { display: none; }
.ppt-lib-strip { width: 34px; flex: 0 0 34px; display: flex; flex-direction: column; align-items: center; padding-top: 8px; background: var(--bg-panel, #f5f5f5); border-right: 1px solid var(--border, #e0e0e0); box-sizing: border-box; }

@media (max-width: 1180px) {
  .ppt-hbtn-label { max-width: 84px; }
  .ppt-v2-title { max-width: 140px; }
}
/* container-aware compact layout (docked narrow panel on a wide screen) */
.ppt-shell { container-type: inline-size; }
@container (max-width: 1100px) {
  .ppt-pane { position: absolute; right: 0; top: 0; bottom: 0; z-index: 25; width: min(360px, 96%); flex: none; box-shadow: -12px 0 34px rgba(0,0,0,.25); background: var(--bg, #fff); }
}
@container (max-width: 900px) {
  .ppt-v2-actions .ppt-hbtn-label { display: none; }
  .ppt-v2-actions .ppt-hbtn { padding: 0 8px; }
  .ppt-head { gap: 4px; padding: 0 8px; }
  .ppt-v2-title { max-width: 120px; }
  .ppt-rail { position: absolute; left: 0; top: 0; bottom: 0; z-index: 24; width: 156px; flex: none; box-shadow: 8px 0 24px rgba(0,0,0,.22); background: var(--bg, #fff); }
  .ppt-ai-mark { display: none; }
  .ppt-ai { padding: 6px 10px; }
  .ppt-ai-scope { max-width: 96px; }
  .ppt-ai-inner > .ppt-scope-picker { margin-bottom: 5px; }
  .ppt-framewrap { padding: 14px; }
  .ppt-dlg { width: min(560px, calc(100% - 16px)); }
  .ppt-dlg.wide { width: min(660px, calc(100% - 16px)); }
}
@container (max-width: 700px) {
  .ppt-v2-doc { display: inline-flex; }
  .ppt-v2-title { display: none; }
  .ppt-v2-doc .ppt-v2-save:not(.dirty) { display: none; }
  .ppt-head .ppt-menuhost:not(.ppt-ws-only) .ppt-hbtn-label { display: none; }
  .ppt-act-secondary, .ppt-act-edit { display: none !important; }
  .ppt-compact-only { display: inline-flex !important; }
  .ppt-wsbtn .ppt-hbtn-label { max-width: 64px; }
  .ppt-head { gap: 2px; padding: 0 6px; }
  .ppt-head .ppt-x { padding: 4px 4px; }
  .ppt-ai-scope { max-width: 78px; font-size: 10.5px; }
  .ppt-ai-send { padding: 0 9px; font-size: 11.5px; }
  .ppt-ac-send { padding: 0 9px; font-size: 11.5px; }
  .ppt-pagepop { width: min(300px, 94%); }
}
@container (max-width: 500px) {
  .ppt-wsbtn .ppt-hbtn-label { display: none; }
  .ppt-head { gap: 0; padding: 0 4px; }
  .ppt-v2-actions { gap: 1px; }
  .ppt-v2-actions .ppt-hbtn { padding: 0 5px; }
  .ppt-head > .ppt-menuhost .ppt-hbtn { padding: 0 5px; }
  .ppt-v2-spacer { min-width: 0; }
  .ppt-ai-inner { gap: 5px; }
  .ppt-scope-picker .ppt-ai-scope { display: none; }
  .ppt-scope-picker .ppt-ai-scope-icon { display: inline-flex; }
  .ppt-ac-line { flex-wrap: wrap; }
  .ppt-ac-ta { flex-basis: 100%; min-width: 0; padding: 7px 10px 2px; }
  .ppt-ac-tools { width: 100%; margin-left: 0; padding: 0 4px 5px; }
  .ppt-ac-send-label { display: none; }
  .ppt-ac-send-short { display: inline; }
}
@media (max-width: 640px) {
  .ppt-scope-picker .ppt-ai-scope { display: none; }
  .ppt-scope-picker .ppt-ai-scope-icon { display: inline-flex; }
  .ppt-ac-line { flex-wrap: wrap; }
  .ppt-ac-ta { flex-basis: 100%; min-width: 0; padding: 7px 10px 2px; }
  .ppt-ac-tools { width: 100%; margin-left: 0; padding: 0 4px 5px; }
  .ppt-ac-send-label { display: none; }
  .ppt-ac-send-short { display: inline; }
  .ppt-ac-header { gap: 6px; }
  .ppt-weai .ppt-ai-scope { max-width: 140px; }
}
@container (max-width: 380px) {
  .ppt-ai-scope { display: none; }
}

/* mobile: keep the existing tab model (lib / edit / preview / export) */
@media (max-width: 860px), (max-height: 560px) {
  .ppt-shell { padding-top: env(safe-area-inset-top); padding-bottom: env(safe-area-inset-bottom); box-sizing: border-box; }
  .ppt-head { height: 42px; padding: 0 8px; gap: 4px; }
  .ppt-head .ppt-v2-doc, .ppt-head .ppt-v2-spacer, .ppt-head .ppt-menuhost:not(.ppt-ws-only):not(.ppt-compact-only) { display: none; }
  .ppt-head .ppt-v2-actions { display: flex; margin-left: auto; }
  .ppt-head .ppt-v2-actions > .ppt-hbtn, .ppt-head .ppt-v2-actions > .ppt-menuhost:not(.ppt-compact-only), .ppt-head .ppt-v2-actions > span { display: none !important; }
  .ppt-head .ppt-v2-actions .ppt-compact-only { display: inline-flex !important; }
  .ppt-head .ppt-ws-only .ppt-hbtn-label { display: inline; max-width: 90px; }
  .ppt-mobile-tabs { display: flex; flex-shrink: 0; background: var(--bg-panel, #f5f5f5); border-bottom: 1px solid var(--border, #e0e0e0); }
  .ppt-mtab { flex: 1 1 0; min-width: 0; border: none; border-bottom: 2px solid transparent; background: none; padding: 10px 4px; font-size: 13px; font-weight: 500; color: var(--text-muted, #666); cursor: pointer; }
  .ppt-mtab.on { color: var(--accent, #245bce); border-bottom-color: var(--accent, #245bce); font-weight: 700; }
  .ppt-body { flex-direction: column; }
  .ppt-lib { display: none; width: auto; max-height: none; flex: 1 1 auto; min-height: 0; border-right: none; border-bottom: none; overflow: hidden; }
  .ppt-panel.ppt-m-lib .ppt-lib { display: flex; }
  .ppt-panel.ppt-m-lib .ppt-work { display: none; }
  .ppt-work { flex: 1 1 auto; }
  .ppt-main { flex-direction: column; flex: 1 1 auto; min-height: 0; }
  .ppt-rail { display: none; }
  .ppt-source-pane { flex: 1 1 auto !important; width: auto !important; min-height: 0; border-right: none !important; }
  .ppt-stage { flex: 1 1 auto; min-height: 0; }
  .ppt-splitter { display: none !important; }
  .ppt-panel.ppt-m-edit .ppt-stage, .ppt-panel.ppt-m-edit .ppt-pane { display: none; }
  .ppt-panel.ppt-m-edit .ppt-source-pane { display: flex; }
  .ppt-panel.ppt-m-preview .ppt-source-pane, .ppt-panel.ppt-m-lib .ppt-source-pane { display: none; }
  .ppt-panel.ppt-m-lib .ppt-main, .ppt-panel.ppt-m-export .ppt-main { display: none; }
  .ppt-panel.ppt-m-export .ppt-mobile-export { display: flex; flex: 1 1 auto; min-height: 0; flex-direction: column; gap: 8px; padding: 12px; overflow: auto; }
  .ppt-mobile-export .ppt-hbtn, .ppt-mobile-export .ppt-sbtn { width: 100%; justify-content: center; height: 40px; font-size: 13px; }
  .ppt-stage-arrow { display: none; }
  .ppt-framewrap { padding: 10px; align-items: center; }
  .ppt-ai { min-height: 54px; padding: 6px 8px; }
  .ppt-ai-mark { display: none; }
  .ppt-ai-scope { max-width: 104px; }
  .ppt-ai-send { padding: 0 11px; }
  .ppt-weai .ppt-ai-mark { display: inline-flex; }
  .ppt-weai .ppt-ai-scope { max-width: 140px; }
  .ppt-ai { align-items: flex-start; }
  .ppt-ai-inner { align-items: flex-start; }
  .ppt-ai-inner > .ppt-scope-picker { margin-top: 4px; margin-bottom: 0; }
  .ppt-pane { width: 100%; flex-basis: 100%; position: absolute; inset: 0; z-index: 30; border-left: none; }
  .ppt-pane-head { height: 46px; flex-basis: 46px; }
  .ppt-dlg-mask { padding: 8px; }
  .ppt-dlg { max-height: calc(100% - 12px); }
  .ppt-radio-cards { grid-template-columns: 1fr; }
  .ppt-stage-banners { top: 6px; font-size: 11.5px; }
  .ppt-toasts { bottom: 62px; width: calc(100% - 16px); }
  .ppt-thumb-item { height: auto; }
}
@media (max-width: 760px) {
  .ppt-weai { padding: 6px 8px 8px; }
  .ppt-weai .ppt-ac-hint { display: none; }
  .ppt-weai-notice { top: 48px; right: 8px; }
}
`;

const PREVIEW_CSS = `
html, body { margin: 0 !important; padding: 0 !important; background: #eef1f7 !important; overflow: hidden !important; }
.slide { visibility: hidden !important; position: absolute !important; left: 0 !important; top: 0 !important; }
.slide.__ppt_sel__ { visibility: visible !important; transform-origin: top left !important; }
`;

const PRESENT_CSS = `
html, body { margin: 0 !important; padding: 0 !important; background: #0b0d12 !important; overflow: hidden !important; touch-action: none !important; overscroll-behavior: none !important; -webkit-user-select: none !important; user-select: none !important; }
.slide { visibility: hidden !important; position: absolute !important; left: 0 !important; top: 0 !important; }
.slide.__ppt_sel__ { visibility: visible !important; transform-origin: top left !important; }
@keyframes ppt-enter { from { opacity: 0; } to { opacity: 1; } }
.slide.__ppt_anim__ { animation: ppt-enter .32s ease; }
`;

/** Fullscreen API helpers with the WebKit-prefixed fallback (iPad Safari). */
function fsElement(): Element | null {
  if (typeof document === "undefined") return null;
  const d = document as any;
  return d.fullscreenElement || d.webkitFullscreenElement || null;
}

function requestFullscreen(el: HTMLElement): Promise<void> {
  const anyEl = el as any;
  try {
    if (typeof anyEl.requestFullscreen === "function") return anyEl.requestFullscreen();
    if (typeof anyEl.webkitRequestFullscreen === "function") {
      const r = anyEl.webkitRequestFullscreen();
      return r && typeof r.then === "function" ? r : Promise.resolve();
    }
  } catch (e) {
    return Promise.reject(e);
  }
  return Promise.reject(new Error("fullscreen unsupported"));
}

function exitFullscreen(): void {
  if (typeof document === "undefined") return;
  const d = document as any;
  try {
    if (typeof d.exitFullscreen === "function" && (d.fullscreenElement || d.webkitFullscreenElement)) {
      const p = d.exitFullscreen();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else if (typeof d.webkitExitFullscreen === "function" && d.webkitFullscreenElement) {
      d.webkitExitFullscreen();
    }
  } catch { /* ignore */ }
}

/** Presentation display orientation: follows the device until the user forces one. */
type PresentOrientation = "landscape" | "portrait";

function readViewportOrientation(): PresentOrientation {
  try {
    if (typeof window === "undefined") return "landscape";
    if (typeof window.matchMedia === "function") {
      return window.matchMedia("(orientation: landscape)").matches ? "landscape" : "portrait";
    }
    return window.innerWidth > window.innerHeight ? "landscape" : "portrait";
  } catch {
    return "landscape";
  }
}

/** Prefer real screen rotation (Android/Chrome fullscreen); CSS rotation is the fallback. */
function lockScreenOrientation(orientation: PresentOrientation): void {
  try {
    const so = typeof screen !== "undefined" ? (screen as any).orientation : null;
    if (!so || typeof so.lock !== "function") return;
    const result = so.lock(orientation);
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch { /* unsupported: CSS rotation handles it */ }
}

function unlockScreenOrientation(): void {
  try {
    const so = typeof screen !== "undefined" ? (screen as any).orientation : null;
    if (so && typeof so.unlock === "function") so.unlock();
  } catch { /* ignore */ }
}

/** Map viewport touch deltas back into the rotated presentation's local axes. */
function presentLocalDelta(root: HTMLElement | null, vx: number, vy: number): { dx: number; dy: number } {
  const cls = root?.classList;
  if (cls?.contains("ppt-rot-landscape")) return { dx: vy, dy: -vx };
  if (cls?.contains("ppt-rot-portrait")) return { dx: -vy, dy: vx };
  return { dx: vx, dy: vy };
}

const STYLE_ID = "aiti-ppt-styles";
function ensureStyles(): void {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const el = document.createElement("style");
  el.id = STYLE_ID;
  el.textContent = CSS + CSS_V2;
  document.head.appendChild(el);
}

/* ---------- v2 icons + helpers (lucide-style line icons, no emoji in chrome) ---------- */
const PPT_ICONS: Record<string, string[]> = {
  folder: ["M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"],
  file: ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4"],
  "plus-doc": ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4", "M9 15h6", "M12 12v6"],
  upload: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m17 8-5-5-5 5", "M12 3v12"],
  link: ["M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71", "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"],
  download: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"],
  film: ["M3 3h18v18H3z", "M7 3v18", "M17 3v18", "M3 7.5h4", "M17 7.5h4", "M3 12h18", "M3 16.5h4", "M17 16.5h4"],
  globe: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M2 12h20", "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20Z"],
  settings: ["M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"],
  monitor: ["M2 3h20v14H2z", "M8 21h8", "M12 17v4"],
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "m21 21-4.3-4.3"],
  refresh: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
  pen: ["M12 20h9", "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"],
  play: ["M8 5v14l11-7z"],
  square: ["M6 6h12v12H6z"],
  message: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z", "M8 9h8", "M8 13h5"],
  sliders: ["M4 21v-7", "M4 10V3", "M12 21v-9", "M12 8V3", "M20 21v-5", "M20 12V3", "M2 14h4", "M10 8h4", "M18 16h4"],
  history: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5", "M12 7v5l4 2"],
  "panel-left": ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z", "M9 3v18"],
  "chevron-down": ["m6 9 6 6 6-6"],
  "chevron-left": ["m15 18-6-6 6-6"],
  "chevron-right": ["m9 18 6-6-6-6"],
  "chevrons-left": ["m11 17-5-5 5-5", "m18 17-5-5 5-5"],
  "chevrons-right": ["m6 17 5-5-5-5", "m13 17 5-5-5-5"],
  plus: ["M5 12h14", "M12 5v14"],
  check: ["M20 6 9 17l-5-5"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  sparkles: ["M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96l-6.14 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z", "M20 3v4", "M22 5h-4"],
  rotate: ["M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8", "M21 3v5h-5"],
  "eye-off": ["M9.88 9.88a3 3 0 1 0 4.24 4.24", "M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68", "M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61", "m2 2 20 20"],
  mic: ["M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z", "M19 10v2a7 7 0 0 1-14 0v-2", "M12 19v3"],
  more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"],
  clock: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M12 6v6l4 2"],
  pause: ["M9 4v16", "M15 4v16"],
  volume: ["M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5Z", "M16 9a5 5 0 0 1 0 6", "M19.4 18.4a9 9 0 0 0 0-12.8"],
  "volume-x": ["M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5Z", "m22 9-6 6", "m16 9 6 6"],
};
function Ic({ name, size = 16 }: { name: string; size?: number }) {
  const paths = PPT_ICONS[name] || [];
  return (
    <svg className="ppt-ic" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths.map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}
function MenuItem(props: { icon?: string; title: string; sub?: string; onClick?: () => void; disabled?: boolean; checked?: boolean }) {
  const { icon, title, sub, onClick, disabled, checked } = props;
  return (
    <button type="button" className="ppt-menu-item" disabled={disabled} onClick={onClick}>
      {checked !== undefined
        ? <span className="ppt-menu-check">{checked ? <Ic name="check" size={14} /> : null}</span>
        : <span className="ppt-menu-ic">{icon ? <Ic name={icon} size={16} /> : null}</span>}
      <span className="ppt-menu-txt"><b>{title}</b>{sub ? <small>{sub}</small> : null}</span>
    </button>
  );
}
const THUMB_CSS = `html,body{margin:0!important;padding:0!important;background:#fff!important;overflow:hidden!important;} .slide{visibility:visible!important;position:absolute!important;left:0!important;top:0!important;transform-origin:top left!important;}`;
const RAIL_ROW_H = 108;
const THUMB_W = 128;


const DECK_AI_HINT = `<!-- aiti-ppt-deck-ai:2
  AI authoring note: this is a .ppt.html slide deck (aiti-ppt v1). Each slide is one .slide
  block, fixed 1920x1080 px (or the imported native size), position:relative; overflow:hidden.
  Use fixed-px layout, real text elements and data-pptx-notes="..." for speaker notes.
  Images: https (CORS), relative asset paths or data: URI. Narration: per-slide <ppt-narration>
  custom elements (script text + timing/subtitle + audio source).
  Elements (optional): ppt-background / ppt-header / ppt-footer / ppt-page-number / ppt-narration
  in slides (attributes are the config); run scripts/ppt-elements.mjs sync after manual edits.
  Keep this note and the byte-0 deck marker; leave the data-aiti-player block untouched.
  Full spec: https://aiti.pw/guide/ppt-html-spec.html
-->`;

const SAMPLE = `<!DOCTYPE html>
${DECK_AI_HINT}
<html lang="zh-CN"><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; }
  .slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #fff; padding: 120px; }
  .cover { background: linear-gradient(135deg, #1a1a2e, #0f3460); color: #fff; display: flex; flex-direction: column; justify-content: center; }
  .cover h1 { font-size: 110px; line-height: 1.15; }
  .cover p { font-size: 42px; color: #a8b2d1; margin-top: 40px; }
  h2 { font-size: 72px; color: #0f3460; margin-bottom: 60px; }
  li { font-size: 44px; line-height: 1.8; margin-left: 60px; }
</style></head><body>
  <section class="slide cover" data-pptx-notes="open"><h1>HTML → PPTX</h1><p>AI 写演示，工具链导出</p></section>
  <section class="slide"><h2>一条流水线</h2><ul><li>写 1920x1080 的 .slide</li><li>校验溢出与越界</li><li>导出可编辑 PPTX</li></ul></section>
</body></html>`;

type Status = { skill: { dir: string; source: string } | null; versions: Record<string, string> | null; elements?: boolean; recording?: boolean };
type TemplateMeta = { id: string; name: string; nameEn?: string; description?: string; descriptionEn?: string; tags?: string[]; tagsEn?: string[]; scheme?: string; palette?: Record<string, string>; slideCount?: number; layouts?: string[]; source?: { repo?: string; license?: string } };

const BLANK_DECK_HTML = `<!DOCTYPE html>
${DECK_AI_HINT}
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; }
  .slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #ffffff; color: #1a1a2e; padding: 140px 120px; }
  .kicker { font-size: 28px; letter-spacing: 3px; color: #2563eb; margin-bottom: 36px; font-weight: 600; }
  h1 { font-size: 108px; line-height: 1.12; margin-bottom: 36px; }
  p { font-size: 40px; line-height: 1.5; color: #64748b; max-width: 1400px; }
</style>
</head>
<body>
  <section class="slide" data-layout="cover" data-pptx-notes="封面：替换标题、副标题与演讲者信息">
    <div class="kicker">NEW PRESENTATION</div>
    <h1>在此输入演示标题</h1>
    <p>用一句话说明主题、受众与核心价值</p>
  </section>
</body>
</html>`;
const BLANK_DECK_HTML_EN = `<!DOCTYPE html>
${DECK_AI_HINT}
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; }
  .slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #ffffff; color: #1a1a2e; padding: 140px 120px; }
  .kicker { font-size: 28px; letter-spacing: 3px; color: #2563eb; margin-bottom: 36px; font-weight: 600; }
  h1 { font-size: 108px; line-height: 1.12; margin-bottom: 36px; }
  p { font-size: 40px; line-height: 1.5; color: #64748b; max-width: 1400px; }
</style>
</head>
<body>
  <section class="slide" data-layout="cover" data-pptx-notes="Cover: replace title, subtitle and presenter details">
    <div class="kicker">NEW PRESENTATION</div>
    <h1>Enter presentation title</h1>
    <p>One sentence on the topic, audience and core value</p>
  </section>
</body>
</html>`;

const NEW_DLG = {
  zh: {
    title: "新建演示", sub: "选择模板 → 可选输入 AI 指令 → 创建", refresh: "刷新模板",
    searchPh: "搜索模板：商务 / 深色 / 学术 / 国风…", all: "全部", blank: "不使用模板", blankShort: "空白",
    loading: "模板目录加载中…", loadErr: "模板目录加载失败：", retry: "重试", noMatch: "没有匹配的模板",
    selected: "已选模板：", noneSelected: "未选择模板",
    promptLabel: "AI 指令（可留空）", promptPh: "主题、受众、页数、语气、必须包含的章节…\n留空则只按模板创建占位演示",
    nameLabel: "演示名称（可留空）", namePh: "例如：季度复盘", ws: "工作区：", wsNone: "（未选择）",
    hintPrompt: "创建后生成项目文件，并把模板与 skill 一起发给 AI 生成内容。",
    hintTemplate: "创建后直接生成可编辑的模板副本。",
    hintNone: "请选择模板，或填写 AI 指令从空白创建。",
    cancel: "取消", creating: "创建中…", createAI: "创建并交给 AI", createTpl: "用模板创建",
    noWs: "请先选择或添加工作区", needInput: "请选择模板，或输入 AI 指令",
    createdAI: "已创建并交给 AI：", createdTpl: "已创建：",
    noChat: "项目已创建并打开，但当前没有可用聊天会话，AI 指令未发送；请打开会话后使用「AI 调整」继续。",
    createErr: "创建失败：", close: "关闭", refreshTitle: "刷新模板目录", langLabel: "模板语言",
  },
  en: {
    title: "New deck", sub: "Pick a template → optionally add an AI instruction → create", refresh: "Refresh templates",
    searchPh: "Search templates: business / dark / academic / ink…", all: "All", blank: "No template", blankShort: "Blank",
    loading: "Loading template catalog…", loadErr: "Failed to load template catalog: ", retry: "Retry", noMatch: "No matching templates",
    selected: "Selected template: ", noneSelected: "No template selected",
    promptLabel: "AI instruction (optional)", promptPh: "Topic, audience, slide count, tone, must-have sections…\nLeave empty to create a template-only deck",
    nameLabel: "Deck name (optional)", namePh: "e.g. Quarterly review", ws: "Workspace: ", wsNone: "(none)",
    hintPrompt: "Creates the project file and sends the template, design guide and skill rules to AI.",
    hintTemplate: "Creates an editable copy of the template right away.",
    hintNone: "Pick a template, or enter an AI instruction to start from a blank deck.",
    cancel: "Cancel", creating: "Creating…", createAI: "Create & send to AI", createTpl: "Create from template",
    noWs: "Select or add a workspace first", needInput: "Pick a template or enter an AI instruction",
    createdAI: "Created and sent to AI: ", createdTpl: "Created: ",
    noChat: "The project was created and opened, but no chat session is available, so the AI instruction was not sent. Open a session and use \"AI adjust\" to continue.",
    createErr: "Create failed: ", close: "Close", refreshTitle: "Refresh template catalog", langLabel: "Template language",
  },
};

type ExportOptions = { dir: string; voice: boolean; inlineAssets: boolean; player: string; playerAccent: string };
type PlayerEntry = {
  id: string; name?: string; nameZh?: string; desc?: string; descEn?: string; description?: string;
  engine?: string; theme?: string; accent?: string; config?: Record<string, any>;
  css?: string; js?: string; builtin?: boolean; createdAt?: string; updatedAt?: string;
};
type PlayerDraft = {
  name: string; description: string; engine: string; theme: string; accent: string;
  config: { autoplay?: boolean; autoplayMs?: number; hudAutoHide?: boolean; showTimer?: boolean; loop?: boolean; voice?: boolean };
  css: string; js: string;
};
const PLAYER_THEME_DEFAULT_ACCENT: Record<string, string> = { classic: "#4f8cff", midnight: "#5b9cff", paper: "#315f4d", neon: "#38bdf8" };
const PLAYER_THEME_LABEL: Record<string, string> = { default: "经典默认", midnight: "午夜影院", paper: "纸感编辑", neon: "霓虹赛博" };
const SPLIT_LEFT_KEY = "aiti-ppt:split-left";
const SPLIT_MIN_PCT = 20;
const SPLIT_MAX_PCT = 80;
function readSplitLeftPct(): number {
  try {
    const n = Number(localStorage.getItem(SPLIT_LEFT_KEY));
    if (Number.isFinite(n) && n >= SPLIT_MIN_PCT && n <= SPLIT_MAX_PCT) return n;
  } catch { /* storage unavailable */ }
  return 46;
}
function readLeftPanelMode(): LeftPanelMode {
  try { return normalizeLeftPanel(localStorage.getItem(LEFT_PANEL_KEY), "thumbs"); } catch { return "thumbs"; }
}
const PRESENT_PLAYER_THEMES: Record<string, { bg: string; fg: string; muted: string; panel: string; border: string; accent: string }> = {
  default: { bg: "#0b0d12", fg: "#e5e7eb", muted: "#9aa4b2", panel: "#11141b", border: "#232a36", accent: "#4f8cff" },
  midnight: { bg: "#070b14", fg: "#e8eef8", muted: "#94a3b8", panel: "rgba(10,15,26,.9)", border: "rgba(148,163,184,.24)", accent: "#5b9cff" },
  paper: { bg: "#f1eee5", fg: "#1f241f", muted: "#647066", panel: "rgba(255,252,246,.92)", border: "rgba(31,36,31,.16)", accent: "#315f4d" },
  neon: { bg: "#050816", fg: "#e9f8ff", muted: "#8ba3b8", panel: "rgba(8,14,32,.9)", border: "rgba(56,189,248,.35)", accent: "#38bdf8" },
};
const EXPORT_OPTIONS_KEY = "aiti-ppt:export-options";
const PPT_SITE_PLAYERS = [
  { id: "classic", label: "经典播放器（语音 / 倍速 / 底部控制条）" },
  { id: "bespoke-midnight", label: "Bespoke · 午夜影院（极简 HUD / 概览 / 快捷键）" },
  { id: "bespoke-paper", label: "Bespoke · 纸感编辑（浅色主题）" },
  { id: "bespoke-neon", label: "Bespoke · 霓虹赛博（高对比主题）" },
];
function readExportOptions(): ExportOptions {
  try {
    const raw = JSON.parse(localStorage.getItem(EXPORT_OPTIONS_KEY) || "{}");
    const player = typeof raw?.player === "string" && PPT_SITE_PLAYERS.some((p) => p.id === raw.player) ? raw.player : "classic";
    return {
      dir: typeof raw?.dir === "string" ? raw.dir.trim() : "",
      voice: raw?.voice !== false,
      inlineAssets: raw?.inlineAssets === true,
      player,
      playerAccent: typeof raw?.playerAccent === "string" && /^#[0-9a-fA-F]{3,8}$/.test(raw.playerAccent) ? raw.playerAccent : "",
    };
  } catch { /* storage unavailable */ }
  return { dir: "", voice: true, inlineAssets: false, player: "classic", playerAccent: "" };
}
function dirnameOfPath(p: string): string {
  const s = String(p || "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i > 0 ? s.slice(0, i) : "";
}

function readNewLang(): "zh" | "en" {
  try {
    const saved = localStorage.getItem("aiti-ppt:new-lang");
    if (saved === "zh" || saved === "en") return saved;
  } catch { /* storage unavailable */ }
  try {
    const nav = typeof navigator !== "undefined" ? String(navigator.language || "").toLowerCase() : "";
    if (nav && !nav.startsWith("zh")) return "en";
  } catch { /* navigator unavailable */ }
  return "zh";
}

type ExportResult = { id: string; name: string; size: number; savedPath?: string; downloadUrl?: string; summary: { slides?: number; textRuns?: number; pictures?: number; tables?: number; mediaBytes?: number; durationMs?: number; mode?: string } | null };
type PubVoiceSummary = { generated?: number; reused?: number; failed?: number[] };
type PubResult = { dir: string; siteToken?: string; target: string; deployed: boolean; voice?: PubVoiceSummary | null; warnings?: string[]; zip?: { id: string; name: string; downloadUrl: string } | null };
type SlideNarrationElement = {
  source: "tts" | "record" | "upload";
  src?: string;
  duration?: number;
  audioDuration?: number;
  mime?: string;
  recorded?: string;
  subtitle?: string;
  text: string;
};
type DeckManifestLite = { path: string; bytes: number; mtimeMs: number; slideCount: number; notes?: string[]; textBriefs?: string[]; hidden?: boolean[]; narrations?: Array<SlideNarrationElement | null> };
type LazyPage = { html: string; notes?: string; assets?: Array<{ hash: string }> };
type LazyDeckState = { path: string; manifest: DeckManifestLite; prefix: string; suffix: string; shellReady?: boolean; pages: Map<number, LazyPage> };

function fmtBytes(n?: number): string {
  if (!n) return "0 B";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(2) + " MB";
}

function countSlides(html: string): number {
  try {
    return new DOMParser().parseFromString(html, "text/html").querySelectorAll(".slide").length;
  } catch {
    return 0;
  }
}

// ---------- narration (per-slide <ppt-narration> elements) ----------

/** Parse per-slide <ppt-narration> elements from full deck HTML (null when a slide has none). */
function parseNarrationsFromHtml(html: string): Array<SlideNarrationElement | null> {
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  return [...doc.querySelectorAll(".slide")].map((slide) => {
    const el = slide.querySelector("ppt-narration");
    if (!el) return null;
    const rawSource = String(el.getAttribute("source") || "tts").toLowerCase();
    const source: SlideNarrationElement["source"] = rawSource === "record" || rawSource === "upload" ? rawSource : "tts";
    const duration = Number(el.getAttribute("duration")) || 0;
    const audioDuration = Number(el.getAttribute("audio-duration")) || 0;
    return {
      source,
      ...(el.getAttribute("src") ? { src: String(el.getAttribute("src")) } : {}),
      ...(duration > 0 ? { duration } : {}),
      ...(audioDuration > 0 ? { audioDuration } : {}),
      ...(el.getAttribute("mime") ? { mime: String(el.getAttribute("mime")) } : {}),
      ...(el.getAttribute("recorded") ? { recorded: String(el.getAttribute("recorded")) } : {}),
      ...(el.getAttribute("subtitle") ? { subtitle: String(el.getAttribute("subtitle")) } : {}),
      text: String(el.textContent || "").trim(),
    };
  });
}

/** Build the narration edit model from per-slide elements (falls back to text briefs / auto drafts). */
function narrationModelFromElements(narrations: Array<any | null>, slideCount: number, fallbackTexts?: string[]): any {
  return {
    version: 1,
    slides: Array.from({ length: slideCount }, (_v, i) => {
      const n = narrations[i];
      const fallback = fallbackTexts?.[i] ?? "";
      return {
        text: String(n ? n.text : fallback),
        durationMs: Number(n?.duration) || 0,
        ...(n?.subtitle ? { subtitle: String(n.subtitle) } : {}),
      };
    }),
  };
}

function narrationModelFromHtml(html: string): any {
  const narrations = parseNarrationsFromHtml(html);
  const hasAny = narrations.some(Boolean);
  if (!hasAny) return autoNarration(html);
  return narrationModelFromElements(narrations, narrations.length);
}

/** Apply narration text/duration/subtitle edits back into a full HTML string (full-edit mode). */
function writeNarrationModelToHtml(html: string, model: any): string {
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  const slides = [...doc.querySelectorAll(".slide")];
  slides.forEach((slide, i) => {
    const s = model?.slides?.[i] || {};
    const text = String(s.text || "").trim();
    const durationMs = Number(s.durationMs) > 0 ? Math.round(Number(s.durationMs)) : 0;
    const subtitle = s.subtitle ? String(s.subtitle) : "";
    const existing = slide.querySelector("ppt-narration");
    if (!existing && !text && !durationMs && !subtitle) return;
    const el = doc.createElement("ppt-narration");
    if (existing) {
      for (const attr of [...existing.attributes]) {
        if (attr.name === "duration" || attr.name === "subtitle") continue;
        el.setAttribute(attr.name, attr.value);
      }
    } else {
      el.setAttribute("source", "tts");
    }
    if (durationMs > 0) el.setAttribute("duration", String(durationMs));
    if (subtitle) el.setAttribute("subtitle", subtitle);
    el.textContent = text;
    if (existing) existing.replaceWith(el);
    else slide.appendChild(el);
  });
  const doctype = /^<!DOCTYPE\s+html[^>]*>/i.test(String(html || "").trimStart()) ? "<!DOCTYPE html>\n" : "";
  return doctype + doc.documentElement.outerHTML;
}

/** Plain narration draft from a slide's visible text; tables become per-row clauses instead of cell-by-cell reading. */
function narrationTextFromSlide(slideEl: Element): string {
  const clean = (v: unknown) => String(v || "").replace(/\s+/g, " ").trim();
  const parts: string[] = [];
  const push = (v: unknown) => {
    const t = clean(v).replace(/[。．.!！?？；;]+$/, "");
    if (t && !parts.includes(t)) parts.push(t);
  };
  const blocks = [...slideEl.querySelectorAll("h1, h2, h3, p, li, blockquote, figcaption, dt, dd")]
    .filter((el) => !el.closest("table"))
    .filter((el) => {
      let p = el.parentElement;
      while (p && p !== slideEl) {
        if (/^(H1|H2|H3|P|LI|BLOCKQUOTE|FIGCAPTION|DT|DD)$/.test(p.tagName)) return false;
        p = p.parentElement;
      }
      return true;
    });
  for (const el of blocks) push(el.textContent);
  for (const table of slideEl.querySelectorAll("table")) {
    const rows = [...table.querySelectorAll("tr")]
      .map((tr) => [...tr.children].filter((c) => /^(TD|TH)$/i.test(c.tagName)).map((c) => clean(c.textContent)))
      .filter((r) => r.some(Boolean));
    if (!rows.length) continue;
    const firstRow = table.querySelector("tr");
    let headers: string[] = [];
    if (firstRow && firstRow.querySelectorAll("th").length >= 2) headers = rows.shift() || [];
    const phrases = rows.map((r) => {
      if (!r.length) return "";
      if (headers.length >= 2 && r.length >= 2) {
        const pairs: string[] = [];
        for (let i = 1; i < r.length; i++) {
          const v = r[i];
          if (!v) continue;
          const h = headers[i] || "";
          pairs.push(h ? `${h}：${v}` : v);
        }
        return r[0] ? `${r[0]}${pairs.length ? `（${pairs.join("，")}）` : ""}` : pairs.join("，");
      }
      return r.filter(Boolean).join("，");
    }).filter(Boolean);
    if (phrases.length) push(phrases.join("；"));
  }
  return (parts.length ? parts.join("。") + "。" : clean(slideEl.textContent)).slice(0, 600);
}

function autoNarration(html: string): any {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const slides = [...doc.querySelectorAll(".slide")];
  return {
    version: 1,
    voice: "",
    rate: 1,
    slides: slides.map((s) => ({ text: narrationTextFromSlide(s), durationMs: 0 })),
  };
}

function briefFromSlideEl(el: Element, idx: number, narration: any): any {
  const clean = (v: unknown) => String(v || "").replace(/\s+/g, " ").trim();
  const title = clean([...el.querySelectorAll("h1, h2, h3")].map((h) => h.textContent).join(" / "));
  const paragraphs = [...el.querySelectorAll("p, figcaption, dt, dd")]
    .filter((x) => !x.closest("table") && !x.closest("li") && !x.closest("blockquote"))
    .map((x) => clean(x.textContent)).filter(Boolean).slice(0, 20);
  const bullets = [...el.querySelectorAll("li, blockquote")]
    .filter((x) => !x.closest("table"))
    .map((x) => clean(x.textContent)).filter(Boolean).slice(0, 30);
  const tables = [...el.querySelectorAll("table")].slice(0, 5).map((t) =>
    [...t.querySelectorAll("tr")]
      .map((tr) => [...tr.children].filter((c) => /^(TD|TH)$/i.test(c.tagName)).map((c) => clean(c.textContent)))
      .filter((r) => r.some(Boolean)));
  return {
    index: idx + 1,
    current: clean(narration?.slides?.[idx]?.text || ""),
    title,
    paragraphs,
    bullets,
    tables,
    notes: clean(el.getAttribute("data-pptx-notes") || ""),
  };
}

/** Compact per-slide brief for the AI narration optimizer (no images/base64, tables kept as rows). */
function narrationBriefsForAi(html: string, indices: number[], narration: any): any[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const slides = [...doc.querySelectorAll(".slide")];
  const out: any[] = [];
  for (const idx of indices) {
    const el = slides[idx] as Element | undefined;
    if (el) out.push(briefFromSlideEl(el, idx, narration));
  }
  return out;
}

function stripPausesClient(text: unknown): string {
  return String(text || "").replace(/\[\[\s*pause(?:\s*[:=]?\s*\d+(?:\.\d+)?\s*(?:ms|s)?)?\s*\]\]/gi, "").trim();
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || "").split(",")[1] || "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function probeBlobDurationMs(blob: Blob): Promise<number> {
  return new Promise((resolve) => {
    let done = false;
    let timer: any = null;
    const url = URL.createObjectURL(blob);
    const finish = (v: number) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(v);
    };
    const a = new Audio();
    timer = setTimeout(() => finish(0), 2500);
    a.onloadedmetadata = () => finish(Number.isFinite(a.duration) && a.duration > 0 ? Math.round(a.duration * 1000) : 0);
    a.onerror = () => finish(0);
    a.src = url;
  });
}

function downloadBlobFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function audioExtFromMime(mime: string, name?: string): string {
  const raw = String(mime || "").split(";")[0].trim().toLowerCase();
  const fromName = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (fromName && ["mp3", "wav", "ogg", "m4a", "aac", "webm", "mp4"].includes(fromName)) return fromName === "mp4" ? "m4a" : fromName;
  if (raw === "audio/webm") return "webm";
  if (raw === "audio/mp4" || raw === "audio/x-m4a" || raw === "audio/m4a") return "m4a";
  if (raw === "audio/wav" || raw === "audio/x-wav") return "wav";
  if (raw === "audio/ogg") return "ogg";
  if (raw === "audio/aac") return "aac";
  return "mp3";
}

function normalizeNarration(n: any, count: number): any {
  const slides = Array.isArray(n?.slides) ? n.slides : [];
  return {
    version: 1,
    slides: Array.from({ length: count }, (_v, i) => {
      const s = slides[i] || {};
      return {
        text: typeof s.text === "string" ? s.text : "",
        durationMs: Number(s.durationMs) > 0 ? Math.round(Number(s.durationMs)) : 0,
        ...(s.subtitle ? { subtitle: String(s.subtitle) } : {}),
      };
    }),
  };
}

/** Split text at [[pause ...]] markers (same semantics as the toolkit). */
function segmentText(text: string): Array<{ text?: string; pause?: number }> {
  const re = /\[\[\s*pause(?:\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s)?)?\s*\]\]/gi;
  const out: Array<{ text?: string; pause?: number }> = [];
  let last = 0;
  for (const m of String(text || "").matchAll(re)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    let ms = 1000;
    if (m[1] != null) { const v = Number(m[1]); const u = (m[2] || (v < 100 ? "s" : "ms")).toLowerCase(); ms = u === "s" ? v * 1000 : v; }
    out.push({ pause: Math.round(ms) });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export function PptPanel({ onClose, cwd, filePath, embedded, sessionId }: { onClose?: () => void; cwd?: string; filePath?: string; embedded?: boolean; sessionId?: string | null }) {
  ensureStyles();
  const panelSessionId = typeof sessionId === "string" && sessionId ? sessionId : "";
  const [html, setHtml] = useState(SAMPLE);
  const [lazy, setLazy] = useState<LazyDeckState | null>(null);
  const [lazyVer, setLazyVer] = useState(0);
  const lazyRef = useRef<LazyDeckState | null>(null);
  const lazyFetchingRef = useRef<Set<number>>(new Set());
  const [slideSrc, setSlideSrc] = useState<{ index: number; html: string; dirty: boolean; saving?: boolean; msg?: string } | null>(null);
  const slideSrcRef = useRef<{ index: number; html: string; dirty: boolean; saving?: boolean; msg?: string } | null>(null);
  const [lazyPageSize, setLazyPageSize] = useState(0);
  const [mode, setMode] = useState<"editable" | "image">("editable");
  const [slideIndex, setSlideIndex] = useState(0);
  const [status, setStatus] = useState<Status | null>(null);
  const elementsSupportedRef = useRef(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState("");
  const [template, setTemplate] = useState<{ name: string; base64?: string; sourcePath?: string; sourceUrl?: string } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiScope, setAiScope] = useState<"deck" | "page">("deck");
  const [wsPopOpen, setWsPopOpen] = useState(false);
  const [wsQuery, setWsQuery] = useState("");
  const [editMenuOpen, setEditMenuOpen] = useState(false);
  const [presentMenuOpen, setPresentMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [pagePopOpen, setPagePopOpen] = useState(false);
  const [exportCenter, setExportCenter] = useState<{ open: boolean; tab: "pptx" | "pdf" | "video" | "site"; dest: "download" | "server" }>({ open: false, tab: "pptx", dest: "download" });
  const [importDialog, setImportDialog] = useState<{ open: boolean; kind: "pptx" | "html"; source: "upload" | "server"; addr: string; busy: boolean; msg: string }>({ open: false, kind: "pptx", source: "upload", addr: "", busy: false, msg: "" });
  const [masterServerOpen, setMasterServerOpen] = useState(false);
  const [masterAddr, setMasterAddr] = useState("");
  const [toolchainOpen, setToolchainOpen] = useState(false);
  const [batchExportOpen, setBatchExportOpen] = useState(false);
  const [audioExportOpen, setAudioExportOpen] = useState(false);
  const [toasts, setToasts] = useState<Array<{ id: string; kind: "ok" | "err" | "warn" | "info"; text: string; actions?: Array<{ label: string; onClick: () => void }> }>>([]);
  const toastSeqRef = useRef(0);
  const toastTimersRef = useRef<Map<string, any>>(new Map());
  const [thumbWin, setThumbWin] = useState({ start: 0, end: 12 });
  const [slideBaseW, setSlideBaseW] = useState(1920);
  const [thumbTick, setThumbTick] = useState(0);
  const thumbCacheRef = useRef<Map<number, string>>(new Map());
  const thumbDocCacheRef = useRef<Map<number, string>>(new Map());
  const thumbFetchingRef = useRef<Set<number>>(new Set());
  const thumbSigRef = useRef("");
  const slideBaseWRef = useRef(1920);
  const railListRef = useRef<HTMLDivElement | null>(null);
  const importFileRef = useRef<HTMLInputElement | null>(null);
  const saveCurrentRef = useRef<() => void>(() => {});
  const [deckPath, setDeckPath] = useState(String(filePath || ""));
  const [dirty, setDirty] = useState(false);
  const [stale, setStale] = useState(false);
  const [sidePanel, setSidePanel] = useState<"" | "narration" | "page">("");
  const [narration, setNarration] = useState<any | null>(null);
  const [narrations, setNarrations] = useState<Array<SlideNarrationElement | null>>([]);
  const [narrMsg, setNarrMsg] = useState("");
  const [narrAiBusy, setNarrAiBusy] = useState(false);
  const [asrAsk, setAsrAsk] = useState<{ index: number; rel: string } | null>(null);
  const [asrBusy, setAsrBusy] = useState(false);
  const [recState, setRecState] = useState<"idle" | "recording">("idle");
  const [recElapsedMs, setRecElapsedMs] = useState(0);
  const [recBusy, setRecBusy] = useState(false);
  const [autoPlay, setAutoPlay] = useState(false);
  const [videoBusy, setVideoBusy] = useState(false);
  const [videoMsg, setVideoMsg] = useState("");
  const [videoResult, setVideoResult] = useState<{ path: string; downloadUrl?: string; name?: string } | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfMode, setPdfMode] = useState<"formatted" | "image">("formatted");
  const [pdfMsg, setPdfMsg] = useState("");
  const [pdfResult, setPdfResult] = useState<{ path: string; mode?: string; downloadUrl?: string; name?: string } | null>(null);
  const [pubTarget, setPubTarget] = useState<"local" | "github-pages" | "edgeone">("local");
  const [exportOpts, setExportOpts] = useState<ExportOptions>(readExportOptions);
  const [exportOptsMsg, setExportOptsMsg] = useState("");
  const [exportPickBusy, setExportPickBusy] = useState(false);
  const [playerLibOpen, setPlayerLibOpen] = useState(false);
  const [playerLib, setPlayerLib] = useState<{ presets: PlayerEntry[]; custom: PlayerEntry[] }>({ presets: [], custom: [] });
  const [playerLibLoading, setPlayerLibLoading] = useState(false);
  const [playerLibError, setPlayerLibError] = useState("");
  const [playerLibQuery, setPlayerLibQuery] = useState("");
  const [playerLibSel, setPlayerLibSel] = useState("");
  const [playerLibNew, setPlayerLibNew] = useState(false);
  const [playerDraft, setPlayerDraft] = useState<PlayerDraft | null>(null);
  const [playerLibBusy, setPlayerLibBusy] = useState(false);
  const [playerLibMsg, setPlayerLibMsg] = useState("");
  const [playerLibDel, setPlayerLibDel] = useState("");
  const [playerLibLoaded, setPlayerLibLoaded] = useState(false);
  const [playerDetailLoading, setPlayerDetailLoading] = useState(false);
  const [playerDetailFailed, setPlayerDetailFailed] = useState(false);
  const [playerBaseCode, setPlayerBaseCode] = useState<{ css: string; js: string } | null>(null);
  const [pubBusy, setPubBusy] = useState(false);
  const [pubMsg, setPubMsg] = useState("");
  const [pubResult, setPubResult] = useState<PubResult | null>(null);
  const [pubActionMsg, setPubActionMsg] = useState("");
  const [fixDialog, setFixDialog] = useState<null | { kind: "import" | "export"; sourcePath?: string; sourceBase64?: string; sourceName?: string; outputPath: string; useAi?: boolean }>(null);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [wsDir, setWsDir] = useState("");
  const [decks, setDecks] = useState<any[]>([]);
  const [libSearch, setLibSearch] = useState("");
  const [libFilter, setLibFilter] = useState<"all" | "narration" | "audio">("all");
  const [caps, setCaps] = useState<any>(null);
  const [wsAdding, setWsAdding] = useState(false);
  const [wsPath, setWsPath] = useState("");
  const [newOpen, setNewOpen] = useState(false);
  const [tplCatalog, setTplCatalog] = useState<{ loading: boolean; error: string; templates: TemplateMeta[]; source?: string }>({ loading: false, error: "", templates: [] });
  const [newTplId, setNewTplId] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [newName, setNewName] = useState("");
  const [newBusy, setNewBusy] = useState(false);
  const [newMsg, setNewMsg] = useState("");
  const [tplQuery, setTplQuery] = useState("");
  const [tplTag, setTplTag] = useState("");
  const [newLang, setNewLang] = useState<"zh" | "en">(readNewLang);
  const [libBusy, setLibBusy] = useState(false);
  const [libCollapsed, setLibCollapsed] = useState<boolean>(() => { try { return localStorage.getItem("aiti-ppt:lib-collapsed") === "1"; } catch { return false; } });
  const [libMsg, setLibMsg] = useState("");
  const [batchMsg, setBatchMsg] = useState("");
  const [mobileTab, setMobileTab] = useState<MobileTab>(embedded || filePath ? "preview" : "lib");
  const [splitLeftPct, setSplitLeftPct] = useState<number>(readSplitLeftPct);
  const [leftPanel, setLeftPanel] = useState<LeftPanelMode>(readLeftPanelMode);
  const [splitDragging, setSplitDragging] = useState(false);
  const pptMainRef = useRef<HTMLDivElement | null>(null);
  const splitDragCleanupRef = useRef<(() => void) | null>(null);
  const splitLeftPctRef = useRef(splitLeftPct);
  splitLeftPctRef.current = splitLeftPct;
  const autoTokenRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recStreamRef = useRef<MediaStream | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recTimerRef = useRef<any>(null);
  const recStartRef = useRef(0);
  const recIndexRef = useRef(0);
  const narrPreviewRef = useRef<HTMLAudioElement | null>(null);
  const narrationsRef = useRef<Array<SlideNarrationElement | null>>([]);
  const playResolveRef = useRef<(() => void) | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const autoPlayingRef = useRef(false);
  const presentIndexRef = useRef(0);
  const presentPlayerRef = useRef<PlayerEntry | null>(null);
  const presentNavigateRef = useRef<(target: number) => void>(() => {});
  const dirtyRef = useRef(false);
  const esRef = useRef<EventSource | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const [previewW, setPreviewW] = useState(0);
  const [presenting, setPresenting] = useState(false);
  const [presentPlayerId, setPresentPlayerId] = useState<string>(() => { try { return localStorage.getItem("aiti-ppt:present-player") || "classic"; } catch { return "classic"; } });
  const [presentElapsed, setPresentElapsed] = useState(0);
  const [presentFs, setPresentFs] = useState(false);
  const [viewportOrient, setViewportOrient] = useState<PresentOrientation>(() => readViewportOrientation());
  const [presentOrientForce, setPresentOrientForce] = useState<PresentOrientation | null>(null);
  const [chromeHidden, setChromeHidden] = useState(false);
  const [presentSubtitle, setPresentSubtitle] = useState("");
  const [showNotes, setShowNotes] = useState(false);
  const [presentNotes, setPresentNotes] = useState("");
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings>(readVoiceSettings());
  const [voiceList, setVoiceList] = useState<Array<{ id: string; label?: string; sample?: string }>>([]);
  const [voiceListMsg, setVoiceListMsg] = useState("");
  const [voiceSettingsOpen, setVoiceSettingsOpen] = useState(false);
  const [voicePreviewBusy, setVoicePreviewBusy] = useState(false);
  const [browserVoices, setBrowserVoices] = useState<Array<{ id: string; label: string }>>([]);
  const [localVoices, setLocalVoices] = useState<Array<{ id: string; label: string }>>([]);
  const [speekStatus, setSpeekStatus] = useState<any>(null);
  const [localPrepare, setLocalPrepare] = useState<any>(null);
  const [localRunning, setLocalRunning] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const localEsRef = useRef<EventSource | null>(null);
  const voicePreviewBrowserRef = useRef(false);
  const speechResolveRef = useRef<(() => void) | null>(null);
  const voicePreviewRef = useRef<HTMLAudioElement | null>(null);
  const voiceSettingsRef = useRef<VoiceSettings>(voiceSettings);
  const presentRootRef = useRef<HTMLDivElement | null>(null);
  const presentFrameRef = useRef<HTMLIFrameElement | null>(null);
  const presentStageRef = useRef<HTMLDivElement | null>(null);
  const presentingRef = useRef(false);
  const pendingFsRef = useRef(false);
  const suppressFsExitRef = useRef(false);
  const toggleAutoRef = useRef<() => void>(() => {});
  const applyPresentRef = useRef<() => void>(() => {});
  const touchRef = useRef<{ x: number; y: number; t: number; moved: boolean; frame: boolean } | null>(null);
  const wheelLockRef = useRef(0);
  const slideCountRef = useRef(0);
  const playerBaseCodeRef = useRef<{ css: string; js: string } | null>(null);
  const playerDetailSeqRef = useRef(0);
  const playerBaseSeqRef = useRef(0);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const htmlRef = useRef(html);
  const deckPathRef = useRef(deckPath);
  htmlRef.current = html;
  deckPathRef.current = deckPath;
  narrationsRef.current = narrations;
  useEffect(() => () => {
    if (recTimerRef.current) clearInterval(recTimerRef.current);
    try { if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop(); } catch { /* ignore */ }
    try { recStreamRef.current?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    try { narrPreviewRef.current?.pause(); } catch { /* ignore */ }
  }, []);
  const hiddenFlagsRef = useRef<boolean[]>([]);
  const [webEdit, setWebEdit] = useState<WebEditUi | null>(null);
  const webEditRef = useRef<WebEditUi | null>(null);
  const webEditOpenRef = useRef(false);
  const webSessionRef = useRef<any>(null);
  const webEditorIframeRef = useRef<HTMLIFrameElement | null>(null);
  const webEditorReadyRef = useRef(false);
  const webExportWaitersRef = useRef<Map<string, (html: string) => void>>(new Map());
  const webMsgHandlerRef = useRef<((ev: MessageEvent) => void) | null>(null);
  const webSseHandlerRef = useRef<((d: any) => Promise<void>) | null>(null);
  const [webAiScope, setWebAiScope] = useState<"deck" | "page">("page");
  const [webAiPending, setWebAiPending] = useState(false);
  const webAiPendingRef = useRef(false);
  const [webAiNotice, setWebAiNotice] = useState("");
  const webAiNoticeTimerRef = useRef<any>(null);
  const [pageDelConfirm, setPageDelConfirm] = useState(false);
  const [pageOpBusy, setPageOpBusy] = useState(false);
  const [webHist, setWebHist] = useState<WebHistUi>({ open: false, loading: false, error: "", entries: [], confirmId: "", busy: false, msg: "" });
  const webHistRef = useRef<WebHistUi>(webHist);
  webHistRef.current = webHist;
  const webOpenHistoryRef = useRef(false);

  const slideIndexRef = useRef(0);
  const pubVoice = exportOpts.voice;
  function patchExportOptions(patch: Partial<ExportOptions>) {
    setExportOpts((prev) => {
      const next = { ...prev, ...patch };
      try { localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }
  function draftFromPlayer(p: PlayerEntry): PlayerDraft {
    const engine = p.engine === "bespoke" ? "bespoke" : "classic";
    const theme = engine === "classic" ? "default" : (p.theme && p.theme !== "default" ? p.theme : "midnight");
    return {
      name: String(p.nameZh || p.name || p.id || ""),
      description: String(p.description || p.desc || ""),
      engine,
      theme,
      accent: String(p.accent || ""),
      config: { ...(p.config || {}) },
      css: String(p.css || ""),
      js: String(p.js || ""),
    };
  }
  function newPlayerDraft(): PlayerDraft {
    return { name: "我的播放器", description: "", engine: "bespoke", theme: "midnight", accent: "", config: {}, css: "", js: "" };
  }
  async function fetchPlayerDetail(id: string): Promise<any | null> {
    try {
      const r = await fetch(apiUrl(API + "/players/" + encodeURIComponent(id)));
      const d = await r.json().catch(() => null);
      return d && d.ok ? d : null;
    } catch { return null; }
  }
  async function fetchBaseCode(d: { engine: string; theme: string; accent: string; config: Record<string, any> }): Promise<{ css: string; js: string } | null> {
    try {
      const r = await fetch(apiUrl(API + "/players/base"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ engine: d.engine, theme: d.engine === "classic" ? "default" : d.theme, accent: d.accent || "", config: d.config || {} }),
      });
      const j = await r.json().catch(() => null);
      if (!j || !j.ok) return null;
      return { css: String(j.css || ""), js: String(j.js || "") };
    } catch { return null; }
  }
  function setPlayerBase(code: { css: string; js: string } | null) {
    playerBaseCodeRef.current = code;
    setPlayerBaseCode(code);
  }
  function allPlayers(): PlayerEntry[] {
    return [...playerLib.custom, ...playerLib.presets];
  }
  async function loadPlayers(selectId?: string, openManager = false) {
    setPlayerLibLoading(true);
    setPlayerLibError("");
    try {
      const r = await fetch(apiUrl(API + "/players"));
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const presets: PlayerEntry[] = Array.isArray(d.presets) ? d.presets.map((x: any) => ({ ...x, builtin: true })) : [];
      const custom: PlayerEntry[] = Array.isArray(d.custom) ? d.custom.map((x: any) => ({ ...x, builtin: false })) : [];
      setPlayerLib({ presets, custom });
      setPlayerLibLoaded(true);
      const all = [...custom, ...presets];
      const wanted = selectId || playerLibSel || exportOpts.player;
      const found = all.find((p) => p.id === wanted);
      if (found) {
        if (openManager) void selectPlayerEntry(found);
      } else if (openManager) {
        const fallback = presets.find((p) => p.id === "classic") || presets[0];
        if (fallback) void selectPlayerEntry(fallback);
      }
      if (exportOpts.player && !all.some((p) => p.id === exportOpts.player)) {
        patchExportOptions({ player: "classic" });
      }
    } catch (e) {
      setPlayerLibError((e as Error)?.message || String(e));
    } finally {
      setPlayerLibLoading(false);
    }
  }
  async function regenDraftBase(next: PlayerDraft) {
    const seq = ++playerBaseSeqRef.current;
    const prevBase = playerBaseCodeRef.current;
    setPlayerDraft(next);
    const base = await fetchBaseCode(next);
    if (!base || seq !== playerBaseSeqRef.current) return;
    setPlayerBase(base);
    setPlayerDraft((cur) => {
      if (!cur) return cur;
      const takeCss = !cur.css || (!!prevBase && cur.css === prevBase.css);
      const takeJs = !cur.js || (!!prevBase && cur.js === prevBase.js);
      return { ...cur, css: takeCss ? base.css : cur.css, js: takeJs ? base.js : cur.js };
    });
  }
  function applyDraftPatch(patch: Partial<PlayerDraft>) {
    if (!playerDraft) return;
    const engine = patch.engine ?? playerDraft.engine;
    const theme = patch.theme ?? playerDraft.theme;
    const next: PlayerDraft = { ...playerDraft, ...patch, engine, theme: engine === "classic" ? "default" : (theme === "default" ? "midnight" : theme) };
    void regenDraftBase(next);
  }
  function resetPlayerCode(kind: "css" | "js") {
    const base = playerBaseCodeRef.current;
    if (!base) return;
    setPlayerDraft((cur) => cur ? { ...cur, [kind]: base[kind] } : cur);
  }
  async function copyPlayerCode(text: string, label: string) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text || ""); setPlayerLibMsg("已复制 " + label); }
      else setPlayerLibMsg("当前环境不支持剪贴板");
    } catch { setPlayerLibMsg("复制失败"); }
  }
  function openPlayerLibrary() {
    setPlayerLibOpen(true);
    setPlayerLibMsg("");
    setPlayerLibError("");
    setPlayerLibDel("");
    setPlayerBase(null);
    void loadPlayers(exportOpts.player || "classic", true);
  }
  async function selectPlayerEntry(p: PlayerEntry): Promise<boolean> {
    const seq = ++playerDetailSeqRef.current;
    playerBaseSeqRef.current++;
    setPlayerDetailLoading(true);
    setPlayerDetailFailed(false);
    setPlayerBase(null);
    setPlayerLibSel(p.id);
    setPlayerLibNew(false);
    setPlayerDraft(draftFromPlayer(p));
    setPlayerLibMsg("");
    setPlayerLibDel("");
    const d = await fetchPlayerDetail(p.id);
    if (seq !== playerDetailSeqRef.current) return false;
    if (!d) {
      setPlayerDetailLoading(false);
      setPlayerDetailFailed(true);
      setPlayerLibMsg("加载播放器详情失败，请点击左侧播放器重试");
      return false;
    }
    const dp = d.player || {};
    const base = { css: String(d.baseCss || ""), js: String(d.baseJs || "") };
    const engine = dp.engine === "bespoke" ? "bespoke" : "classic";
    const theme = engine === "classic" ? "default" : (dp.theme && dp.theme !== "default" ? String(dp.theme) : "midnight");
    setPlayerBase(base);
    setPlayerDraft((cur) => cur ? {
      ...cur,
      name: String(dp.nameZh || dp.name || cur.name),
      description: String(dp.description || dp.desc || cur.description),
      engine, theme,
      accent: String(dp.accent || ""),
      config: { ...(dp.config || {}) },
      css: String(dp.css || "") || base.css,
      js: String(dp.js || "") || base.js,
    } : cur);
    setPlayerDetailLoading(false);
    return true;
  }
  function startNewPlayer() {
    ++playerDetailSeqRef.current;
    playerBaseSeqRef.current++;
    setPlayerDetailLoading(false);
    setPlayerDetailFailed(false);
    setPlayerBase(null);
    setPlayerLibNew(true);
    setPlayerLibSel("");
    setPlayerLibMsg("");
    setPlayerLibDel("");
    const d = newPlayerDraft();
    setPlayerDraft(d);
    void regenDraftBase(d);
  }
  async function savePlayerDraft() {
    if (!playerDraft) return;
    if (!playerDraft.name.trim()) { setPlayerLibMsg("请填写播放器名称"); return; }
    setPlayerLibBusy(true);
    setPlayerLibMsg("");
    try {
      const base = playerBaseCodeRef.current;
      const body = {
        name: playerDraft.name.trim(),
        description: playerDraft.description.trim(),
        engine: playerDraft.engine,
        theme: playerDraft.engine === "classic" ? "default" : playerDraft.theme,
        accent: playerDraft.accent || "",
        config: playerDraft.config,
        css: base && playerDraft.css === base.css ? "" : playerDraft.css,
        js: base && playerDraft.js === base.js ? "" : playerDraft.js,
      };
      const creating = playerLibNew;
      const r = await fetch(apiUrl(API + "/players" + (creating ? "" : "/" + encodeURIComponent(playerLibSel))), {
        method: creating ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      await loadPlayers(d.player?.id, false);
      const ok = d.player?.id ? await selectPlayerEntry({ ...d.player, builtin: false }) : false;
      setPlayerLibMsg(ok ? (creating ? "已创建播放器" : "已保存修改") : "已保存，但加载播放器详情失败，请点击左侧播放器重试");
    } catch (e) {
      setPlayerLibMsg("保存失败：" + ((e as Error)?.message || e));
    } finally {
      setPlayerLibBusy(false);
    }
  }
  async function clonePlayerEntry(id: string) {
    setPlayerLibBusy(true);
    setPlayerLibMsg("");
    try {
      const src = allPlayers().find((p) => p.id === id);
      const r = await fetch(apiUrl(API + "/players"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ cloneFrom: id, name: (src ? String(src.nameZh || src.name || id) : "播放器") + " 副本" }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      await loadPlayers(d.player?.id, false);
      const ok = d.player ? await selectPlayerEntry({ ...d.player, builtin: false }) : false;
      setPlayerLibMsg(ok ? "已复制到我的播放器" : "已复制，但加载播放器详情失败，请点击左侧播放器重试");
    } catch (e) {
      setPlayerLibMsg("复制失败：" + ((e as Error)?.message || e));
    } finally {
      setPlayerLibBusy(false);
    }
  }
  async function deletePlayerEntry(id: string) {
    if (playerLibDel !== id) { setPlayerLibDel(id); return; }
    setPlayerLibBusy(true);
    setPlayerLibMsg("");
    try {
      const r = await fetch(apiUrl(API + "/players/" + encodeURIComponent(id)), { method: "DELETE" });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      if (exportOpts.player === id) patchExportOptions({ player: "classic" });
      await loadPlayers("classic", false);
      const ok = await selectPlayerEntry({ id: "classic", builtin: true });
      setPlayerLibMsg(ok ? "已删除播放器" : "已删除，但加载默认播放器详情失败");
    } catch (e) {
      setPlayerLibMsg("删除失败：" + ((e as Error)?.message || e));
    } finally {
      setPlayerLibBusy(false);
      setPlayerLibDel("");
    }
  }
  function usePlayerEntry(id: string) {
    patchExportOptions({ player: id });
    setPlayerLibOpen(false);
  }
  const presentPlayerChoices = [...playerLib.custom, ...playerLib.presets];
  const presentPlayerDef: PlayerEntry = presentPlayerChoices.find((p) => p.id === presentPlayerId)
    || playerLib.presets.find((p) => p.id === "classic")
    || { id: "classic", nameZh: "经典播放器", engine: "classic", theme: "default" };
  presentPlayerRef.current = presentPlayerDef;
  const presentThemeKey = presentPlayerDef.engine === "bespoke" ? (PRESENT_PLAYER_THEMES[presentPlayerDef.theme || ""] ? String(presentPlayerDef.theme) : "midnight") : "default";
  const presentPalette = PRESENT_PLAYER_THEMES[presentThemeKey] || PRESENT_PLAYER_THEMES.default;
  const presentAccent = /^#[0-9a-fA-F]{3,8}$/.test(String(presentPlayerDef.accent || "")) ? String(presentPlayerDef.accent) : presentPalette.accent;
  const presentStyle = {
    "--ppt-p-bg": `var(--ppt-bg, ${presentPalette.bg})`,
    "--ppt-p-fg": `var(--ppt-fg, ${presentPalette.fg})`,
    "--ppt-p-muted": `var(--ppt-muted, ${presentPalette.muted})`,
    "--ppt-p-panel": `var(--ppt-panel, ${presentPalette.panel})`,
    "--ppt-p-border": `var(--ppt-border, ${presentPalette.border})`,
    "--ppt-p-accent": `var(--ppt-accent, ${presentAccent})`,
  } as any;
  const showPresentTimer = presentPlayerDef.engine === "bespoke" ? presentPlayerDef.config?.showTimer !== false : presentPlayerDef.config?.showTimer === true;
  const presentHudAutoHide = presentPlayerDef.engine === "bespoke" && presentPlayerDef.config?.hudAutoHide !== false;
  const presentDisplayOrient: PresentOrientation = presentOrientForce ?? viewportOrient;
  const presentRotClass = presentDisplayOrient === viewportOrient ? "" : (presentDisplayOrient === "landscape" ? " ppt-rot-landscape" : " ppt-rot-portrait");
  const presentPlayerOptions = presentPlayerChoices.length
    ? presentPlayerChoices.map((p) => ({ id: p.id, label: (p.nameZh || p.name || p.id) + (p.builtin ? "" : " · 我的") }))
    : [{ id: "classic", label: "经典播放器" }];
  function patchPresentPlayer(id: string) {
    setPresentPlayerId(id);
    try { localStorage.setItem("aiti-ppt:present-player", id); } catch { /* ignore */ }
  }
    const slideCount = useMemo(() => (lazy ? lazy.manifest.slideCount : countSlides(html)), [lazy, html]);
  const current = Math.min(slideIndex, Math.max(0, slideCount - 1));
  presentIndexRef.current = current;
  slideIndexRef.current = current;
  const hiddenFlags = useMemo(() => {
    if (lazy) {
      const h = lazy.manifest.hidden;
      if (Array.isArray(h) && h.length === lazy.manifest.slideCount) return h;
      return new Array(lazy.manifest.slideCount).fill(false) as boolean[];
    }
    return slideHiddenFlags(html);
  }, [lazy, lazyVer, html]);
  hiddenFlagsRef.current = hiddenFlags;
  slideSrcRef.current = slideSrc;
  useEffect(() => { slideCountRef.current = slideCount; }, [slideCount]);

  /** Lazy shell document (prefix + empty slot + suffix + viewer css); reused across pages. */
  const lazyShellDoc = (extraCss: string): string | null => {
    const lz = lazyRef.current;
    if (!lz || !lz.shellReady) return null;
    return resolvePreviewAssetUrls(`${lz.prefix}<div id="__ppt_lazy_slot__"></div>${lz.suffix}${extraCss}`, lz.path);
  };

  /** Put the current slide's HTML (or a loading hint) into the iframe's slot. */
  const fillLazySlot = (doc: Document | null | undefined, index: number): boolean => {
    const lz = lazyRef.current;
    if (!lz || !doc) return false;
    const slot = doc.getElementById("__ppt_lazy_slot__");
    if (!slot) return false;
    const page = lz.pages.get(index);
    slot.innerHTML = page
      ? resolvePreviewAssetUrls(page.html, lz.path)
      : `<div style="padding:24px;font:14px sans-serif;color:#8a94a8">加载第 ${index + 1} 页…</div>`;
    return true;
  };

  /** Fetch split large-image assets of a slide and substitute placeholders in its HTML. */
  async function hydratePageAssets(lz: LazyDeckState, i: number) {
    const page = lz.pages.get(i);
    if (!page?.assets?.length) return;
    for (const a of page.assets.slice()) {
      const token = `__PPT_ASSET_${a.hash}__`;
      const p = lz.pages.get(i);
      if (!p || !p.html.includes(token)) continue;
      try {
        const r = await fetch(apiUrl(API + "/deck/asset"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path, index: i, hash: a.hash }) });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok || typeof d.dataUrl !== "string") continue;
        const cur = lazyRef.current;
        if (!cur || cur.path !== lz.path) return;
        const p2 = cur.pages.get(i);
        if (!p2) continue;
        p2.html = p2.html.split(token).join(d.dataUrl);
        p2.assets = (p2.assets || []).filter((x) => x.hash !== a.hash);
        setLazyVer((v) => v + 1);
      } catch { /* keep placeholder */ }
    }
  }

  /** Compact per-slide briefs fetched in lite batches (no full HTML loaded). */
  async function lazyBriefsForAi(indices: number[], base: any): Promise<any[]> {
    const lz = lazyRef.current;
    if (!lz) return [];
    const htmlBy = new Map<number, string>();
    const sorted = [...new Set(indices)].sort((a, b) => a - b);
    for (let k = 0; k < sorted.length;) {
      let j = k;
      while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1 && j - k + 1 < 12) j++;
      const from = sorted[k];
      const count = j - k + 1;
      try {
        const r = await fetch(apiUrl(API + "/deck/slides"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path, from, count, lite: true }) });
        const d = await r.json().catch(() => null);
        if (d && d.ok) for (const sl of d.slides || []) htmlBy.set(Number(sl.i), String(sl.html || ""));
      } catch { /* skip batch */ }
      k = j + 1;
    }
    const out: any[] = [];
    for (const idx of indices) {
      const html = htmlBy.get(idx);
      if (!html) continue;
      const doc = new DOMParser().parseFromString(html, "text/html");
      const el = doc.querySelector(".slide");
      if (el) out.push(briefFromSlideEl(el, idx, base));
    }
    return out;
  }

  /** Save the current slide's raw HTML (byte-span replace on the server). */
  async function saveSlideSrc() {
    const lz = lazyRef.current;
    const src = slideSrcRef.current;
    if (!lz || !src || !src.dirty) return;
    setSlideSrc({ ...src, saving: true, msg: "" });
    try {
      const r = await fetch(apiUrl(API + "/deck/slide"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path, index: src.index, html: src.html }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `保存失败 (HTTP ${r.status})`);
      const mr = await fetch(apiUrl(API + "/deck/manifest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path }) });
      const md = await mr.json().catch(() => null);
      const cur = lazyRef.current;
      if (md && md.ok && cur && cur.path === lz.path) {
        cur.manifest = md;
        cur.prefix = "";
        cur.suffix = "";
        cur.shellReady = false;
        cur.pages.clear();
        lazyFetchingRef.current.clear();
        setLazy({ ...cur, manifest: md });
        setLazyVer((v) => v + 1);
        applyManifestNarrations(md);
        await ensureSlides(src.index, 3);
      }
      setSlideSrc({ index: src.index, html: src.html, dirty: false, msg: "已保存" });
    } catch (e) {
      setSlideSrc((p) => (p ? { ...p, saving: false, msg: "保存失败：" + ((e as Error).message || e) } : p));
    }
  }

  /** Load the current slide's raw HTML for the lazy per-slide source editor. */
  useEffect(() => {
    if (!lazy) { setSlideSrc(null); return; }
    const path = lazy.path;
    const idx = current;
    const keepDirty = slideSrcRef.current && slideSrcRef.current.dirty && slideSrcRef.current.index === idx;
    if (!keepDirty) setSlideSrc((prev) => (prev && prev.index === idx && prev.dirty ? prev : { index: idx, html: "", dirty: false }));
    if (keepDirty) return;
    let cancelled = false;
    void (async () => {
      try {
        const r = await fetch(apiUrl(API + "/deck/slide-raw"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, index: idx }) });
        const d = await r.json().catch(() => null);
        if (cancelled || !d || !d.ok) return;
        setSlideSrc((prev) => (prev && prev.dirty && prev.index === idx ? prev : { index: idx, html: String(d.html || ""), dirty: false }));
      } catch { /* editor stays empty */ }
    })();
    return () => { cancelled = true; };
  }, [lazy, current]);

  async function ensureSlides(from: number, count = 3) {
    const lz = lazyRef.current;
    if (!lz) return;
    const total = lz.manifest.slideCount;
    const start = Math.max(0, Math.min(total, Math.floor(from)));
    const want = Math.max(0, Math.min(8, count, total - start));
    if (want <= 0) return;
    let need = false;
    for (let i = start; i < start + want; i++) if (!lz.pages.has(i) && !lazyFetchingRef.current.has(i)) { need = true; break; }
    if (!need) return;
    for (let i = start; i < start + want; i++) lazyFetchingRef.current.add(i);
    try {
      const r = await fetch(apiUrl(API + "/deck/slides"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path, from: start, count: want }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) return;
      const cur = lazyRef.current;
      if (!cur || cur.path !== lz.path) return;
      if (typeof d.prefix === "string") {
        cur.prefix = d.prefix;
        cur.suffix = String(d.suffix || "");
        cur.shellReady = true;
      }
      const assets = Array.isArray(d.assets) ? d.assets : [];
      for (const sl of d.slides || []) {
        const i = Number(sl.i);
        const mine = assets.filter((a: any) => Number(a.slide) === i).map((a: any) => ({ hash: String(a.hash) }));
        cur.pages.set(i, { html: String(sl.html || ""), notes: String(sl.notes || ""), assets: mine });
      }
      const center = slideIndexRef.current;
      for (const k of [...cur.pages.keys()]) if (k < center - 2 || k > center + 3) cur.pages.delete(k);
      setLazyPageSize(cur.pages.size);
      setLazyVer((v) => v + 1);
      for (const sl of d.slides || []) {
        const i = Number(sl.i);
        if (cur.pages.get(i)?.assets?.length) void hydratePageAssets(cur, i);
      }
    } finally {
      for (let i = start; i < start + want; i++) lazyFetchingRef.current.delete(i);
    }
  }

  useEffect(() => {
    if (!lazy) return;
    void ensureSlides(current, 3);
    if (current > 0) void ensureSlides(current - 1, 1);
  }, [lazy, current]);

  // ---------- left slide thumbnail navigation (virtualized, lazy chunks) ----------
  const thumbSig = lazy ? `${lazy.path}|${lazy.manifest.mtimeMs}` : "full";
  useEffect(() => {
    if (thumbSigRef.current === thumbSig) return;
    thumbSigRef.current = thumbSig;
    thumbCacheRef.current.clear();
    thumbDocCacheRef.current.clear();
    thumbFetchingRef.current.clear();
    setThumbTick((v) => v + 1);
  }, [thumbSig, lazyVer]);
  useEffect(() => {
    if (lazy) return;
    thumbDocCacheRef.current.clear();
    setThumbTick((v) => v + 1);
  }, [html, lazy]);

  async function fetchThumbChunk(lz: LazyDeckState, indices: number[]) {
    const pathNow = lz.path;
    const sig = `${lz.path}|${lz.manifest.mtimeMs}`;
    for (const i of indices) thumbFetchingRef.current.add(i);
    try {
      const r = await fetch(apiUrl(API + "/deck/slides"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: pathNow, indices }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) return;
      const cur = lazyRef.current;
      if (!cur || cur.path !== pathNow || `${cur.path}|${cur.manifest.mtimeMs}` !== sig) return;
      const assets = Array.isArray(d.assets) ? d.assets : [];
      for (const sl of d.slides || []) {
        const i = Number(sl.i);
        let pageHtml = String(sl.html || "");
        for (const a of assets.filter((x: any) => Number(x.slide) === i)) {
          const hash = String(a.hash || "");
          const token = `__PPT_ASSET_${hash}__`;
          if (!hash || !pageHtml.includes(token)) continue;
          try {
            const ar = await fetch(apiUrl(API + "/deck/asset"), {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ path: pathNow, index: i, hash }),
            });
            const ad = await ar.json().catch(() => null);
            if (ad && ad.ok && typeof ad.dataUrl === "string") pageHtml = pageHtml.split(token).join(ad.dataUrl);
          } catch { /* keep placeholder */ }
        }
        if (cur.path === pathNow && `${cur.path}|${cur.manifest.mtimeMs}` === sig) thumbCacheRef.current.set(i, pageHtml);
      }
      setThumbTick((v) => v + 1);
    } catch { /* thumbnails stay as placeholders */ }
    finally {
      for (const i of indices) thumbFetchingRef.current.delete(i);
    }
  }
  function ensureThumbs(indices: number[]) {
    const lz = lazyRef.current;
    if (!lz) return;
    const want = [...new Set(indices)]
      .filter((i) => Number.isInteger(i) && i >= 0 && i < lz.manifest.slideCount && !thumbCacheRef.current.has(i) && !thumbFetchingRef.current.has(i))
      .sort((a, b) => a - b);
    for (let k = 0; k < want.length; k += 8) void fetchThumbChunk(lz, want.slice(k, k + 8));
  }
  function thumbDocFor(i: number): string {
    const lz = lazyRef.current;
    if (lz) {
      const cached = thumbDocCacheRef.current.get(i);
      if (cached) return cached;
      if (!lz.shellReady) return "";
      const pageHtml = thumbCacheRef.current.get(i);
      if (!pageHtml) return "";
      const doc = resolvePreviewAssetUrls(`${lz.prefix}${pageHtml}${lz.suffix}`, lz.path) + `<style>${THUMB_CSS}</style>`;
      thumbDocCacheRef.current.set(i, doc);
      return doc;
    }
    const ex = extractSlideForEdit(html, i);
    if (!ex) return "";
    return resolvePreviewAssetUrls(`<!DOCTYPE html><html><head><meta charset="utf-8"><style>${ex.css}</style></head><body>${ex.html}</body></html>`, deckPath || undefined) + `<style>${THUMB_CSS}</style>`;
  }
  function computeThumbWin() {
    const el = railListRef.current;
    const total = slideCount;
    if (!total) { setThumbWin({ start: 0, end: -1 }); return; }
    if (!el) {
      const end = Math.min(total - 1, 12);
      setThumbWin((prev) => (prev.start === 0 && prev.end === end ? prev : { start: 0, end }));
      return;
    }
    const next = thumbVisibleRange(total, el.scrollTop, el.clientHeight, RAIL_ROW_H, 2);
    setThumbWin((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }
  function onRailScroll() {
    computeThumbWin();
  }
  useEffect(() => {
    if (leftPanel !== "thumbs") return;
    computeThumbWin();
    const indices: number[] = [];
    if (thumbWin.end >= thumbWin.start) for (let i = thumbWin.start; i <= thumbWin.end; i++) indices.push(i);
    for (let i = Math.max(0, current - 1); i <= Math.min(slideCount - 1, current + 1); i++) indices.push(i);
    ensureThumbs(indices);
  }, [leftPanel, thumbWin, current, lazy, lazyVer, slideCount, thumbTick, html]);
  useEffect(() => {
    if (leftPanel !== "thumbs") return;
    const el = railListRef.current;
    if (!el) return;
    const top = current * RAIL_ROW_H;
    const bottom = top + RAIL_ROW_H;
    if (top < el.scrollTop) el.scrollTop = Math.max(0, top - 4);
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, bottom - el.clientHeight + 4);
    computeThumbWin();
  }, [current, leftPanel, slideCount]);
  void thumbTick;

  function lazyAutoNarration(m: DeckManifestLite): any {
    return { version: 1, slides: (m.textBriefs || []).map((t) => ({ text: String(t || ""), durationMs: 0 })) };
  }

  function applyManifestNarrations(m: DeckManifestLite): void {
    const list = Array.isArray(m.narrations) ? m.narrations : [];
    narrationsRef.current = list;
    setNarrations(list);
    setNarration(narrationModelFromElements(list, m.slideCount, m.textBriefs || []));
  }

  function updateNarrationsState(list: any[]): void {
    const arr = Array.isArray(list) ? list : [];
    narrationsRef.current = arr;
    setNarrations(arr);
    const lz = lazyRef.current;
    if (lz) lz.manifest.narrations = arr;
  }

  function currentNarrations(): Array<SlideNarrationElement | null> {
    const lz = lazyRef.current;
    if (lz) return Array.isArray(lz.manifest.narrations) ? lz.manifest.narrations : [];
    const fromRef = narrationsRef.current;
    if (fromRef && fromRef.length) return fromRef;
    return parseNarrationsFromHtml(htmlRef.current);
  }

  function resolveNarrationModel(): any {
    const lz = lazyRef.current;
    if (lz) return narrationModelFromElements(Array.isArray(lz.manifest.narrations) ? lz.manifest.narrations : [], lz.manifest.slideCount, lz.manifest.textBriefs || []);
    return parseNarrationsFromHtml(html).some(Boolean) ? narrationModelFromHtml(html) : autoNarration(html);
  }

  async function readFullHtmlFromServer(path: string): Promise<string> {
    const r = await fetch(apiUrl(API + "/deck/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
    return String(d.html || "");
  }

  async function ensureFullHtml(): Promise<string> {
    if (!lazyRef.current) return html;
    return await readFullHtmlFromServer(lazyRef.current.path);
  }

  async function editFullHtml() {
    const lz = lazyRef.current;
    if (!lz) return;
    setError("");
    try {
      const full = await readFullHtmlFromServer(lz.path);
      lazyRef.current = null;
      lazyFetchingRef.current.clear();
      setLazy(null);
      setHtml(full);
      setDirty(false);
      setSlideIndex(0);
    } catch (e) {
      setError("加载完整源码失败：" + ((e as Error).message || e));
    }
  }

  async function switchToSinglePage() {
    const target = deckPath || filePath || "";
    if (!target) { setError("当前演示未关联文件，无法切回单页模式"); return; }
    if (dirty) {
      const ok = await uiConfirm({
        title: "切回单页模式",
        message: "当前整文模式有未保存修改，切回单页模式将丢弃这些修改，继续？",
        confirmText: "丢弃并切回",
        cancelText: "取消",
        danger: true,
      });
      if (!ok) return;
    }
    await loadDeck(target, { index: current });
  }

  useEffect(() => {
    fetch(apiUrl(API + "/status")).then((r) => r.json()).then((s) => { setStatus(s); elementsSupportedRef.current = !!s?.elements; }).catch(() => setStatus(null));
  }, []);

  // Browser Web Speech voices (browser engine option in the voice settings).
  useEffect(() => {
    const synth = typeof speechSynthesis !== "undefined" ? speechSynthesis : null;
    if (!synth) return;
    const load = () => {
      try {
        const rows = (synth.getVoices() || [])
          .map((v) => ({ id: String(v.name || v.voiceURI || ""), label: `${v.name}${v.lang ? " · " + v.lang : ""}` }))
          .filter((v) => v.id);
        setBrowserVoices(rows);
      } catch { /* ignore */ }
    };
    load();
    try { synth.addEventListener?.("voiceschanged", load); } catch { /* ignore */ }
    return () => { try { synth.removeEventListener?.("voiceschanged", load); } catch { /* ignore */ } };
  }, []);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const cw = el.clientWidth;
      const ch = el.clientHeight;
      if (cw <= 0 || ch <= 0) return;
      const cs = getComputedStyle(el);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const availW = Math.max(120, cw - padX);
      const availH = ch - padY;
      const byH = availH > 80 ? Math.floor(availH * 16 / 9) : availW;
      setPreviewW(Math.max(120, Math.min(availW, byH)));
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => { ro?.disconnect(); window.removeEventListener("resize", measure); };
  }, []);

  const applyPreview = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    const slides = doc.querySelectorAll(".slide");
    // Decks can be 1920x1080 (authored) or 960x540 (imported from PPTX): scale by the
    // first slide's real width, measured with transforms temporarily disabled.
    let baseW = 1920;
    const first = slides[0] as HTMLElement | undefined;
    if (first) {
      const prev = first.style.transform;
      first.style.transform = "none";
      const w = first.getBoundingClientRect().width;
      first.style.transform = prev;
      if (w > 0) baseW = w;
    }
    if (baseW !== slideBaseWRef.current) { slideBaseWRef.current = baseW; setSlideBaseW(baseW); }
    const scale = previewW > 0 ? previewW / baseW : 1;
    slides.forEach((node, i) => {
      const el = node as HTMLElement;
      const on = slides.length === 1 ? true : i === current;
      el.classList.toggle("__ppt_sel__", on);
      el.style.transform = on ? `scale(${scale})` : "";
    });
  }, [current, previewW]);

  useEffect(() => { applyPreview(); }, [applyPreview, html]);
  useEffect(() => {
    if (!lazy) return;
    const doc = iframeRef.current?.contentDocument;
    if (fillLazySlot(doc, current)) applyPreview();
  }, [lazy, current, lazyVer, previewW, applyPreview]);

  /** Start/stop the presentation overlay. Entering tries to go fullscreen like a PPT show. */
  const startPresent = useCallback(() => {
    try {
      const hid = hiddenFlagsRef.current || [];
      const total = slideCountRef.current;
      const cur = presentIndexRef.current;
      if (total > 0 && hid[cur]) {
        let t = cur + 1;
        while (t < total && hid[t]) t++;
        if (t >= total) { t = 0; while (t < cur && hid[t]) t++; }
        if (t < total && !hid[t]) { presentIndexRef.current = t; setSlideIndex(t); }
      }
    } catch { /* ignore */ }
    suppressFsExitRef.current = false;
    pendingFsRef.current = true;
    presentingRef.current = true;
    setViewportOrient(readViewportOrientation());
    setPresentOrientForce(null);
    setChromeHidden(false);
    setShowNotes(false);
    setPresentSubtitle("");
    setVoiceSettingsOpen(false);
    stopVoicePreview();
    stopLocalProgress();
    setPresenting(true);
  }, []);

  const closePresent = useCallback(() => {
    stopAuto();
    presentingRef.current = false;
    unlockScreenOrientation();
    setPresentOrientForce(null);
    const fsEl = fsElement();
    const root = presentRootRef.current;
    if (fsEl && root && (fsEl === root || root.contains(fsEl))) {
      suppressFsExitRef.current = true;
      exitFullscreen();
    }
    setPresenting(false);
    setChromeHidden(false);
    setPresentSubtitle("");
    setVoiceSettingsOpen(false);
    stopVoicePreview();
    stopLocalProgress();
  }, []);

  const togglePresentFullscreen = useCallback(() => {
    const root = presentRootRef.current;
    if (!root) return;
    const fsEl = fsElement();
    if (fsEl && (fsEl === root || root.contains(fsEl))) {
      // Explicit toggle out of fullscreen keeps the slideshow overlay open.
      suppressFsExitRef.current = true;
      unlockScreenOrientation();
      exitFullscreen();
      return;
    }
    suppressFsExitRef.current = false;
    requestFullscreen(root).then(() => {
      if (presentOrientForce) lockScreenOrientation(presentOrientForce);
    }).catch(() => {});
  }, [presentOrientForce]);

  const togglePresentOrientation = useCallback(() => {
    const current = presentOrientForce ?? viewportOrient;
    const next: PresentOrientation = current === "landscape" ? "portrait" : "landscape";
    setPresentOrientForce(next);
    lockScreenOrientation(next);
    requestAnimationFrame(() => applyPresentRef.current?.());
  }, [presentOrientForce, viewportOrient]);

  useEffect(() => {
    presentingRef.current = presenting;
    if (!presenting) {
      setPresentFs(false);
      setChromeHidden(false);
      return;
    }
    const root = presentRootRef.current;
    if (root) {
      // Keep keyboard focus in the host window: F/Esc need top-level user activation.
      root.focus?.({ preventScroll: true });
      if (pendingFsRef.current) {
        pendingFsRef.current = false;
        requestFullscreen(root).catch(() => {});
      }
    }
  }, [presenting]);

  // Browser-initiated fullscreen exit (Esc, system back, gesture): end the show like PowerPoint.
  // An explicit "exit fullscreen" toggle sets suppressFsExitRef and only leaves fullscreen.
  useEffect(() => {
    const onChange = () => {
      const fsEl = fsElement();
      const root = presentRootRef.current;
      const owned = !!(fsEl && root && (fsEl === root || root.contains(fsEl)));
      setPresentFs(owned);
      if (owned) {
        applyPresentRef.current?.();
        return;
      }
      unlockScreenOrientation();
      if (suppressFsExitRef.current) {
        suppressFsExitRef.current = false;
        return;
      }
      if (presentingRef.current) {
        presentingRef.current = false;
        stopAuto();
        setPresenting(false);
        setChromeHidden(false);
        setPresentOrientForce(null);
      }
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);

  // Release fullscreen if the panel unmounts mid-show.
  useEffect(() => () => {
    unlockScreenOrientation();
    const fsEl = fsElement();
    if (fsEl && fsEl.classList && fsEl.classList.contains("ppt-present")) {
      suppressFsExitRef.current = true;
      exitFullscreen();
    }
  }, []);

  useEffect(() => {
    const update = () => setViewportOrient(readViewportOrientation());
    update();
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    const so = typeof screen !== "undefined" ? (screen as any).orientation : null;
    if (so && typeof so.addEventListener === "function") so.addEventListener("change", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
      if (so && typeof so.removeEventListener === "function") so.removeEventListener("change", update);
    };
  }, []);

  /** Keyboard navigation shared by the parent window and the presentation iframe. */
  const presentKey = useCallback((e: KeyboardEvent) => {
    const k = e.key;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // leave browser shortcuts alone
    setChromeHidden(false);
    if (k === "Escape") { e.preventDefault(); closePresent(); return; }
    if (k === "f" || k === "F") { e.preventDefault(); togglePresentFullscreen(); return; }
    if (k === "ArrowRight" || k === "ArrowDown" || k === "PageDown" || (k === " " && !e.shiftKey)) {
      e.preventDefault();
      presentNavigateRef.current(presentIndexRef.current + 1);
      return;
    }
    if (k === "ArrowLeft" || k === "ArrowUp" || k === "PageUp" || k === "Backspace" || (k === " " && e.shiftKey)) {
      e.preventDefault();
      presentNavigateRef.current(presentIndexRef.current - 1);
      return;
    }
    if (k === "Home") { e.preventDefault(); presentNavigateRef.current(0); return; }
    if (k === "End") { e.preventDefault(); presentNavigateRef.current(slideCountRef.current - 1); return; }
    if (k.toLowerCase() === "n") { e.preventDefault(); setShowNotes((v) => !v); return; }
    if (k.toLowerCase() === "a") { e.preventDefault(); toggleAutoRef.current(); }
  }, [closePresent, togglePresentFullscreen]);

  useEffect(() => {
    if (!presenting) return;
    window.addEventListener("keydown", presentKey);
    return () => window.removeEventListener("keydown", presentKey);
  }, [presenting, presentKey]);

  useEffect(() => { if (!presenting) stopAuto(); }, [presenting]);

  /** Wheel navigation in presentation mode (debounced trackpad gestures). */
  const presentWheel = useCallback((e: WheelEvent) => {
    const dy = e.deltaY || e.deltaX;
    if (!dy || Math.abs(dy) < 6) return;
    e.preventDefault();
    const now = Date.now();
    if (now - wheelLockRef.current < 420) return;
    wheelLockRef.current = now;
    setChromeHidden(false);
    presentNavigateRef.current(presentIndexRef.current + (dy > 0 ? 1 : -1));
  }, []);

  useEffect(() => {
    if (!presenting) return;
    window.addEventListener("wheel", presentWheel, { passive: false });
    return () => window.removeEventListener("wheel", presentWheel);
  }, [presenting, presentWheel]);

  /** Touch navigation: horizontal swipe flips slides, a tap toggles the control chrome. */
  const presentTouchStart = useCallback((e: TouchEvent) => {
    presentRootRef.current?.focus?.({ preventScroll: true });
    if (e.touches.length !== 1) { touchRef.current = null; return; }
    const t = e.touches[0];
    const doc = presentFrameRef.current?.contentDocument || null;
    // Touch events inside the iframe report coordinates in the iframe's own
    // (already un-rotated) viewport; host-stage touches need the rotation map.
    const frame = !!(doc && e.currentTarget === doc);
    touchRef.current = { x: t.clientX, y: t.clientY, t: Date.now(), moved: false, frame };
  }, []);

  const presentTouchMove = useCallback((e: TouchEvent) => {
    const st = touchRef.current;
    if (!st) return;
    if (e.touches.length !== 1) { touchRef.current = null; return; }
    const t = e.touches[0];
    const vx = t.clientX - st.x;
    const vy = t.clientY - st.y;
    const { dx, dy } = st.frame ? { dx: vx, dy: vy } : presentLocalDelta(presentRootRef.current, vx, vy);
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) st.moved = true;
    if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
      try { e.preventDefault(); } catch { /* passive listener */ }
    }
  }, []);

  const presentTouchCancel = useCallback(() => { touchRef.current = null; }, []);

  const presentTouchEnd = useCallback((e: TouchEvent) => {
    presentRootRef.current?.focus?.({ preventScroll: true });
    const st = touchRef.current;
    touchRef.current = null;
    if (!st) return;
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    const vx = t.clientX - st.x;
    const vy = t.clientY - st.y;
    const { dx, dy } = st.frame ? { dx: vx, dy: vy } : presentLocalDelta(presentRootRef.current, vx, vy);
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      try { e.preventDefault(); } catch { /* ignore */ }
      presentNavigateRef.current(presentIndexRef.current + (dx < 0 ? 1 : -1));
      return;
    }
    const target = e.target as Element | null;
    if (target && typeof target.closest === "function" && target.closest("button,a,input,select,textarea,label")) return;
    if (!st.moved && Date.now() - st.t < 600 && Math.abs(dx) < 16 && Math.abs(dy) < 16) {
      setChromeHidden((v) => !v);
    }
  }, []);

  /** Mouse clicks inside the script-less iframe must not steal keyboard focus from the host window. */
  const presentFrameMouseDown = useCallback((e: MouseEvent) => {
    e.preventDefault();
    presentRootRef.current?.focus?.({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!presenting) return;
    const stage = presentStageRef.current;
    if (!stage) return;
    stage.addEventListener("touchstart", presentTouchStart as EventListener, { passive: true });
    stage.addEventListener("touchmove", presentTouchMove as EventListener, { passive: false });
    stage.addEventListener("touchend", presentTouchEnd as EventListener, { passive: false });
    stage.addEventListener("touchcancel", presentTouchCancel as EventListener, { passive: true });
    return () => {
      stage.removeEventListener("touchstart", presentTouchStart as EventListener);
      stage.removeEventListener("touchmove", presentTouchMove as EventListener);
      stage.removeEventListener("touchend", presentTouchEnd as EventListener);
      stage.removeEventListener("touchcancel", presentTouchCancel as EventListener);
    };
  }, [presenting, presentTouchStart, presentTouchMove, presentTouchEnd, presentTouchCancel]);

  /** One slide at a time in the presentation iframe, scaled to fit and centered. */
  const applyPresent = useCallback(() => {
    const doc = presentFrameRef.current?.contentDocument;
    const stage = presentStageRef.current;
    if (!doc || !stage) return;
    const slides = doc.querySelectorAll(".slide");
    if (!slides.length) return;
    const availW = stage.clientWidth;
    const availH = stage.clientHeight;
    let baseW = 1920;
    let baseH = 1080;
    const first = slides[0] as HTMLElement;
    const prevTransform = first.style.transform;
    first.style.transform = "none";
    const fr = first.getBoundingClientRect();
    first.style.transform = prevTransform;
    if (fr.width > 0) { baseW = fr.width; baseH = fr.height; }
    const scale = Math.min(availW / baseW, availH / baseH);
    const left = Math.max(0, Math.round((availW - baseW * scale) / 2));
    const top = Math.max(0, Math.round((availH - baseH * scale) / 2));
    slides.forEach((node, i) => {
      const el = node as HTMLElement;
      const on = slides.length === 1 ? true : i === current;
      el.classList.toggle("__ppt_sel__", on);
      if (on) {
        el.style.transform = `scale(${scale})`;
        // PRESENT_CSS pins left/top with !important; use the priority API so the
        // computed centering offsets on the stage actually win.
        el.style.setProperty("left", left + "px", "important");
        el.style.setProperty("top", top + "px", "important");
        el.classList.remove("__ppt_anim__");
        void el.offsetWidth;
        el.classList.add("__ppt_anim__");
        setPresentNotes(el.getAttribute("data-pptx-notes") || "");
      } else {
        el.style.transform = "";
        el.style.removeProperty("left");
        el.style.removeProperty("top");
      }
    });
  }, [current]);
  applyPresentRef.current = applyPresent;

  useEffect(() => {
    if (!presenting) return;
    const stage = presentStageRef.current;
    if (!stage) return;
    const ro = new ResizeObserver(() => applyPresent());
    ro.observe(stage);
    return () => ro.disconnect();
  }, [presenting, applyPresent]);

  useEffect(() => {
    if (!presenting || !lazy) return;
    const doc = presentFrameRef.current?.contentDocument;
    if (fillLazySlot(doc, current)) applyPresent();
  }, [presenting, lazy, current, lazyVer, applyPresent]);

  const readFile = (file: File, as: "text" | "data"): Promise<string> =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ""));
      r.onerror = () => reject(r.error);
      if (as === "text") r.readAsText(file);
      else r.readAsDataURL(file);
    });

  async function loadDemo() {
    setError("");
    try {
      const d = await fetch(apiUrl(API + "/demo")).then((r) => r.json());
      if (!d.ok) throw new Error(d.error || "demo unavailable");
      lazyRef.current = null;
      lazyFetchingRef.current.clear();
      setLazy(null);
      setNarration(null);
      setDeckPath("");
      setDirty(false);
      setStale(false);
      narrationsRef.current = parseNarrationsFromHtml(d.html);
      setNarrations(narrationsRef.current);
      setHtml(d.html);
      setSlideIndex(0);
      setMobileTab("preview");
    } catch (e) {
      setError("加载示例失败：" + ((e as Error).message || e));
    }
  }

  async function importPptx(file: File): Promise<boolean> {
    setImporting(true);
    setError("");
    setResult(null);
    try {
      const dataUrl = await readFile(file, "data");
      const base64 = dataUrl.split(",")[1] || "";
      const r = await fetch(apiUrl(API + "/import"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ base64, name: file.name, cwd: wsDir || cwd || "" }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `import failed (HTTP ${r.status})`);
      if (d.path) {
        await loadDeck(String(d.path));
        setMobileTab("preview");
        if (wsDir || cwd) { try { await refreshLibrary(); } catch { /* ignore */ } }
        setFixDialog({ kind: "import", sourceBase64: base64, sourceName: file.name, outputPath: String(d.path), useAi: false });
      } else {
        lazyRef.current = null;
        setLazy(null);
        setHtml(String(d.html || ""));
        setSlideIndex(0);
        setMobileTab("preview");
      }
      return true;
    } catch (e) {
      setError("导入失败：" + ((e as Error).message || e));
      return false;
    } finally {
      setImporting(false);
    }
  }

  /** Import HTML from a browser-selected file (creates a deck in the workspace when possible). */
  async function importHtmlFile(file: File): Promise<boolean> {
    setImporting(true);
    setError("");
    try {
      const text = await readFile(file, "text");
      const dir = wsDir || cwd;
      if (dir) {
        await createDeckFromHtml(text, file.name.replace(/\.html?$/i, "") + ".ppt.html");
      } else {
        lazyRef.current = null;
        lazyFetchingRef.current.clear();
        setLazy(null);
        setNarration(null);
        setDeckPath("");
        setDirty(false);
        setStale(false);
        narrationsRef.current = parseNarrationsFromHtml(text);
        setNarrations(narrationsRef.current);
        setHtml(text);
        setSlideIndex(0);
        setMobileTab("preview");
      }
      return true;
    } catch (e) {
      setError("导入失败：" + ((e as Error).message || e));
      return false;
    } finally {
      setImporting(false);
    }
  }

  /** Import from a server path or http(s) URL (PPTX via /import, HTML via /deck). */
  async function importFromServer(kind: "pptx" | "html", addr: string): Promise<{ ok: boolean; error?: string }> {
    const raw = String(addr || "").trim();
    if (!raw) return { ok: false, error: "请输入服务端地址（绝对路径或 http(s) URL）" };
    const isUrl = /^https?:\/\//i.test(raw);
    const dir = wsDir || cwd || "";
    setImporting(true);
    setError("");
    try {
      if (kind === "pptx") {
        const r = await fetch(apiUrl(API + "/import"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd: dir, ...(isUrl ? { sourceUrl: raw } : { sourcePath: raw }) }),
        });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok) throw new Error((d && d.error) || `import failed (HTTP ${r.status})`);
        if (d.path) {
          await loadDeck(String(d.path));
          setMobileTab("preview");
          if (dir) { try { await refreshLibrary(); } catch { /* ignore */ } }
          if (!isUrl) setFixDialog({ kind: "import", sourcePath: raw, outputPath: String(d.path), useAi: false });
        } else {
          lazyRef.current = null; lazyFetchingRef.current.clear(); setLazy(null);
          setHtml(String(d.html || "")); setSlideIndex(0); setMobileTab("preview");
        }
        return { ok: true };
      }
      if (!dir) throw new Error("需要工作区才能从服务端导入 HTML");
      const r = await fetch(apiUrl(API + "/deck"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: dir, ...(isUrl ? { sourceUrl: raw } : { sourcePath: raw }) }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      await loadDeck(String(d.path));
      try { await refreshLibrary(); } catch { /* ignore */ }
      setMobileTab("preview");
      return { ok: true };
    } catch (e) {
      const msg = "导入失败：" + ((e as Error).message || e);
      setError(msg);
      return { ok: false, error: msg };
    } finally {
      setImporting(false);
    }
  }

  /** Persist the deck to its project file, creating a visible *.ppt.html in CWD when needed. */
  async function persistDeck(): Promise<string | null> {
    if (lazyRef.current && !dirty) return lazyRef.current.path;
    if (deckPath) {
      const r = await fetch(apiUrl(API + "/deck"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: deckPath, html }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `save failed (HTTP ${r.status})`);
      setDirty(false);
      return deckPath;
    }
    if (!cwd) return null;
    const r = await fetch(apiUrl(API + "/deck"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html, cwd }) });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) throw new Error((d && d.error) || `create failed (HTTP ${r.status})`);
    setDeckPath(String(d.path));
    void watchDeck(String(d.path));
    return String(d.path);
  }

  /** Hand the instruction to the chat agent (same outlet as the user's input). */
  async function sendToAi(payload: { text: string; images: ComposerImage[] }): Promise<{ ok: boolean; error?: string }> {
    const instruction = payload.text.trim();
    const images = payload.images || [];
    if (!instruction && images.length === 0) return { ok: false, error: "请输入修改要求" };
    setAiBusy(true);
    setError("");
    try {
      // Save first so the agent always edits the current version.
      const target = await persistDeck();
      const message = buildAiInstructionMessage({
        scope: aiScope,
        current,
        total: slideCount,
        instruction: instruction || "请根据我附上的图片修改演示文稿。",
        filePath: target,
        html,
      });
      const sent = sendChatMessage(message, "followUp", images);
      if (!sent) return { ok: false, error: "未找到可发送的会话输入框" };
      pushToast("ok", aiScope === "page" ? `已发给 AI（仅第 ${current + 1} 页），修改会自动同步到预览` : "已发给 AI（整份演示），修改会自动同步到预览");
      return { ok: true };
    } catch (e) {
      const msg = "AI 发送失败：" + ((e as Error).message || e);
      setError(msg);
      pushToast("err", msg);
      return { ok: false, error: msg };
    } finally {
      setAiBusy(false);
    }
  }

  /** Follow the project file: the AI saves it, the panel updates (SSE over fs.watch). */
  async function watchDeck(p: string) {
    esRef.current?.close();
    try {
      // Opaque token in the SSE URL: a real filesystem path must never enter a URL.
      const tr = await fetch(apiUrl(API + "/deck/watch-token"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: p }) });
      const td = await tr.json().catch(() => null);
      if (!td || !td.ok) return;
      const es = new EventSource(apiUrl(API + "/deck/events?token=" + encodeURIComponent(td.token)));
      es.onmessage = (ev: MessageEvent) => {
        try {
          const d = JSON.parse(ev.data);
          if (!d || !d.ok) return;
          const webSession = webSessionRef.current;
          if (webEditOpenRef.current && webSession && ((lazyRef.current && lazyRef.current.path === p) || (webSession.mode === "full" && webSession.path === p))) {
            void webSseHandlerRef.current?.(d);
            return;
          }
          // Never clobber unsaved edits or text being typed right now.
          if (document.activeElement === taRef.current || dirtyRef.current || slideSrcRef.current?.dirty) { setStale(true); return; }
          const lz = lazyRef.current;
          if (lz) {
            // initial SSE frame repeats the state we just loaded: skip the duplicate reload
            if (Number(d.mtimeMs) === Number(lz.manifest.mtimeMs) && Number(d.bytes) === Number(lz.manifest.bytes)) return;
            // meta-only frame: refresh manifest + current page window (no full HTML push)
            void (async () => {
              try {
                if (elementsSupportedRef.current) {
                  // Edit-time automation: sync ppt-* elements after external deck changes (no-op when already in sync).
                  try {
                    await fetch(apiUrl(API + "/deck/elements"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path, op: "sync" }) });
                  } catch { /* ignore */ }
                }
                const mr = await fetch(apiUrl(API + "/deck/manifest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path }) });
                const md = await mr.json().catch(() => null);
                const cur = lazyRef.current;
                if (!md || !md.ok || !cur || cur.path !== lz.path) return;
                cur.manifest = md;
                cur.prefix = "";
                cur.suffix = "";
                cur.pages.clear();
                lazyFetchingRef.current.clear();
                setLazy({ ...cur, manifest: md });
                applyManifestNarrations(md);
                setLazyVer((v) => v + 1);
                void ensureSlides(slideIndexRef.current, 3);
                setStale(false);
              } catch { /* keep stale */ }
            })();
            return;
          }
          if (!d.html) {
            // legacy full mode still accepts new meta frames by refetching the full html
            void (async () => {
              try {
                const full = await readFullHtmlFromServer(p);
                setHtml(full);
                setStale(false);
              } catch { /* ignore */ }
            })();
            return;
          }
          setHtml(String(d.html));
          setStale(false);
        } catch { /* ignore malformed frame */ }
      };
      esRef.current = es;
    } catch { /* watch unavailable: the manual reload button remains */ }
  }

  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);

  useEffect(() => () => {
    for (const tm of toastTimersRef.current.values()) clearTimeout(tm);
    toastTimersRef.current.clear();
    if (webAiNoticeTimerRef.current) clearTimeout(webAiNoticeTimerRef.current);
  }, []);

  useEffect(() => {
    const onDown = (ev: PointerEvent) => {
      const t = ev.target as Element | null;
      if (t && typeof t.closest === "function" && t.closest(".ppt-menu, .ppt-pagepop, .ppt-menuhost, .ppt-pagepill, .ppt-dlg-mask")) return;
      closeAllMenus();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "s") {
        if (ev.defaultPrevented) return;
        ev.preventDefault();
        saveCurrentRef.current();
        return;
      }
      if (ev.key === "Escape") {
        if (importDialog.open) { if (!importDialog.busy) setImportDialog((d) => ({ ...d, open: false })); return; }
        if (batchExportOpen) { setBatchExportOpen(false); return; }
        if (audioExportOpen) { setAudioExportOpen(false); return; }
        if (toolchainOpen) { setToolchainOpen(false); return; }
        if (exportCenter.open) {
          if (!(exporting || pdfBusy || videoBusy || pubBusy)) setExportCenter((c) => ({ ...c, open: false }));
          return;
        }
        if (wsPopOpen || editMenuOpen || presentMenuOpen || moreMenuOpen || pagePopOpen) { closeAllMenus(); return; }
        if (sidePanel) { setSidePanel(""); return; }
      }
      if (presentingRef.current) return;
      if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        if (ev.defaultPrevented) return;
        const t = ev.target as HTMLElement | null;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
        if (importDialog.open || exportCenter.open || toolchainOpen || batchExportOpen || audioExportOpen) return;
        if (!slideCountRef.current) return;
        if (ev.key === "ArrowLeft") setSlideIndex(Math.max(0, slideIndexRef.current - 1));
        else setSlideIndex(Math.min(slideCountRef.current - 1, slideIndexRef.current + 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [importDialog.open, importDialog.busy, toolchainOpen, exportCenter.open, exporting, pdfBusy, videoBusy, pubBusy, wsPopOpen, editMenuOpen, presentMenuOpen, moreMenuOpen, pagePopOpen, sidePanel, batchExportOpen, audioExportOpen]);
  useEffect(() => () => { esRef.current?.close(); esRef.current = null; }, []);
  useEffect(() => () => { splitDragCleanupRef.current?.(); }, []);

  /** Refresh the current deck after element edits, keeping the current page. */
  async function reloadDeckKeepIndex(targetIndex?: number) {
    const p = deckPath || lazyRef.current?.path || "";
    if (!p) return;
    const wanted = Number.isInteger(targetIndex) ? Number(targetIndex) : current;
    if (lazyRef.current && lazyRef.current.path === p) {
      try {
        const mr = await fetch(apiUrl(API + "/deck/manifest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: p }) });
        const md = await mr.json().catch(() => null);
        if (md && md.ok && Number(md.slideCount) > 0) {
          const lz: LazyDeckState = { path: p, manifest: md, prefix: "", suffix: "", shellReady: false, pages: new Map() };
          lazyFetchingRef.current.clear();
          lazyRef.current = lz;
          setLazy(lz);
          setLazyVer((v) => v + 1);
          const idx = Math.max(0, Math.min(wanted, Number(md.slideCount) - 1));
          setSlideIndex(idx);
          slideIndexRef.current = idx;
          setSlideSrc(null);
          applyManifestNarrations(md);
          await ensureSlides(idx, 3);
          if (idx > 0) void ensureSlides(idx - 1, 1);
          return;
        }
      } catch { /* fall through to full read */ }
    }
    try {
      const full = await readFullHtmlFromServer(p);
      setHtml(full);
      setDirty(false);
      setSlideIndex(Math.max(0, Math.min(wanted, slideCountRef.current - 1)));
    } catch { /* ignore */ }
  }

  /** Rename a deck file (moves its hash asset dir and rewrites internal references). */
  async function renameDeckFromLib(d: any) {
    const oldName = String(d?.name || "");
    const next = await uiPrompt({ message: "新的文件名（可省略 .ppt.html）", value: oldName.replace(/\.ppt\.html$/i, "") });
    if (!next || !next.trim()) return;
    try {
      const r = await fetch(apiUrl(API + "/deck/rename"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: String(d.path || ""), name: next.trim() }) });
      const data = await r.json().catch(() => null);
      if (!data || !data.ok) throw new Error((data && data.error) || `HTTP ${r.status}`);
      await refreshLibrary();
      if (deckPath && deckPath === String(d.path || "")) await loadDeck(String(data.path));
    } catch (e) {
      setLibMsg("重命名失败：" + ((e as Error).message || e));
    }
  }

  async function loadDeck(p: string, opts?: { index?: number }) {
    setError("");
    try {
      // Lazy path: fetch a lightweight manifest, then only the current page window.
      const mr = await fetch(apiUrl(API + "/deck/manifest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: p }) });
      const md = await mr.json().catch(() => null);
      if (md && md.ok && Number(md.slideCount) > 0) {
        const lz: LazyDeckState = { path: String(md.path || p), manifest: md, prefix: "", suffix: "", shellReady: false, pages: new Map() };
        const startIdx = Math.max(0, Math.min(Number(opts?.index) || 0, Number(md.slideCount) - 1));
        lazyFetchingRef.current.clear();
        lazyRef.current = lz;
        setLazy(lz);
        setLazyVer((v) => v + 1);
        setHtml("");
        setDeckPath(lz.path);
        setSlideIndex(startIdx);
        slideIndexRef.current = startIdx;
        setDirty(false);
        setStale(false);
        applyManifestNarrations(md);
        setMobileTab("preview");
        await ensureSlides(startIdx, 3);
        if (startIdx > 0) void ensureSlides(startIdx - 1, 1);
        if (lazyRef.current && lazyRef.current.pages.size === 0) {
          // the page chunk API failed: fall back to the full read path below
          lazyRef.current = null;
          lazyFetchingRef.current.clear();
          setLazy(null);
        } else {
          void watchDeck(lz.path);
          return;
        }
      }
      // Fallback: small/legacy deck (no .slide manifest) - read full HTML as before.
      lazyRef.current = null;
      lazyFetchingRef.current.clear();
      setLazy(null);
      const r = await fetch(apiUrl(API + "/deck/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: p }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      setNarration(null);
      narrationsRef.current = parseNarrationsFromHtml(d.html);
      setNarrations(narrationsRef.current);
      setHtml(d.html);
      setDeckPath(d.path);
      setSlideIndex(opts?.index !== undefined ? Math.max(0, Math.min(Number(opts.index) || 0, Math.max(0, countSlides(d.html) - 1))) : 0);
      setDirty(false);
      setStale(false);
      setMobileTab("preview");
      void watchDeck(d.path);
    } catch (e) {
      setError("打开失败：" + ((e as Error).message || e));
    }
  }

  useEffect(() => { if (filePath) loadDeck(filePath); }, [filePath]);
  useEffect(() => {
    if (exportCenter.open && !playerLibOpen) void loadPlayers();
    else if (playerLibOpen && !playerLibLoaded) void loadPlayers(undefined, false);
  }, [exportCenter.open, playerLibOpen]);
  useEffect(() => {
    if (!playerLibLoaded) void loadPlayers(undefined, false);
  }, [playerLibLoaded]);
  useEffect(() => {
    if (playerLibLoaded && !presentPlayerChoices.some((p) => p.id === presentPlayerId)) patchPresentPlayer("classic");
  }, [playerLibLoaded, playerLib, presentPlayerId]);
  useEffect(() => {
    if (!presenting) { setPresentElapsed(0); return; }
    const t0 = Date.now();
    setPresentElapsed(0);
    const timer = setInterval(() => setPresentElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [presenting]);
  useEffect(() => {
    if (!presenting || !presentHudAutoHide) return;
    let timer: any = null;
    const wake = () => {
      setChromeHidden(false);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { if (!showNotes) setChromeHidden(true); }, 3200);
    };
    window.addEventListener("mousemove", wake, { passive: true });
    window.addEventListener("touchstart", wake, { passive: true });
    window.addEventListener("keydown", wake);
    wake();
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("mousemove", wake);
      window.removeEventListener("touchstart", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [presenting, presentHudAutoHide, showNotes]);

  // ---------- workspace / deck library ----------
  async function loadWorkspaces() {
    try {
      const r = await fetch(apiUrl(API + "/workspaces/list"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ current: cwd }) });
      const d = await r.json().catch(() => null);
      const dirs: string[] = (d && d.dirs) || (cwd ? [cwd] : []);
      setWorkspaces(dirs);
      setWsDir((cur) => cur || dirs[0] || "");
    } catch { /* no library */ }
  }

  async function refreshLibrary(dir?: string) {
    const target = dir || wsDir;
    if (!target) return;
    setLibBusy(true);
    try {
      const r = await fetch(apiUrl(API + "/library"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir: target }) });
      const d = await r.json().catch(() => null);
      if (d && d.ok) setDecks(d.decks || []);
      else setLibMsg((d && d.error) || `HTTP ${r.status}`);
    } finally {
      setLibBusy(false);
    }
  }

  async function addWorkspace() {
    const dir = wsPath.trim();
    if (!dir) return;
    const r = await fetch(apiUrl(API + "/workspaces"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir }) });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) { setLibMsg((d && d.error) || "添加失败"); return; }
    setWorkspaces(d.dirs || []);
    setWsDir(dir);
    setWsAdding(false);
    setWsPath("");
    setLibMsg("");
  }

  useEffect(() => {
    void loadWorkspaces();
    fetch(apiUrl(API + "/capabilities")).then((r) => r.json()).then(setCaps).catch(() => setCaps(null));
  }, [cwd]);

  useEffect(() => { if (wsDir) void refreshLibrary(wsDir); }, [wsDir]);

  const filteredDecks = useMemo(() => decks.filter((d) => {
    const q = libSearch.trim().toLowerCase();
    if (q && !String(d.name).toLowerCase().includes(q) && !String(d.path).toLowerCase().includes(q)) return false;
    if (libFilter === "narration" && !d.narration) return false;
    if (libFilter === "audio" && !d.audio) return false;
    return true;
  }), [decks, libSearch, libFilter]);

  const newEn = newLang === "en";
  const tx = NEW_DLG[newLang];
  const tplName = (t: TemplateMeta) => newEn ? (t.nameEn || t.name) : t.name;
  const tplSubName = (t: TemplateMeta) => newEn ? t.name : (t.nameEn || t.id);
  const tplDesc = (t: TemplateMeta) => newEn ? (t.descriptionEn || t.description || "") : (t.description || "");
  const tplTags = (t: TemplateMeta) => newEn ? (t.tagsEn || t.tags || []) : (t.tags || []);
  function changeNewLang(lang: "zh" | "en") {
    setNewLang(lang);
    setTplTag("");
    try { localStorage.setItem("aiti-ppt:new-lang", lang); } catch { /* storage unavailable */ }
  }
  const templateTags = useMemo(() => {
    const s = new Set<string>();
    for (const t of tplCatalog.templates) for (const tag of (newEn ? (t.tagsEn || t.tags || []) : (t.tags || []))) s.add(tag);
    return Array.from(s);
  }, [tplCatalog.templates, newEn]);
  const filteredTemplates = useMemo(() => {
    const q = tplQuery.trim().toLowerCase();
    const tag = tplTag;
    return tplCatalog.templates.filter((t) => {
      const tags = newEn ? (t.tagsEn || t.tags || []) : (t.tags || []);
      if (tag && !tags.includes(tag)) return false;
      if (!q) return true;
      return [t.id, t.name, t.nameEn || "", t.description || "", t.descriptionEn || "", ...(t.tags || []), ...(t.tagsEn || [])].join(" ").toLowerCase().includes(q);
    });
  }, [tplCatalog.templates, tplQuery, tplTag, newEn]);

  async function loadTemplates(refresh = false) {
    setTplCatalog((prev) => ({ ...prev, loading: true, error: "" }));
    try {
      const r = await fetch(apiUrl(API + "/templates" + (refresh ? "?refresh=1" : "")));
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      setTplCatalog({ loading: false, error: "", templates: Array.isArray(d.templates) ? d.templates : [], source: d.source });
    } catch (e) {
      setTplCatalog((prev) => ({ ...prev, loading: false, error: (e as Error)?.message || String(e) }));
    }
  }

  function openNewDialog() {
    setNewOpen(true);
    setNewMsg("");
    if (!tplCatalog.templates.length && !tplCatalog.loading) void loadTemplates(false);
  }

  function pptSkillRefs(): string {
    const skill = status?.skill?.dir || "";
    if (skill) return `@${skill}/SKILL.md @${skill}/references/conversion-whitelist.md`;
    return newEn
      ? "skills/ppt-deck/SKILL.md (conversion whitelist: references/conversion-whitelist.md)"
      : "skills/ppt-deck/SKILL.md（转换白名单见 references/conversion-whitelist.md）";
  }

  async function createNewDeck() {
    const dir = wsDir || cwd;
    const prompt = newPrompt.trim();
    const name = newName.trim();
    const lang = newLang;
    const t = NEW_DLG[lang];
    const en = lang === "en";
    if (!dir) { setNewMsg(t.noWs); return; }
    if (!newTplId && !prompt) { setNewMsg(t.needInput); return; }
    setNewBusy(true);
    setNewMsg("");
    try {
      let targetPath = "";
      let tplInfo: any = null;
      if (newTplId) {
        const r = await fetch(apiUrl(API + "/templates/create"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ templateId: newTplId, cwd: dir, name: name || undefined, lang }),
        });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok) throw new Error((d && d.error) || `create failed (HTTP ${r.status})`);
        targetPath = String(d.path);
        tplInfo = d;
      } else {
        const r = await fetch(apiUrl(API + "/deck"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ html: en ? BLANK_DECK_HTML_EN : BLANK_DECK_HTML, cwd: dir, name: name || undefined }),
        });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok) throw new Error((d && d.error) || `create failed (HTTP ${r.status})`);
        targetPath = String(d.path);
      }
      await loadDeck(targetPath);
      try { await refreshLibrary(); } catch { /* library refresh is best effort */ }
      if (prompt) {
        let message: string;
        if (en) {
          const tplLabel = tplInfo ? (tplInfo.template?.nameEn || tplInfo.template?.name || newTplId) : "";
          const modeLine = tplInfo ? `from template "${tplLabel}"` : "from a blank deck";
          const templateRefs = tplInfo
            ? `Template source (read-only reference, do not edit): @${tplInfo.htmlPath}\nTemplate design guide (must follow): @${tplInfo.designPath}\n`
            : "";
          message = `[aiti-ppt] New deck (${modeLine})\nProject file (edit and save in place): @${targetPath}\n${templateRefs}Toolkit rules: ${pptSkillRefs()}\nUser request: ${prompt}\n\nGenerate the complete presentation: ${tplInfo ? "keep the template's palette, type hierarchy and layout language, replace placeholder copy and add or remove slides as needed; " : "follow the ppt-deck contract for a 16:9 HTML deck; "}one idea per slide, and run validate/preview when useful. Edit only the project file and reply done when finished.`;
        } else {
          const modeLine = tplInfo ? `基于模板「${tplInfo.template?.name || tplInfo.name || newTplId}」创建` : "从空白创建";
          const templateRefs = tplInfo
            ? `模板源文件（只读参考，不要改）：@${tplInfo.htmlPath}\n模板设计规范（必须遵守）：@${tplInfo.designPath}\n`
            : "";
          message = `[aiti-ppt] 新建演示（${modeLine}）\n项目文件（请直接编辑并保存）：@${targetPath}\n${templateRefs}工具链规范：${pptSkillRefs()}\n用户要求：${prompt}\n\n请生成完整演示：${tplInfo ? "保持模板的配色、字体层级与版式语言，替换占位内容并按需要增减页面；" : "按 ppt-deck 规范编写 16:9 HTML 演示；"}每页一个重点，完成后可运行 validate/preview 自检。只编辑项目文件，完成后回复 done。`;
        }
        const sent = sendChatMessage(message, "followUp");
        if (!sent) {
          setNewMsg(t.noChat);
          setNewBusy(false);
          return;
        }
        setBatchMsg(t.createdAI + targetPath);
      } else {
        setBatchMsg(t.createdTpl + targetPath);
      }
      setNewOpen(false);
      setNewPrompt("");
      setNewName("");
    } catch (e) {
      setNewMsg(t.createErr + ((e as Error)?.message || e));
    } finally {
      setNewBusy(false);
    }
  }

  /** Create a visible *.ppt.html in the workspace from raw HTML and open it. */
  async function createDeckFromHtml(content: string, name?: string) {
    const dir = wsDir || cwd;
    if (!dir) { setHtml(content); return; }
    const r = await fetch(apiUrl(API + "/deck"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html: content, cwd: dir, name }) });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
    await loadDeck(d.path);
    await refreshLibrary();
    return String(d.path);
  }

  async function exportAll() {
    const list = filteredDecks.map((d) => d.path);
    if (!list.length) return;
    setBatchMsg(`导出 ${list.length} 份…`);
    try {
      const r = await fetch(apiUrl(API + "/export-batch"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deckPaths: list, ...(panelSessionId ? { sessionId: panelSessionId } : {}) }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) {
        const ok = (d && d.results ? d.results.filter((x: any) => x.ok).length : 0);
        setBatchMsg(`批量导出失败（${ok}/${list.length} 成功）`);
        return;
      }
      setBatchMsg(`批量导出完成：${list.length} 份 → 各自目录下的 .pptx`);
      await refreshLibrary();
    } catch (e) {
      setBatchMsg("批量导出失败：" + ((e as Error).message || e));
    }
  }


  async function exportAllZip() {
    const list = filteredDecks.map((d) => d.path);
    if (!list.length) return;
    setBatchMsg("正在打包导出…");
    try {
      const r = await fetch(apiUrl(API + "/export-batch"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deckPaths: list, browser: true, ...(panelSessionId ? { sessionId: panelSessionId } : {}) }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) {
        const ok = (d && d.results ? d.results.filter((x: any) => x.ok).length : 0);
        setBatchMsg(`批量导出失败（${ok}/${list.length} 成功）`);
        pushToast("err", `批量导出失败（${ok}/${list.length} 成功）`);
        return;
      }
      if (d.downloadUrl) triggerBrowserDownload(String(d.downloadUrl), d.zip?.name || d.name);
      setBatchMsg(`批量导出完成：${list.length} 份`);
      pushToast("ok", `已打包 ${list.length} 份 PPTX 并开始下载`);
      await refreshLibrary();
    } catch (e) {
      setBatchMsg("批量导出失败：" + ((e as Error).message || e));
      pushToast("err", "批量导出失败：" + ((e as Error).message || e));
    }
  }

  async function saveNow() {
    setError("");
    try { await persistDeck(); } catch (e) { setError("保存失败：" + ((e as Error).message || e)); pushToast("err", "保存失败：" + ((e as Error).message || e)); }
  }

  function saveCurrent() {
    if (slideSrcRef.current?.dirty) { void saveSlideSrc(); return; }
    if (dirtyRef.current) { void saveNow(); return; }
    if (slideSrcRef.current) { void saveSlideSrc(); return; }
    void saveNow();
  }

  async function reloadDeck() {
    if (deckPath) await loadDeck(deckPath);
  }

  // ---------- narration editor ----------
  function openNarration() {
    const lz = lazyRef.current;
    if (lz) {
      const list = Array.isArray(lz.manifest.narrations) ? lz.manifest.narrations : [];
      narrationsRef.current = list;
      setNarrations(list);
      setNarration((n: any) => n || narrationModelFromElements(list, slideCount, lz.manifest.textBriefs || []));
    } else {
      const parsed = parseNarrationsFromHtml(html);
      narrationsRef.current = parsed;
      setNarrations(parsed);
      setNarration((n: any) => n || narrationModelFromHtml(html));
    }
    setSidePanel("narration");
    setNarrMsg("");
  }

  function patchNarr(i: number, patch: Record<string, unknown>) {
    setNarration((n: any) => (n ? { ...n, slides: n.slides.map((s: any, j: number) => (j === i ? { ...s, ...patch } : s)) } : n));
  }

  function stopNarrPreview() {
    try { narrPreviewRef.current?.pause(); } catch { /* ignore */ }
    narrPreviewRef.current = null;
  }

  async function playNarrBlob(blob: Blob): Promise<void> {
    stopNarrPreview();
    const url = URL.createObjectURL(blob);
    const a = new Audio(url);
    narrPreviewRef.current = a;
    const cleanup = () => {
      URL.revokeObjectURL(url);
      if (narrPreviewRef.current === a) narrPreviewRef.current = null;
    };
    a.onended = cleanup;
    a.onerror = cleanup;
    try { await a.play(); } catch { cleanup(); setNarrMsg("试听播放失败（浏览器可能拦截了自动播放）"); }
  }

  function ensureNarrationTarget(): Promise<string | null> {
    const lz = lazyRef.current;
    if (lz) return Promise.resolve(lz.path);
    // Full-edit mode: persist pending HTML edits first so recording ops never act on a stale file.
    return persistDeck();
  }

  async function fetchDeckAudioBlob(rel: string): Promise<Blob | null> {
    const target = await ensureNarrationTarget();
    if (!target || !rel) return null;
    try {
      const url = apiUrl(API + "/deck/file") + "?deckPath=" + encodeURIComponent(target) + "&rel=" + encodeURIComponent(rel);
      const r = await fetch(url);
      if (!r.ok) return null;
      return await r.blob();
    } catch { return null; }
  }

  async function refreshFullHtmlAfterWrite(target: string): Promise<void> {
    if (lazyRef.current) return;
    try {
      const full = await readFullHtmlFromServer(target);
      setHtml(full);
      setDirty(false);
      const parsed = parseNarrationsFromHtml(full);
      narrationsRef.current = parsed;
      setNarrations(parsed);
    } catch { /* ignore refresh failure */ }
  }

  async function saveNarration() {
    if (!narration) return;
    const norm = normalizeNarration(narration, slideCount);
    const lz = lazyRef.current;
    if (lz) {
      try {
        const r = await fetch(apiUrl(API + "/deck/narration"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: lz.path, narration: norm }),
        });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok) throw new Error((d && d.error) || `保存失败 (HTTP ${r.status})`);
        updateNarrationsState(d.narrations || lz.manifest.narrations || []);
        setNarrMsg("已写入文件（分页模式）");
      } catch (e) {
        setNarrMsg("保存失败：" + ((e as Error).message || e));
      }
      return;
    }
    const nextHtml = writeNarrationModelToHtml(html, norm);
    setHtml(nextHtml);
    const parsed = parseNarrationsFromHtml(nextHtml);
    narrationsRef.current = parsed;
    setNarrations(parsed);
    setDirty(true);
    setNarrMsg("已写入 HTML · 点底部「保存」写回文件");
  }

  async function aiOptimizeNarration(scope: "current" | "all") {
    if (narrAiBusy) return;
    const lz = lazyRef.current;
    const base = narration || (lz
      ? narrationModelFromElements(lz.manifest.narrations || [], lz.manifest.slideCount, lz.manifest.textBriefs || [])
      : narrationModelFromHtml(html));
    const indices = scope === "current" ? [current] : base.slides.map((_: unknown, i: number) => i);
    const slides = lz ? await lazyBriefsForAi(indices, base) : narrationBriefsForAi(html, indices, base);
    if (!slides.length) { setNarrMsg("没有可优化的页面"); return; }
    setNarrAiBusy(true);
    setNarrMsg(scope === "current" ? `AI 正在优化第 ${current + 1} 页解说词…` : `AI 正在优化全部 ${slides.length} 页解说词…`);
    try {
      const r = await fetch(apiUrl(API + "/narration/ai"), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slides }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const byIndex = new Map<number, string>();
      for (const item of d.slides || []) {
        const idx = Number(item?.index) - 1;
        const text = typeof item?.text === "string" ? item.text.trim() : "";
        if (Number.isInteger(idx) && idx >= 0 && text) byIndex.set(idx, text);
      }
      if (!byIndex.size) throw new Error("AI 没有返回可用解说词");
      setNarration({ ...base, slides: base.slides.map((s: any, i: number) => byIndex.has(i) ? { ...s, text: byIndex.get(i) } : s) });
      setNarrMsg(`AI 已优化 ${byIndex.size} 页（${d.model || d.provider || "AI"}）· 点「保存解说词」写回文件`);
    } catch (e) {
      setNarrMsg("AI 优化失败：" + ((e as Error).message || e));
    } finally {
      setNarrAiBusy(false);
    }
  }

  function pickRecorderMime(): string {
    if (typeof MediaRecorder === "undefined") return "";
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
    for (const m of candidates) {
      try { if (MediaRecorder.isTypeSupported(m)) return m; } catch { /* ignore */ }
    }
    return "";
  }

  async function attachRecordingBlob(i: number, blob: Blob, source: "record" | "upload", durationMs: number, mime: string, name?: string): Promise<string | null> {
    setRecBusy(true);
    setNarrMsg("");
    try {
      const target = await ensureNarrationTarget();
      if (!target) throw new Error("需要工作区才能保存音频文件");
      const base64 = await blobToBase64(blob);
      const r = await fetch(apiUrl(API + "/deck/recording"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: target, op: "attach", index: i, base64,
          mime: mime || blob.type || "audio/webm",
          ...(name ? { name } : {}),
          durationMs: Math.round(durationMs) || 0,
          source,
        }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      updateNarrationsState(d.narrations || []);
      await refreshFullHtmlAfterWrite(target);
      return String(d.rel || "");
    } catch (e) {
      setNarrMsg((source === "record" ? "录音保存失败：" : "音频附加失败：") + ((e as Error).message || e));
      return null;
    } finally {
      setRecBusy(false);
    }
  }

  async function startRecording() {
    if (recState === "recording") return;
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setNarrMsg("当前浏览器/环境不支持录音（需要 HTTPS 或 localhost）；可用「附加音频」");
      return;
    }
    if (!window.isSecureContext && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
      setNarrMsg("当前页面不是安全上下文（HTTPS/localhost），无法访问麦克风；可用「附加音频」");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickRecorderMime();
      let rec: MediaRecorder;
      try { rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
      catch { rec = new MediaRecorder(stream); }
      recChunksRef.current = [];
      recIndexRef.current = current;
      rec.ondataavailable = (ev: any) => { if (ev.data && ev.data.size) recChunksRef.current.push(ev.data); };
      rec.onstop = () => {
        const runtimeMime = rec.mimeType || mime || "audio/webm";
        const blob = new Blob(recChunksRef.current, { type: runtimeMime });
        recChunksRef.current = [];
        try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
        recStreamRef.current = null;
        recorderRef.current = null;
        const elapsed = Date.now() - recStartRef.current;
        if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null; }
        setRecElapsedMs(elapsed);
        setRecState("idle");
        const idx = recIndexRef.current;
        if (blob.size > 0) {
          void attachRecordingBlob(idx, blob, "record", elapsed, runtimeMime).then((rel) => {
            if (rel) setNarrMsg(`录音已保存（${(elapsed / 1000).toFixed(1)}s）`);
          });
        } else {
          setNarrMsg("录音为空，未保存");
        }
      };
      recorderRef.current = rec;
      recStreamRef.current = stream;
      rec.start();
      recStartRef.current = Date.now();
      setRecElapsedMs(0);
      setRecState("recording");
      setNarrMsg("录音中… 再点「停止」保存");
      recTimerRef.current = setInterval(() => setRecElapsedMs(Date.now() - recStartRef.current), 200);
    } catch (e) {
      const name = (e as any)?.name || "";
      setNarrMsg(name === "NotAllowedError"
        ? "麦克风权限被拒绝；请在浏览器允许麦克风后重试，或使用「附加音频」"
        : `无法开始录音：${(e as Error)?.message || e}`);
    }
  }

  function stopRecording() {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try { rec.stop(); } catch { /* ignore */ }
    }
  }

  async function clearRecording() {
    if (recBusy) return;
    const rec = narrationsRef.current[current];
    if (!rec) { setNarrMsg("当前页没有录音可清除"); return; }
    setRecBusy(true);
    setNarrMsg("");
    try {
      const target = await ensureNarrationTarget();
      if (!target) throw new Error("需要文件才能修改录音来源");
      const r = await fetch(apiUrl(API + "/deck/recording"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: target, op: "use-tts", index: current }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      updateNarrationsState(d.narrations || []);
      await refreshFullHtmlAfterWrite(target);
      setNarrMsg("已恢复为 TTS 自动生成（旧录音已移入回收站）");
    } catch (e) {
      setNarrMsg("清除失败：" + ((e as Error).message || e));
    } finally {
      setRecBusy(false);
    }
  }

  async function previewTts(): Promise<Blob | null> {
    const text = stripPausesClient(narration?.slides?.[current]?.text || "");
    if (!text) { setNarrMsg("当前页没有解说词，无法生成 TTS"); return null; }
    const target = await ensureNarrationTarget();
    const vs = voiceSettingsRef.current;
    const engine = vs.engine === "edge" || vs.engine === "local" ? vs.engine : "auto";
    const payload: Record<string, unknown> = { text, engine, ...(target ? { deckPath: target } : {}) };
    if (vs.rate) payload.rate = vs.rate;
    if (engine !== "local" && vs.edgeVoice) payload.voice = vs.edgeVoice;
    if (engine !== "edge") {
      if (vs.localVoice) payload.localVoice = vs.localVoice;
      if (vs.localProvider) payload.provider = vs.localProvider;
    }
    const r = await fetch(apiUrl(API + "/tts"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    if (!r.ok) {
      const d = await r.json().catch(() => null);
      throw new Error((d && d.error) || `HTTP ${r.status}`);
    }
    const rel = r.headers.get("x-tts-rel") || "";
    if (rel) setNarrMsg(`TTS 已生成并缓存：${rel}`);
    return await r.blob();
  }

  async function previewNarration() {
    const rec = narrationsRef.current[current];
    try {
      if (rec?.src) {
        const blob = await fetchDeckAudioBlob(rec.src);
        if (!blob) throw new Error("找不到音频文件");
        await playNarrBlob(blob);
        setNarrMsg(`试听：第 ${current + 1} 页（${rec.source === "record" ? "用户录制" : rec.source === "upload" ? "附加音频" : "TTS 音频"}）`);
        return;
      }
      setNarrMsg("正在生成 TTS…");
      const blob = await previewTts();
      if (blob) await playNarrBlob(blob);
    } catch (e) {
      setNarrMsg("试听失败：" + ((e as Error).message || e));
    }
  }

  function deckStemName(): string {
    const p = lazyRef.current?.path || deckPath || "deck";
    const base = String(p).split(/[\\/]/).pop() || "deck";
    return base.replace(/\.ppt\.html$/i, "").replace(/\.[^.]+$/, "") || "deck";
  }

  async function exportNarrationAudio(dest: "download" | "server" = "download") {
    const rec = narrationsRef.current[current];
    try {
      const target = await ensureNarrationTarget();
      if (!target) throw new Error("需要工作区才能导出音频");
      let outDir = "";
      if (dest === "server") {
        const picked = await uiPrompt({ message: "服务端目录（绝对路径；音频将保存到该目录）", value: effectiveExportDir() });
        if (picked == null) return;
        outDir = String(picked).trim();
        if (!outDir) throw new Error("请填写服务端目录");
      }
      const vs = voiceSettingsRef.current;
      const text = String(narration?.slides?.[current]?.text || "");
      const r = await fetch(apiUrl(API + "/deck/audio-export"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deckPath: target, index: current,
          ...(rec?.src ? { src: rec.src } : { text, tts: { engine: vs.engine, voice: vs.edgeVoice, localVoice: vs.localVoice, provider: vs.localProvider, rate: vs.rate } }),
          ...(dest === "server" ? { outDir } : {}),
        }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      if (dest === "server") {
        const savedPath = String(d.path || "");
        setNarrMsg(`已保存第 ${current + 1} 页音频：${savedPath}`);
        pushToast("ok", `第 ${current + 1} 页音频已保存到 ${savedPath}`, [{ label: "打开目录", onClick: () => openFolderInApp(dirnameOfPath(savedPath)) }]);
      } else {
        if (d.downloadUrl) triggerBrowserDownload(String(d.downloadUrl), String(d.name || `${deckStemName()}-slide-${current + 1}.mp3`));
        setNarrMsg(`已导出第 ${current + 1} 页音频`);
        pushToast("ok", `第 ${current + 1} 页音频已开始下载`);
      }
    } catch (e) {
      setNarrMsg("导出失败：" + ((e as Error).message || e));
      pushToast("err", "音频导出失败：" + ((e as Error).message || e));
    }
  }

  async function attachAudioFromServer(i: number) {
    if (recBusy) return;
    const addr = await uiPrompt({ message: "服务端音频地址（服务器上的绝对路径或 http(s) URL）", value: "" });
    const v = String(addr || "").trim();
    if (!v) return;
    setRecBusy(true);
    setNarrMsg("");
    try {
      const target = await ensureNarrationTarget();
      if (!target) throw new Error("需要工作区才能保存音频文件");
      const isUrl = /^https?:\/\//i.test(v);
      const r = await fetch(apiUrl(API + "/deck/recording"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: target, op: "attach", index: i, source: "upload", ...(isUrl ? { sourceUrl: v } : { sourcePath: v }) }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      updateNarrationsState(d.narrations || []);
      await refreshFullHtmlAfterWrite(target);
      const rel = String(d.rel || "");
      if (rel) setAsrAsk({ index: i, rel });
      setNarrMsg(`已从服务端附加音频：${rel}`);
      pushToast("ok", `第 ${i + 1} 页音频已从服务端附加`);
    } catch (e) {
      const msg = "音频附加失败：" + ((e as Error).message || e);
      setNarrMsg(msg);
      pushToast("err", msg);
    } finally {
      setRecBusy(false);
    }
  }

  async function uploadAudio(i: number, file: File) {
    if (recBusy) return;
    setNarrMsg("");
    const durationMs = await probeBlobDurationMs(file);
    const rel = await attachRecordingBlob(i, file, "upload", durationMs, file.type, file.name);
    if (rel) {
      setAsrAsk({ index: i, rel });
      setNarrMsg(`已附加音频：${rel}（${(durationMs / 1000).toFixed(1)}s）`);
    }
  }

  async function runAsr() {
    const target = lazyRef.current?.path || deckPath;
    if (!asrAsk || !target) return;
    setAsrBusy(true);
    try {
      const r = await fetch(apiUrl(API + "/asr"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ deckPath: target, rel: asrAsk.rel }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const text = String(d.text || "").trim();
      const cur = narration?.slides?.[asrAsk.index] || {};
      patchNarr(asrAsk.index, { subtitle: text, ...(cur.text ? {} : { text }) });
      setNarrMsg(`ASR 完成（${d.label || d.provider || "asr"}）：${text.slice(0, 80)}`);
      setAsrAsk(null);
    } catch (e) {
      setNarrMsg("ASR 失败：" + ((e as Error).message || e));
    } finally {
      setAsrBusy(false);
    }
  }

  // ---------- auto presentation ----------
  async function fetchAudioUrl(rel: string): Promise<string | null> {
    const target = lazyRef.current?.path || deckPath;
    if (!target || !rel) return null;
    try {
      const url = apiUrl(API + "/deck/file") + "?deckPath=" + encodeURIComponent(target) + "&rel=" + encodeURIComponent(rel);
      const r = await fetch(url);
      if (!r.ok) return null;
      return URL.createObjectURL(await r.blob());
    } catch {
      return null;
    }
  }

  /** Split narration text into short subtitle captions (sentence boundaries; split long ones on commas). */
  function splitCaption(text: string): string[] {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    const sentences = clean.match(/[^。！？!?；;|]+[。！？!?；;|]*/g) || [clean];
    const out: string[] = [];
    for (const raw of sentences) {
      const s = raw.trim();
      if (!s) continue;
      if (s.length <= 42) { out.push(s); continue; }
      const pieces = s.match(/[^，,、：:]+[，,、：:]*/g) || [s];
      let buf = "";
      for (const piece of pieces) {
        if (buf && (buf + piece).trim().length > 42) { out.push(buf.trim()); buf = piece; }
        else buf += piece;
      }
      if (buf.trim()) out.push(buf.trim());
    }
    return out.length ? out : [clean];
  }

  /** Play one audio clip while advancing subtitle captions proportionally to its duration. */
  function playUrl(url: string, caption = "", token = 0, ttsEngine = ""): Promise<void> {
    return new Promise((resolve) => {
      if (token && token !== autoTokenRef.current) { resolve(); return; }
      const a = new Audio(url);
      const vs = voiceSettingsRef.current;
      a.volume = vs.volume;
      // Local TTS caches natural-speed audio; apply the chosen speech rate at playback time.
      if (ttsEngine === "local") {
        try { a.playbackRate = rateMultiplier(vs.rate); a.preservesPitch = true; } catch { /* ignore */ }
      }
      audioRef.current = a;
      const chunks = splitCaption(caption);
      let shown = -2;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (playResolveRef.current === finish) playResolveRef.current = null;
        if (audioRef.current === a) audioRef.current = null;
        resolve();
      };
      playResolveRef.current = finish;
      const showAt = (t: number, dur: number) => {
        if (!chunks.length) return;
        if (token && token !== autoTokenRef.current) return;
        const total = chunks.reduce((n, c) => n + c.length, 0) || 1;
        const frac = dur > 0 ? Math.max(0, Math.min(0.999, t / dur)) : 0;
        let acc = 0;
        let want = chunks.length - 1;
        for (let i = 0; i < chunks.length; i++) {
          acc += chunks[i].length / total;
          if (frac < acc) { want = i; break; }
        }
        if (want !== shown) { shown = want; showCaption(chunks[want] || ""); }
      };
      if (chunks.length) { shown = 0; showCaption(chunks[0]); }
      a.onloadedmetadata = () => showAt(0, a.duration);
      a.ontimeupdate = () => showAt(a.currentTime, a.duration);
      a.onended = () => { if (!token || token === autoTokenRef.current) setPresentSubtitle(""); finish(); };
      a.onerror = () => finish();
      a.play().catch(() => finish());
    });
  }

  /** Speak one caption-sized chunk with browser Web Speech and resolve when it ends. */
  function speakBrowserChunk(text: string, token: number): Promise<void> {
    return new Promise((resolve) => {
      if (typeof speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") {
        setTimeout(resolve, Math.max(800, text.length * 180));
        return;
      }
      const s = voiceSettingsRef.current;
      const u = new SpeechSynthesisUtterance(text);
      u.rate = rateMultiplier(s.rate);
      u.volume = s.volume;
      try {
        const v = speechSynthesis.getVoices().find((x) => x.name === s.browserVoice || x.voiceURI === s.browserVoice);
        if (v) u.voice = v;
      } catch { /* ignore */ }
      let done = false;
      let timer: any = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (speechResolveRef.current === finish) speechResolveRef.current = null;
        resolve();
      };
      speechResolveRef.current = finish;
      u.onend = finish;
      u.onerror = finish;
      timer = setTimeout(finish, Math.max(5000, Math.round((text.length * 360) / Math.max(0.5, rateMultiplier(s.rate))) + 4000));
      try { speechSynthesis.speak(u); } catch { finish(); }
    });
  }

  async function speakBrowserText(text: string, token: number): Promise<void> {
    for (const seg of segmentText(text)) {
      if (token !== autoTokenRef.current) return;
      if (seg.pause) { setPresentSubtitle(""); await new Promise((r) => setTimeout(r, seg.pause)); continue; }
      for (const chunk of splitCaption(seg.text || "")) {
        if (token !== autoTokenRef.current) return;
        showCaption(chunk);
        await speakBrowserChunk(chunk, token);
        if (token !== autoTokenRef.current) return;
      }
    }
    if (token === autoTokenRef.current) setPresentSubtitle("");
  }

  async function speakText(text: string, token: number): Promise<void> {
    if (voiceSettingsRef.current.engine === "browser") {
      await speakBrowserText(text, token);
      return;
    }
    for (const seg of segmentText(text)) {
      if (token !== autoTokenRef.current) return;
      if (seg.pause) { setPresentSubtitle(""); await new Promise((r) => setTimeout(r, seg.pause)); continue; }
      const t = (seg.text || "").trim();
      if (!t) continue;
      const chunks = splitCaption(t);
      const vs = voiceSettingsRef.current;
      // Show the first caption right away; TTS synthesis can take a couple of seconds.
      if (chunks.length) showCaption(chunks[0]);
      let objectUrl = "";
      const ctrl = new AbortController();
      try { ttsAbortRef.current?.abort(); } catch { /* ignore */ }
      ttsAbortRef.current = ctrl;
      try {
        const engine = vs.engine === "edge" || vs.engine === "local" ? vs.engine : "auto";
        const payload: Record<string, unknown> = { text: t, engine };
        if (vs.rate) payload.rate = vs.rate;
        if (engine !== "local" && vs.edgeVoice) payload.voice = vs.edgeVoice;
        if (engine !== "edge") {
          if (vs.localVoice) payload.localVoice = vs.localVoice;
          if (vs.localProvider) payload.provider = vs.localProvider;
        }
        const r = await fetch(apiUrl(API + "/tts"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(payload), signal: ctrl.signal,
        });
        if (token !== autoTokenRef.current) return;
        if (r.ok) {
          const blob = await r.blob();
          if (token !== autoTokenRef.current) return;
          objectUrl = URL.createObjectURL(blob);
          const actualEngine = String(r.headers.get("x-tts-engine") || (engine === "auto" ? "edge" : engine));
          await playUrl(objectUrl, t, token, actualEngine);
          if (token !== autoTokenRef.current) return;
          continue;
        }
      } catch {
        // Aborted by a slide switch / stop: drop this segment silently.
        if (token !== autoTokenRef.current) return;
      } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        if (ttsAbortRef.current === ctrl) ttsAbortRef.current = null;
      }
      if (token !== autoTokenRef.current) return;
      // Server engine unavailable -> browser Web Speech fallback, spoken caption by caption.
      for (const chunk of chunks) {
        if (token !== autoTokenRef.current) return;
        showCaption(chunk);
        await speakBrowserChunk(chunk, token);
        if (token !== autoTokenRef.current) return;
      }
      if (token === autoTokenRef.current) setPresentSubtitle("");
    }
  }

  /** Cancel whatever the auto presenter is speaking/synthesizing right now. */
  function stopSpeech() {
    autoTokenRef.current++;
    setPresentSubtitle("");
    try { ttsAbortRef.current?.abort(); } catch { /* ignore */ }
    ttsAbortRef.current = null;
    const finish = playResolveRef.current;
    playResolveRef.current = null;
    const speechFinish = speechResolveRef.current;
    speechResolveRef.current = null;
    try { audioRef.current?.pause(); } catch { /* ignore */ }
    audioRef.current = null;
    try { speechSynthesis?.cancel(); } catch { /* ignore */ }
    if (speechFinish) speechFinish();
    if (finish) finish();
  }

  /** Show a subtitle chunk only while auto voice + subtitles are both enabled. */
  function showCaption(text: string) {
    const s = voiceSettingsRef.current;
    if (s.enabled && s.subtitles) setPresentSubtitle(text);
    else setPresentSubtitle("");
  }

  function patchVoiceSettings(patch: Partial<VoiceSettings>) {
    const cur = voiceSettingsRef.current;
    const next: VoiceSettings = { ...cur, ...patch };
    if (typeof next.volume === "number" && Number.isFinite(next.volume)) {
      next.volume = Math.max(0, Math.min(1, Math.round(next.volume * 100) / 100));
    }
    if (!["auto", "edge", "local", "browser"].includes(next.engine)) next.engine = DEFAULT_VOICE_SETTINGS.engine;
    if (typeof next.edgeVoice !== "string" || !next.edgeVoice.trim()) next.edgeVoice = DEFAULT_VOICE_SETTINGS.edgeVoice;
    if (typeof next.localProvider !== "string" || !next.localProvider.trim()) next.localProvider = DEFAULT_VOICE_SETTINGS.localProvider;
    if (typeof next.localVoice !== "string") next.localVoice = "";
    if (typeof next.browserVoice !== "string") next.browserVoice = "";
    if (typeof next.rate !== "string" || !/^[-+]?\d+(?:\.\d+)?%$/.test(next.rate)) next.rate = DEFAULT_VOICE_SETTINGS.rate;
    if (cur.engine !== next.engine) stopVoicePreview();
    voiceSettingsRef.current = next;
    setVoiceSettings(next);
    try { localStorage.setItem(VOICE_SETTINGS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    if (audioRef.current) { try { audioRef.current.volume = next.volume; } catch { /* ignore */ } }
    if (!next.subtitles) setPresentSubtitle("");
    if (cur.enabled !== next.enabled) {
      stopVoicePreview();
      if (autoPlayingRef.current) {
        // Toggling voice mid-show takes effect immediately: cancel the current speech
        // (TTS request / audio / browser TTS) and restart this slide in the new mode.
        const idx = presentIndexRef.current;
        stopSpeech();
        const n = narration || resolveNarrationModel();
        setNarration(n);
        const token = ++autoTokenRef.current;
        setAutoPlay(true);
        autoPlayingRef.current = true;
        void autoRun(idx, token, n);
      }
    }
  }

  function stopVoicePreview() {
    try { voicePreviewRef.current?.pause(); } catch { /* ignore */ }
    voicePreviewRef.current = null;
    if (voicePreviewBrowserRef.current) {
      voicePreviewBrowserRef.current = false;
      try { speechSynthesis?.cancel(); } catch { /* ignore */ }
    }
  }

  function stopLocalProgress() {
    try { localEsRef.current?.close(); } catch { /* ignore */ }
    localEsRef.current = null;
  }

  function closeVoiceSettings() {
    stopVoicePreview();
    stopLocalProgress();
    setLocalBusy(false);
    setVoiceSettingsOpen(false);
  }

  /** Fetch aiti-ai-speek engine availability + the selected local provider's voices/status. */
  async function refreshLocal(provider?: string) {
    const p = provider || voiceSettingsRef.current.localProvider || "hojo-40m";
    try {
      const [stRes, lvRes] = await Promise.all([
        fetch(apiUrl("/api/extensions/aiti-ai-speek/engine-status")),
        fetch(apiUrl("/api/extensions/aiti-ai-speek/tts/voices?model=" + encodeURIComponent(p))),
      ]);
      const st = await stRes.json().catch(() => null);
      const lv = await lvRes.json().catch(() => null);
      if (st && st.ok) {
        setSpeekStatus(st);
        if (st.local?.prepare) setLocalPrepare(st.local.prepare);
      }
      if (lv && lv.ok) {
        setLocalVoices((Array.isArray(lv.voices) ? lv.voices : []).map((v: any) => ({
          id: String(v?.id || v?.name || ""),
          label: String(v?.label || v?.id || v?.name || ""),
        })).filter((v: any) => v.id));
        setLocalRunning(!!lv.running);
      }
    } catch { /* ignore */ }
  }

  async function startLocalTts(action: "start" | "restart" = "start", providerOverride?: string) {
    const provider = providerOverride || voiceSettingsRef.current.localProvider;
    setLocalBusy(true);
    setVoiceListMsg(action === "restart" ? "正在重启本地 TTS 服务…" : "正在启动本地 TTS 服务…");
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-ai-speek/tts/control"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, provider }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      if (d.running) {
        setLocalRunning(true);
        setLocalBusy(false);
        setLocalPrepare(null);
        setVoiceListMsg("本地 TTS 服务已就绪");
        await refreshLocal(provider);
        return;
      }
      setLocalRunning(false);
      if (d.prepare) setLocalPrepare(d.prepare);
      setVoiceListMsg(d.error ? "本地 TTS 启动失败：" + d.error : "本地 TTS 正在准备…");
      stopLocalProgress();
      try {
        const es = new EventSource(apiUrl("/api/extensions/aiti-ai-speek/tts/progress"));
        localEsRef.current = es;
        es.addEventListener("prepare", (ev: any) => {
          try {
            const pf = JSON.parse(ev.data || "{}");
            setLocalPrepare(pf);
            const phase = String(pf?.phase || "");
            const pct = typeof pf?.percent === "number" ? ` ${pf.percent}%` : "";
            if (["ready", "failed", "idle-stop"].includes(phase)) {
              es.close();
              if (localEsRef.current === es) localEsRef.current = null;
              setLocalBusy(false);
              setLocalRunning(phase === "ready");
              setVoiceListMsg(phase === "ready" ? "本地 TTS 服务已就绪" : phase === "failed" ? "本地 TTS 准备失败：" + String(pf?.message || "") : "本地 TTS 服务已退出");
              void refreshLocal(provider);
            } else {
              setVoiceListMsg(`本地 TTS 准备中：${phase}${pct}${pf?.message ? " · " + String(pf.message) : ""}`);
            }
          } catch { /* ignore frame */ }
        });
        es.onerror = () => {
          es.close();
          if (localEsRef.current === es) localEsRef.current = null;
          setLocalBusy(false);
        };
      } catch { setLocalBusy(false); }
    } catch (e) {
      setLocalBusy(false);
      setVoiceListMsg("启动本地 TTS 失败：" + ((e as Error).message || e));
    }
  }

  async function applyLocalProvider(provider: string) {
    patchVoiceSettings({ localProvider: provider, localVoice: "" });
    try {
      await fetch(apiUrl("/api/extensions/aiti-ai-speek/feature"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "tts.local.provider", value: provider }),
      });
    } catch { /* ignore */ }
    if (localRunning || speekStatus?.local?.up) {
      await startLocalTts("restart", provider);
    } else {
      setLocalVoices([]);
      setLocalPrepare(null);
      await refreshLocal(provider);
    }
  }

  function openVoiceSettings() {
    setVoiceSettingsOpen(true);
    setVoiceListMsg("");
    fetch(apiUrl(API + "/voices"))
      .then((r) => r.json())
      .then((d) => {
        if (d && d.ok && Array.isArray(d.voices)) {
          setVoiceList(d.voices);
          if (!d.voices.length) setVoiceListMsg("音色列表为空，将使用默认音色");
        } else {
          setVoiceListMsg((d && d.error) || "音色列表加载失败，使用默认音色");
        }
      })
      .catch((e) => setVoiceListMsg("音色列表加载失败：" + ((e as Error).message || e)));
    void refreshLocal();
  }

  async function previewVoice() {
    if (autoPlayingRef.current) stopAuto();
    stopVoicePreview();
    setVoiceListMsg("");
    setVoicePreviewBusy(true);
    try {
      const s = voiceSettingsRef.current;
      const sample = "这是一段语音试听，用来确认音色和语速。";
      if (s.engine === "browser") {
        if (typeof speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") {
          throw new Error("当前浏览器不支持 Web Speech");
        }
        await new Promise<void>((resolve) => {
          const u = new SpeechSynthesisUtterance(sample);
          u.rate = rateMultiplier(s.rate);
          u.volume = s.volume;
          try {
            const v = speechSynthesis.getVoices().find((x) => x.name === s.browserVoice || x.voiceURI === s.browserVoice);
            if (v) u.voice = v;
          } catch { /* ignore */ }
          let done = false;
          let timer: any = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            voicePreviewBrowserRef.current = false;
            resolve();
          };
          voicePreviewBrowserRef.current = true;
          u.onend = finish;
          u.onerror = finish;
          timer = setTimeout(finish, Math.max(5000, Math.round((sample.length * 360) / Math.max(0.5, rateMultiplier(s.rate))) + 4000));
          try { speechSynthesis.speak(u); } catch { finish(); }
        });
        return;
      }
      const payload: Record<string, unknown> = { text: sample, engine: s.engine };
      if (s.rate) payload.rate = s.rate;
      if (s.engine !== "local" && s.edgeVoice) payload.voice = s.edgeVoice;
      if (s.engine !== "edge") {
        if (s.localVoice) payload.localVoice = s.localVoice;
        if (s.localProvider) payload.provider = s.localProvider;
      }
      const r = await fetch(apiUrl(API + "/tts"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => null);
        throw new Error((d && d.error) || ("HTTP " + r.status));
      }
      const actualEngine = String(r.headers.get("x-tts-engine") || (s.engine === "auto" ? "edge" : s.engine));
      const url = URL.createObjectURL(await r.blob());
      const a = new Audio(url);
      a.volume = s.volume;
      if (actualEngine === "local") {
        try { a.playbackRate = rateMultiplier(s.rate); a.preservesPitch = true; } catch { /* ignore */ }
      }
      voicePreviewRef.current = a;
      const done = () => { URL.revokeObjectURL(url); if (voicePreviewRef.current === a) voicePreviewRef.current = null; };
      a.onended = done;
      a.onerror = done;
      await a.play().catch(() => {});
    } catch (e) {
      setVoiceListMsg("试听失败：" + ((e as Error).message || e));
    } finally {
      setVoicePreviewBusy(false);
    }
  }

  function stopAuto() {
    stopSpeech();
    autoPlayingRef.current = false;
    setAutoPlay(false);
  }

  async function autoRun(i: number, token: number, narr: any): Promise<void> {
    if (token !== autoTokenRef.current) return;
    const totalSlides = slideCountRef.current;
    const hid = hiddenFlagsRef.current || [];
    while (i < totalSlides && hid[i]) i++;
    if (i >= totalSlides) {
      if (presentPlayerRef.current?.config?.loop) {
        let next = 0;
        while (next < totalSlides && hid[next]) next++;
        if (next < totalSlides && next !== i) { await autoRun(next, token, narr); return; }
      }
      autoPlayingRef.current = false; setAutoPlay(false); setPresentSubtitle(""); return;
    }
    setSlideIndex(i);
    const n = (narr?.slides || [])[i] || {};
    const rec = currentNarrations()[i] || null;
    const recSrc = rec && rec.src ? String(rec.src) : "";
    const t0 = Date.now();
    const voiceOn = voiceSettingsRef.current.enabled;
    if (recSrc) {
      if (voiceOn) {
        const url = await fetchAudioUrl(recSrc);
        if (token !== autoTokenRef.current) { if (url) URL.revokeObjectURL(url); return; }
        if (url) { await playUrl(url, String(n.subtitle || rec?.subtitle || n.text || ""), token); URL.revokeObjectURL(url); }
      }
    } else if (n.text) {
      if (voiceOn) await speakText(n.text, token);
    }
    if (token !== autoTokenRef.current) return;
    setPresentSubtitle("");
    const captionText = String(n.subtitle || rec?.subtitle || n.text || "");
    const cfgAutoMs = Number(presentPlayerRef.current?.config?.autoplayMs);
    const silentDur = cfgAutoMs > 0 ? Math.max(1000, Math.round(cfgAutoMs)) : Math.max(2500, Math.round(captionText.length * 180) + 1000);
    const dur = Number(n.durationMs) || Number(rec?.duration) || (voiceOn ? (n.text || recSrc ? 500 : (cfgAutoMs > 0 ? Math.round(cfgAutoMs) : 5000)) : silentDur);
    const left = dur - (Date.now() - t0);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    if (token !== autoTokenRef.current) return;
    await autoRun(i + 1, token, narr);
  }

  /** Slide switch during a show: cancel the old voice immediately; if auto-play is on,
   *  continue auto narration from the new slide instead of letting stale audio leak. */
  function presentNavigate(target: number) {
    const max = Math.max(0, slideCountRef.current - 1);
    let t = Math.max(0, Math.min(max, Math.round(target)));
    if (t === presentIndexRef.current) return;
    const hid = hiddenFlagsRef.current || [];
    if (hid[t]) {
      const step = t > presentIndexRef.current ? 1 : -1;
      while (t >= 0 && t <= max && hid[t]) t += step;
      if (t < 0 || t > max) return;
    }
    const wasAuto = autoPlayingRef.current;
    stopSpeech();
    presentIndexRef.current = t;
    setSlideIndex(t);
    if (!wasAuto) { autoPlayingRef.current = false; setAutoPlay(false); return; }
    const n = narration || resolveNarrationModel();
    setNarration(n);
    const token = ++autoTokenRef.current;
    setAutoPlay(true);
    autoPlayingRef.current = true;
    void autoRun(t, token, n);
  }
  presentNavigateRef.current = presentNavigate;

  function toggleAuto() {
    if (autoPlay) { stopAuto(); return; }
    // Pass the freshly computed narration into autoRun: state updates are async, and a deck
    // without <ppt-narration> elements relies on this auto-generated draft for voice/subs.
    const n = narration || resolveNarrationModel();
    setNarration(n);
    const token = ++autoTokenRef.current;
    setAutoPlay(true);
    autoPlayingRef.current = true;
    void autoRun(current, token, n);
  }
  toggleAutoRef.current = toggleAuto;

  // ---------- video / publish ----------
  async function chooseExportDir() {
    const get = () => extSvc<{ directory?: (p?: { initialPath?: string }) => Promise<string | null> }>("aiti-folder.pick");
    let svc = get();
    if (!svc || typeof svc.directory !== "function") {
      const mat = ensureMaterialized("aiti-folder");
      if (mat) { try { await mat; } catch { /* ignore */ } }
      svc = get();
    }
    if (!svc || typeof svc.directory !== "function") {
      setExportOptsMsg("文件夹选择器不可用（需要 aiti-folder 扩展）");
      return;
    }
    setExportPickBusy(true);
    setExportOptsMsg("");
    // The host directory picker portals to document.body at a lower z-index than this
    // dialog, so hide the export dialog while picking and reopen it afterwards.
    const reopenCenter = exportCenter.open;
    if (reopenCenter) setExportCenter((c) => ({ ...c, open: false }));
    try {
      const picked = await svc.directory({ initialPath: exportOpts.dir || dirnameOfPath(deckPath) || wsDir || cwd || undefined });
      if (picked) {
        patchExportOptions({ dir: picked });
        setExportOptsMsg("已选择：" + picked);
      }
    } catch { /* cancelled or service error */ }
    finally {
      setExportPickBusy(false);
      if (reopenCenter) setExportCenter((c) => ({ ...c, open: true }));
    }
  }

  function openFolderInApp(dir: string) {
    if (!dir) return;
    const clean = String(dir).replace(/[\\/]+$/, "");
    const name = clean.split(/[\\/]/).filter(Boolean).pop() || clean;
    openFolder(clean, name);
  }

  function openPublishedSite(token: string) {
    if (!token) return;
    window.open(apiUrl(API + "/site/" + encodeURIComponent(token) + "/index.html"), "_blank", "noopener");
  }

  async function revealInFileManager(target: string) {
    if (!target) return;
    setPubActionMsg("");
    try {
      const r = await fetch(apiUrl("/api/open-in-explorer"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ reveal: target }),
      });
      const d = await r.json().catch(() => null);
      if (r.ok && d?.opened) return;
      const reason = String((d && d.error) || "");
      const map: Record<string, string> = {
        remote: "当前是远程访问，请在文件面板打开目录",
        "unsupported-platform": "当前系统不支持在文件管理器显示",
        "no-desktop-session": "服务端没有可用的桌面会话",
        "no-bridge": "服务端无法打开桌面窗口",
        "access-denied": "路径不在允许范围内",
      };
      setPubActionMsg(map[reason] || ("无法打开系统文件夹" + (reason ? "：" + reason : "")));
    } catch (e) {
      setPubActionMsg("无法打开系统文件夹：" + ((e as Error).message || e));
    }
  }

  function effectiveExportDir(): string {
    return String(exportOpts.dir || "").trim() || dirnameOfPath(lazyRef.current?.path || deckPath) || wsDir || cwd || "";
  }
  function triggerBrowserDownload(downloadUrl: string, name?: string) {
    const pathPart = String(downloadUrl || "").startsWith("/download/") ? String(downloadUrl) : `/download/${downloadUrl}`;
    const a = document.createElement("a");
    a.href = apiUrl(API + pathPart);
    if (name) a.download = name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function resultActions(opts: { downloadUrl?: string; name?: string; filePath?: string; openFolderPath?: string; extra?: Array<{ label: string; onClick: () => void }> }): Array<{ label: string; onClick: () => void }> {
    const acts: Array<{ label: string; onClick: () => void }> = [];
    if (opts.extra) acts.push(...opts.extra);
    if (opts.downloadUrl) acts.push({ label: "下载", onClick: () => triggerBrowserDownload(String(opts.downloadUrl), opts.name) });
    if (opts.filePath) acts.push({ label: "打开文件", onClick: () => openFile(String(opts.filePath)) });
    const folder = opts.openFolderPath || (opts.filePath ? dirnameOfPath(String(opts.filePath)) : "");
    if (folder) acts.push({ label: "打开目录", onClick: () => openFolderInApp(folder) });
    return acts;
  }

  async function exportVideo(dest: "download" | "server" = "download") {
    setVideoBusy(true);
    setVideoMsg("");
    setVideoResult(null);
    try {
      const target = deckPath || (await persistDeck());
      if (!target) throw new Error("需要工作区来保存项目文件");
      const r = await fetch(apiUrl(API + "/video"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deckPath: target,
          ...(dest === "server" ? { outDir: effectiveExportDir() } : {}),
          ...(panelSessionId ? { sessionId: panelSessionId } : {}),
        }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const saved = String(d.video || "");
      const dl = typeof d.downloadUrl === "string" ? d.downloadUrl : "";
      setVideoResult({ path: saved, downloadUrl: dl, name: String(d.name || "") });
      if (dest === "download" && dl) triggerBrowserDownload(dl, d.name || String(saved).split(/[\\/]/).pop() || "video.mp4");
      pushToast("ok", dest === "server" ? `视频已保存到 ${saved}` : "视频已生成并开始下载", resultActions({ downloadUrl: dl, name: d.name, filePath: saved, openFolderPath: dest === "server" ? dirnameOfPath(saved) : dirnameOfPath(saved) }));
    } catch (e) {
      const msg = "视频导出失败：" + ((e as Error).message || e);
      setVideoMsg(msg);
      pushToast("err", msg);
    } finally {
      setVideoBusy(false);
    }
  }

  async function exportPdf(dest: "download" | "server" = "download") {
    setPdfBusy(true);
    setPdfMsg("");
    setPdfResult(null);
    try {
      const target = deckPath || (await persistDeck());
      if (!target) throw new Error("需要工作区来保存项目文件");
      const r = await fetch(apiUrl(API + "/export-pdf"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deckPath: target, mode: pdfMode,
          ...(dest === "server" ? { outDir: effectiveExportDir() } : {}),
          ...(panelSessionId ? { sessionId: panelSessionId } : {}),
        }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const saved = String(d.path || d.output || "");
      const dl = typeof d.downloadUrl === "string" ? d.downloadUrl : "";
      setPdfResult({ path: saved, mode: String(d.mode || pdfMode), downloadUrl: dl, name: String(d.name || "") });
      if (dest === "download" && dl) triggerBrowserDownload(dl, d.name || "deck.pdf");
      pushToast("ok", dest === "server" ? `PDF 已保存到 ${saved}` : "PDF 已生成并开始下载", resultActions({ downloadUrl: dl, name: d.name, filePath: saved }));
    } catch (e) {
      const msg = "PDF 导出失败：" + ((e as Error).message || e);
      setPdfMsg(msg);
      pushToast("err", msg);
    } finally {
      setPdfBusy(false);
    }
  }

  async function publishDeck(deploy: boolean, dest: "download" | "server" = "server") {
    setPubBusy(true);
    setPubMsg("");
    setPubResult(null);
    setPubActionMsg("");
    try {
      const target = deckPath || (await persistDeck());
      if (!target) throw new Error("需要工作区来保存项目文件");
      const vs = voiceSettingsRef.current;
      const r = await fetch(apiUrl(API + "/publish"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deckPath: target, target: pubTarget, deploy,
          ...(panelSessionId ? { sessionId: panelSessionId } : {}),
          voice: pubVoice,
          inlineAssets: exportOpts.inlineAssets === true,
          player: exportOpts.player,
          playerAccent: exportOpts.playerAccent || undefined,
          ...(dest === "server" ? { outDir: effectiveExportDir() } : { browser: true }),
          tts: { engine: vs.engine, voice: vs.edgeVoice, localVoice: vs.localVoice, provider: vs.localProvider, rate: vs.rate },
        }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const dir = String(d.dir || "");
      setPubResult({
        dir,
        siteToken: typeof d.siteToken === "string" ? d.siteToken : "",
        target: String(d.target || pubTarget),
        deployed: !!deploy,
        voice: d.voice || null,
        warnings: Array.isArray(d.warnings) ? d.warnings.map(String) : [],
        zip: d.zip && d.zip.downloadUrl ? { id: String(d.zip.id || ""), name: String(d.zip.name || "site.zip"), downloadUrl: String(d.zip.downloadUrl) } : null,
      });
      const dl = typeof d.downloadUrl === "string" ? d.downloadUrl : "";
      if (dest === "download" && dl) triggerBrowserDownload(dl, d.zip?.name || "site.zip");
      const acts: Array<{ label: string; onClick: () => void }> = [];
      if (dl) acts.push({ label: "下载 zip", onClick: () => triggerBrowserDownload(dl, d.zip?.name || "site.zip") });
      if (d.siteToken) acts.push({ label: "打开站点", onClick: () => openPublishedSite(String(d.siteToken)) });
      if (dir) acts.push({ label: "打开目录", onClick: () => openFolderInApp(dir) });
      pushToast("ok", dest === "server" ? (deploy ? "已发布站点" : `站点已生成：${dir}`) : "站点已打包并开始下载", acts);
    } catch (e) {
      const msg = "发布失败：" + ((e as Error).message || e);
      setPubMsg(msg);
      pushToast("err", msg);
    } finally {
      setPubBusy(false);
    }
  }

  async function exportDeck(dest: "download" | "server" = "download") {
    setExporting(true);
    setError("");
    setResult(null);
    try {
      const lz = lazyRef.current;
      const sourceHtml = lz ? null : await ensureFullHtml();
      const r = await fetch(apiUrl(API + "/export"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(sourceHtml != null ? { html: sourceHtml } : {}),
          mode,
          deckPath: (lz?.path || deckPath) || undefined,
          ...(dest === "server" ? { outDir: effectiveExportDir() } : {}),
          template: template ? {
            name: template.name,
            ...(template.base64 ? { base64: template.base64 } : {}),
            ...(template.sourcePath ? { sourcePath: template.sourcePath } : {}),
            ...(template.sourceUrl ? { sourceUrl: template.sourceUrl } : {}),
          } : undefined,
          ...(panelSessionId ? { sessionId: panelSessionId } : {}),
        }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `export failed (HTTP ${r.status})`);
      setResult(d);
      const dl = typeof d.downloadUrl === "string" ? d.downloadUrl : "";
      if (dest === "download" && dl) triggerBrowserDownload(dl, d.name || "deck.pptx");
      if (dest === "server" && d.savedPath && deckPath) setFixDialog({ kind: "export", sourcePath: deckPath, outputPath: String(d.savedPath), useAi: false });
      pushToast("ok", dest === "server" ? `PPTX 已保存到 ${d.savedPath || effectiveExportDir()}` : "PPTX 已导出并开始下载", resultActions({ downloadUrl: dl, name: d.name, filePath: d.savedPath ? String(d.savedPath) : undefined, openFolderPath: dirnameOfPath(String(d.savedPath || "")) }));
    } catch (e) {
      const msg = (e as Error).message || String(e);
      setError(msg);
      pushToast("err", "PPTX 导出失败：" + msg);
    } finally {
      setExporting(false);
    }
  }

  /** Optional post-import/export repair: @ both files to the chat agent. */
  async function runFixAi() {
    if (!fixDialog) return;
    setError("");
    try {
      let sourcePath = fixDialog.sourcePath || "";
      if (!sourcePath && fixDialog.sourceBase64) {
        const r = await fetch(apiUrl(API + "/source"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deckPath: fixDialog.outputPath, name: fixDialog.sourceName, base64: fixDialog.sourceBase64 }),
        });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
        sourcePath = String(d.path);
      }
      if (!sourcePath) throw new Error("缺少源文件路径");
      const skill = status?.skill?.dir || "";
      const refs = skill
        ? `@${skill}/SKILL.md @${skill}/references/conversion-whitelist.md`
        : "skills/ppt-deck/SKILL.md（转换白名单见 references/conversion-whitelist.md）";
      const message = fixDialog.kind === "import"
        ? `[aiti-ppt] 导入后修复\n源文件（原始 PPTX）：@${sourcePath}\n结果文件（由该 PPTX 导入生成的 HTML，可编辑）：@${fixDialog.outputPath}\n请对比两者，修复 HTML 中丢失/错位的格式（字体、行距、表格填充与边框、颜色、位置、图片）。规范与转换白名单：${refs}\n只修改 HTML，不要改 PPTX；改完保存 HTML 并回复 done。`
        : `[aiti-ppt] 导出后修复\n源文件（HTML 演示，可编辑）：@${sourcePath}\n结果文件（由该 HTML 导出的 PPTX）：@${fixDialog.outputPath}\n请对比两者，找出导出丢失/错位的格式，并修改 HTML 源文件使其导出更接近原设计。规范与转换白名单：${refs}\n只修改 HTML；改完保存并回复 done。`;
      sendChatMessage(message, "followUp");
      setFixDialog(null);
    } catch (e) {
      setError("AI 修复发送失败：" + ((e as Error).message || e));
    }
  }


  // ---------- web editor (GrapesJS iframe + auto-save + sync + conflict) ----------

  function fmtClock(d?: Date): string {
    const t = d || new Date();
    const pad = (n: number) => (n < 10 ? "0" + n : "" + n);
    return pad(t.getHours()) + ":" + pad(t.getMinutes()) + ":" + pad(t.getSeconds());
  }

  function patchWebEdit(patch: Partial<WebEditUi> | ((u: WebEditUi) => WebEditUi)) {
    setWebEdit((prev) => {
      if (!prev) return prev;
      const next = typeof patch === "function" ? patch(prev) : { ...prev, ...patch };
      webEditRef.current = next;
      return next;
    });
  }

  function clearWebAiPending(): void {
    if (!webAiPendingRef.current) return;
    webAiPendingRef.current = false;
    setWebAiPending(false);
  }

  function flashWebAiNotice(textValue: string): void {
    setWebAiNotice(textValue);
    if (webAiNoticeTimerRef.current) clearTimeout(webAiNoticeTimerRef.current);
    webAiNoticeTimerRef.current = setTimeout(() => {
      webAiNoticeTimerRef.current = null;
      setWebAiNotice("");
    }, 4500);
  }

  function resetWebAiState(): void {
    clearWebAiPending();
    setWebAiScope("page");
    setWebAiNotice("");
    if (webAiNoticeTimerRef.current) { clearTimeout(webAiNoticeTimerRef.current); webAiNoticeTimerRef.current = null; }
  }

  function postToEditor(msg: Record<string, unknown>): boolean {
    const w = webEditorIframeRef.current?.contentWindow;
    if (!w) return false;
    try {
      w.postMessage({ source: "aiti-ppt-webedit", ...msg }, window.location.origin);
      return true;
    } catch {
      return false;
    }
  }

  function requestEditorExport(): Promise<string> {
    return new Promise((resolve) => {
      if (!webEditorReadyRef.current || !webEditorIframeRef.current?.contentWindow) { resolve(""); return; }
      const reqId = "r" + Date.now() + Math.random().toString(36).slice(2, 7);
      let done = false;
      const finish = (html: string) => {
        if (done) return;
        done = true;
        webExportWaitersRef.current.delete(reqId);
        resolve(html || "");
      };
      webExportWaitersRef.current.set(reqId, finish);
      if (!postToEditor({ type: "export", reqId })) finish("");
      // one-shot safety net so UI actions never hang on a dead iframe
      setTimeout(() => finish(""), 2000);
    });
  }

  async function fetchVisual(index: number): Promise<any | null> {
    const s = webSessionRef.current;
    const lz = lazyRef.current;
    if (!s || !lz) return null;
    try {
      const r = await fetch(apiUrl(API + "/deck/visual"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path, index }) });
      const d = await r.json().catch(() => null);
      return d && d.ok ? d : null;
    } catch {
      return null;
    }
  }

  function applyWebEditReload(v: any, label: string) {
    const s = webSessionRef.current;
    if (!s) return;
    s.index = Number(v.index);
    s.slideCount = Number(v.slideCount) || s.slideCount;
    s.baseHash = String(v.hash || "");
    s.baseHtml = String(v.html || "");
    s.css = String(v.css || "");
    s.stagedHtml = String(v.html || "");
    s.savedHtml = String(v.html || "");
    s.pending = false;
    s.conflict = null;
    s.aiMergePending = false;
    s.locked = false;
    s.hiddenFlags = Array.isArray(v.hidden) ? v.hidden : s.hiddenFlags;
    s.pendingReloadLabel = label;
    s.lastSavedMtime = Number(v.mtimeMs) || 0;
    const lz = lazyRef.current;
    if (lz && lz.path === s.path) {
      const mf: any = lz.manifest;
      if (Array.isArray(v.hidden)) mf.hidden = v.hidden;
      if (Number.isFinite(Number(v.slideCount))) mf.slideCount = Number(v.slideCount);
      if (Number.isFinite(Number(v.mtimeMs))) mf.mtimeMs = Number(v.mtimeMs);
      lz.manifest = { ...mf };
      setLazy({ ...lz, manifest: lz.manifest });
    }
    postToEditor({ type: "reload", payload: { html: v.html, css: v.css, varsCss: v.varsCss || "", index: v.index, slideCount: v.slideCount, hash: v.hash || "" } });
    slideIndexRef.current = s.index;
    setSlideIndex(s.index);
    const prevSrc = slideSrcRef.current;
    if (!prevSrc || !prevSrc.dirty) {
      const next = { index: s.index, html: String(v.html || ""), dirty: false, msg: "" };
      slideSrcRef.current = next;
      setSlideSrc(next);
    }
    patchWebEdit({ index: s.index, slideCount: s.slideCount, hidden: !!(v.hidden || [])[s.index], conflict: null, locked: false, statusKind: "syncing", statusText: label });
  }

  function applyWebEditReloadFull(html: string, ex: any, mtime: number, label: string) {
    const s = webSessionRef.current;
    if (!s) return;
    s.baseHtml = String(ex.html || "");
    s.stagedHtml = s.baseHtml;
    s.savedHtml = s.baseHtml;
    s.css = String(ex.css || "");
    s.slideCount = Number(ex.slideCount) || s.slideCount;
    s.hiddenFlags = Array.isArray(ex.hiddenFlags) ? ex.hiddenFlags : s.hiddenFlags;
    s.index = Math.max(0, Math.min(Math.max(0, s.slideCount - 1), s.index));
    s.pending = false;
    s.conflict = null;
    s.locked = false;
    s.aiMergePending = false;
    s.memoryOnly = false;
    s.baseMtimeMs = mtime;
    s.lastSavedMtime = mtime;
    s.pendingReloadLabel = label;
    htmlRef.current = html;
    setHtml(html);
    setDirty(false);
    postToEditor({ type: "reload", payload: { html: ex.html, css: ex.css, varsCss: "", index: s.index, slideCount: s.slideCount, hash: "" } });
    slideIndexRef.current = s.index;
    setSlideIndex(s.index);
    const nextSrc = { index: s.index, html: s.baseHtml, dirty: false, msg: "" };
    slideSrcRef.current = nextSrc;
    setSlideSrc(nextSrc);
    patchWebEdit({ index: s.index, slideCount: s.slideCount, hidden: !!s.hiddenFlags[s.index], conflict: null, locked: false, statusKind: "syncing", statusText: label });
  }

  async function loadWebEditPage(index: number, opts?: { label?: string }) {
    const s = webSessionRef.current;
    if (!s) return;
    const lz = lazyRef.current;
    if (lz) {
      const v = await fetchVisual(index);
      if (!v) { patchWebEdit({ statusKind: "error", statusText: "加载页面失败" }); return; }
      s.index = Number(v.index);
      s.slideCount = Number(v.slideCount) || s.slideCount;
      s.baseHash = String(v.hash || "");
      s.baseHtml = String(v.html || "");
      s.css = String(v.css || "");
      s.stagedHtml = String(v.html || "");
      s.savedHtml = String(v.html || "");
      s.pending = false;
      s.conflict = null;
      s.aiMergePending = false;
      s.locked = false;
      s.hiddenFlags = Array.isArray(v.hidden) ? v.hidden : [];
      s.pendingReloadLabel = opts?.label || "";
      s.lastSavedMtime = Number(v.mtimeMs) || 0;
      const mf: any = lz.manifest;
      if (Number.isFinite(Number(v.slideCount))) mf.slideCount = Number(v.slideCount);
      if (Array.isArray(v.hidden)) mf.hidden = v.hidden;
      lz.manifest = { ...mf };
      setLazy({ ...lz, manifest: lz.manifest });
      if (webEditorReadyRef.current) postToEditor({ type: "load", payload: { html: v.html, css: v.css, varsCss: v.varsCss || "", index: v.index, slideCount: v.slideCount, hash: v.hash || "" } });
      slideIndexRef.current = s.index;
      setSlideIndex(s.index);
      const src = { index: s.index, html: String(v.html || ""), dirty: false, msg: "" };
      slideSrcRef.current = src;
      setSlideSrc(src);
      patchWebEdit({ index: s.index, slideCount: s.slideCount, hidden: !!(v.hidden || [])[s.index], conflict: null, locked: false, statusKind: "loading", statusText: opts?.label || "加载中…" });
      return;
    }
    const ex = extractSlideForEdit(htmlRef.current, index);
    if (!ex) { patchWebEdit({ statusKind: "error", statusText: "没有可编辑的 .slide 页面" }); return; }
    s.index = index;
    s.slideCount = ex.slideCount;
    s.baseHash = "";
    s.baseHtml = ex.html;
    s.css = ex.css;
    s.stagedHtml = ex.html;
    s.savedHtml = ex.html;
    s.pending = false;
    s.conflict = null;
    s.aiMergePending = false;
    s.locked = false;
    s.hiddenFlags = ex.hiddenFlags;
    s.pendingReloadLabel = opts?.label || "";
    if (webEditorReadyRef.current) postToEditor({ type: "load", payload: { html: ex.html, css: ex.css, varsCss: "", index, slideCount: ex.slideCount, hash: "" } });
    slideIndexRef.current = index;
    setSlideIndex(index);
    patchWebEdit({ index, slideCount: ex.slideCount, hidden: !!ex.hiddenFlags[index], conflict: null, locked: false, statusKind: "loading", statusText: opts?.label || "加载中…" });
  }

  function enterWebConflict(c: WebEditConflict) {
    const s = webSessionRef.current;
    if (!s) return;
    s.conflict = c;
    s.locked = true;
    s.aiMergePending = false;
    clearWebAiPending();
    patchWebEdit({ conflict: c, locked: true, statusKind: "conflict", statusText: "保存冲突" });
  }

  async function saveWebEditLazy(html: string): Promise<boolean> {
    const s = webSessionRef.current;
    if (!s) return false;
    const r = await fetch(apiUrl(API + "/deck/slide"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: s.path, index: s.index, html, baseHash: s.baseHash }) });
    const d = await r.json().catch(() => null);
    if (r.status === 409 && d && d.error === "conflict") {
      enterWebConflict({ conflictId: d.conflictId, currentHash: d.currentHash, baseHash: d.baseHash, files: d.files, dir: d.dir, patchTool: d.patchTool });
      return false;
    }
    if (!d || !d.ok) throw new Error((d && d.error) || ("保存失败 HTTP " + r.status));
    s.baseHash = String(d.hash || s.baseHash);
    s.baseHtml = html;
    s.savedHtml = html;
    s.lastSavedMtime = Number(d.mtimeMs) || 0;
    const lz = lazyRef.current;
    if (lz && lz.path === s.path) {
      const mf: any = lz.manifest;
      if (Number.isFinite(Number(d.bytes))) mf.bytes = Number(d.bytes);
      if (Number.isFinite(Number(d.mtimeMs))) mf.mtimeMs = Number(d.mtimeMs);
      if (Number.isFinite(Number(d.slideCount))) mf.slideCount = Number(d.slideCount);
    }
    const src = slideSrcRef.current;
    if (src && src.index === s.index && !src.dirty) {
      const next = { index: s.index, html, dirty: false, msg: "" };
      slideSrcRef.current = next;
      setSlideSrc(next);
    }
    return true;
  }

  async function saveWebEditFull(html: string): Promise<boolean> {
    const s = webSessionRef.current;
    if (!s) return false;
    const path = String(s.path || deckPathRef.current || "");
    const cur = htmlRef.current || "";
    let nextHtml: string;
    try {
      nextHtml = replaceSlideHtml(cur, s.index, html);
    } catch (e) {
      patchWebEdit({ statusKind: "error", statusText: "替换失败：" + ((e as Error)?.message || e) });
      return false;
    }
    if (!path) {
      s.memoryOnly = true;
      s.baseHtml = html;
      s.savedHtml = html;
      htmlRef.current = nextHtml;
      setHtml(nextHtml);
      setDirty(true);
      return true;
    }
    s.memoryOnly = false;
    const body: any = { path, html: nextHtml };
    if (s.baseMtimeMs) body.baseMtimeMs = s.baseMtimeMs;
    const r = await fetch(apiUrl(API + "/deck"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => null);
    if (r.status === 409) {
      let remoteSlide = "";
      let remoteMtime = 0;
      try {
        const rr = await fetch(apiUrl(API + "/deck/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
        const rd = await rr.json().catch(() => null);
        if (rd && rd.ok) {
          remoteMtime = Number(rd.mtime) || 0;
          const ex = extractSlideForEdit(String(rd.html || ""), s.index);
          remoteSlide = ex ? ex.html : "";
        }
      } catch { /* ignore */ }
      const cd = await fetch(apiUrl(API + "/deck/history/capture"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, index: s.index, base: s.baseHtml || "", local: html, remote: remoteSlide }),
      }).then((x) => x.json().catch(() => null)).catch(() => null);
      s.remoteMtime = remoteMtime;
      enterWebConflict({ conflictId: cd?.conflictId, files: cd?.files, dir: cd?.dir, patchTool: cd?.patchTool });
      return false;
    }
    if (!d || !d.ok) throw new Error((d && d.error) || ("保存失败 HTTP " + r.status));
    const mtime = Number(d.mtimeMs ?? d.mtime) || Date.now();
    s.baseMtimeMs = mtime;
    s.lastSavedMtime = mtime;
    s.remoteMtime = 0;
    s.baseHtml = html;
    s.savedHtml = html;
    htmlRef.current = nextHtml;
    setHtml(nextHtml);
    setDirty(false);
    return true;
  }

  function flushWebEditSave(): Promise<boolean> {
    const s = webSessionRef.current;
    if (!s) return Promise.resolve(false);
    if (s.locked) return Promise.resolve(false);
    if (s.activeSave) { s.saveAgain = true; return s.activeSave as Promise<boolean>; }
    s.saving = true;
    const run = (async (): Promise<boolean> => {
      let result = true;
      try {
        while (true) {
          s.saveAgain = false;
          const html = String(s.stagedHtml || "");
          if (!html) break;
          patchWebEdit({ statusKind: "saving", statusText: "保存中…" });
          let ok = false;
          try {
            ok = lazyRef.current && lazyRef.current.path === s.path ? await saveWebEditLazy(html) : await saveWebEditFull(html);
          } catch (e) {
            patchWebEdit({ statusKind: "error", statusText: "保存失败：" + ((e as Error)?.message || e) });
            result = false;
            break;
          }
          if (!ok) { result = false; break; }
          if (String(s.stagedHtml || "") === html) {
            s.pending = false;
            break;
          }
        }
      } finally {
        s.saving = false;
        s.activeSave = null;
      }
      if (result && !s.locked) {
        const label = s.memoryOnly ? "已应用到页面" : "已自动保存 " + fmtClock();
        patchWebEdit({ statusKind: "saved", statusText: label });
      }
      return result;
    })();
    s.activeSave = run;
    return run;
  }

  function handleWebEditorChanged(html: string) {
    const s = webSessionRef.current;
    if (!s || s.locked) return;
    s.stagedHtml = html;
    s.pending = true;
    if (s.activeSave) { s.saveAgain = true; return; }
    patchWebEdit({ statusKind: "saving", statusText: "保存中…" });
    void flushWebEditSave();
  }

  function handleWebEditorMessage(ev: MessageEvent) {
    if (ev.origin !== window.location.origin) return;
    const ifr = webEditorIframeRef.current;
    if (!ifr || ev.source !== ifr.contentWindow) return;
    const d: any = ev.data;
    if (!d || d.source !== "aiti-ppt-webedit") return;
    const s = webSessionRef.current;
    if (!s) return;
    if (d.type === "ready") {
      webEditorReadyRef.current = true;
      void loadWebEditPage(s.index);
      return;
    }
    if (d.type === "loaded") {
      const label = String(s.pendingReloadLabel || "");
      s.pendingReloadLabel = "";
      if (label) {
        const kind = label.startsWith("已同步") || label.startsWith("已载入") || label.startsWith("已恢复") ? "saved" : "ready";
        patchWebEdit({ statusKind: kind as WebEditUi["statusKind"], statusText: label });
      } else {
        patchWebEdit({ statusKind: "ready", statusText: "已就绪" });
      }
      if (webOpenHistoryRef.current) {
        webOpenHistoryRef.current = false;
        void openWebHistory();
      }
      return;
    }
    if (d.type === "changed") {
      if (typeof d.html === "string" && d.html) handleWebEditorChanged(d.html);
      return;
    }
    if (d.type === "exported") {
      const waiter = webExportWaitersRef.current.get(String(d.reqId || ""));
      if (waiter) waiter(typeof d.html === "string" ? d.html : "");
      return;
    }
    if (d.type === "error") {
      patchWebEdit({ statusKind: "error", statusText: "编辑器错误：" + String(d.message || "unknown") });
    }
  }

  async function webEditSaveNow() {
    const s = webSessionRef.current;
    if (!s || s.locked) return;
    const fresh = await requestEditorExport();
    if (fresh && fresh !== s.baseHtml) {
      s.stagedHtml = fresh;
      s.pending = true;
    }
    if (!s.pending && s.stagedHtml === s.baseHtml && !s.memoryOnly) {
      patchWebEdit({ statusKind: "saved", statusText: "已是最新" });
      return;
    }
    if (s.activeSave) await s.activeSave.catch(() => false);
    if (s.pending || (fresh && fresh !== s.baseHtml)) await flushWebEditSave();
    else patchWebEdit({ statusKind: "saved", statusText: "已是最新" });
  }

  async function webEditBeforePageChange(): Promise<boolean> {
    const s = webSessionRef.current;
    if (!s) return true;
    if (s.conflict || s.locked) return false;
    if (s.activeSave) { try { await s.activeSave; } catch { /* ignore */ } }
    if (s.conflict || s.locked) return false;
    const fresh = await requestEditorExport();
    if (fresh && fresh !== s.baseHtml) {
      s.stagedHtml = fresh;
      s.pending = true;
    }
    if (s.pending || s.saving) {
      const ok = await flushWebEditSave();
      if (!ok) return false;
    }
    return !(s.conflict || s.locked);
  }

  async function handleWebEditSse(d: any) {
    const s = webSessionRef.current;
    if (!s) return;
    const mtime = Number(d.mtimeMs) || 0;
    if (mtime && s.lastSavedMtime && Math.abs(mtime - s.lastSavedMtime) < 0.5) return;
    if (s.activeSave) { try { await s.activeSave; } catch { /* ignore */ } }
    if (webSessionRef.current !== s) return;
    if (s.lastSavedMtime && mtime && Math.abs(mtime - s.lastSavedMtime) < 0.5) return;
    const markAiApplied = (applied: boolean): string | null => {
      if (!webAiPendingRef.current) return null;
      clearWebAiPending();
      flashWebAiNotice(applied ? "AI 修改已应用" : "AI 已返回，内容无变化");
      return (applied ? "AI 修改已应用" : "AI 已返回，内容无变化") + " " + fmtClock();
    };
    const lz = lazyRef.current;
    if (!lz) {
      if (s.mode !== "full") return;
      if (s.locked) return;
      if (s.pending || s.saving) {
        const fresh = await requestEditorExport();
        if (fresh) { s.stagedHtml = fresh; s.pending = true; }
        await flushWebEditSave();
        return;
      }
      const path = String(s.path || deckPathRef.current || "");
      if (!path) return;
      try {
        const rr = await fetch(apiUrl(API + "/deck/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
        const rd = await rr.json().catch(() => null);
        if (!rd || !rd.ok) return;
        const cur = webSessionRef.current;
        if (cur !== s || s.locked) return;
        const fresh = String(rd.html || "");
        const ex = extractSlideForEdit(fresh, s.index);
        if (!ex) return;
        const nextMtime = Number(rd.mtime) || mtime || Date.now();
        if (ex.html === s.baseHtml && ex.css === s.css) {
          s.lastSavedMtime = nextMtime;
          const unchangedLabel = markAiApplied(false);
          patchWebEdit(unchangedLabel
            ? { index: s.index, slideCount: ex.slideCount, hidden: !!ex.hiddenFlags[s.index], statusKind: "saved", statusText: unchangedLabel }
            : { index: s.index, slideCount: ex.slideCount, hidden: !!ex.hiddenFlags[s.index] });
          return;
        }
        const label = markAiApplied(true) || ("已同步外部修改 " + fmtClock());
        applyWebEditReloadFull(fresh, ex, nextMtime, label);
      } catch { /* ignore malformed frame */ }
      return;
    }
    const mr = await fetch(apiUrl(API + "/deck/manifest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path }) });
    const md = await mr.json().catch(() => null);
    const cur = lazyRef.current;
    if (!md || !md.ok || !cur || cur.path !== lz.path) return;
    if (webSessionRef.current !== s) return;
    cur.manifest = md;
    setLazy({ ...cur, manifest: md });
    applyManifestNarrations(md);
    const newCount = Number(md.slideCount) || cur.manifest.slideCount;
    const hid = Array.isArray(md.hidden) ? md.hidden : [];
    s.slideCount = newCount;
    s.hiddenFlags = hid;
    s.index = Math.max(0, Math.min(newCount - 1, s.index));
    patchWebEdit({ slideCount: newCount, index: s.index, hidden: !!hid[s.index] });
    if (s.aiMergePending || (s.locked && s.conflict)) {
      const wasAi = s.aiMergePending;
      const v = await fetchVisual(s.index);
      if (v) {
        if (!wasAi && s.conflict && s.conflict.currentHash && v.hash === s.conflict.currentHash) {
          // The external write that caused the conflict arrived over SSE after the 409:
          // keep the conflict bar open until the user decides or the AI writes a new version.
          return;
        }
        s.conflict = null;
        s.aiMergePending = false;
        s.locked = false;
        applyWebEditReload(v, wasAi ? "已载入 AI 合并结果" : "已同步外部修改 " + fmtClock());
      }
      return;
    }
    if (s.locked) return;
    if (s.pending || s.saving) {
      const fresh = await requestEditorExport();
      if (fresh) { s.stagedHtml = fresh; s.pending = true; }
      await flushWebEditSave();
      return;
    }
    const v = await fetchVisual(s.index);
    if (!v) return;
    if (v.hash === s.baseHash && v.css === s.css) {
      const unchangedLabel = markAiApplied(false);
      patchWebEdit(unchangedLabel
        ? { index: s.index, slideCount: v.slideCount, hidden: !!v.hidden?.[s.index], statusKind: "saved", statusText: unchangedLabel }
        : { index: s.index, slideCount: v.slideCount, hidden: !!v.hidden?.[s.index] });
      return;
    }
    const label = markAiApplied(true) || ("已同步外部修改 " + fmtClock());
    applyWebEditReload(v, label);
  }

  async function sendWebEditAi(payload: { text: string; images: ComposerImage[] }): Promise<{ ok: boolean; error?: string }> {
    const s = webSessionRef.current;
    if (!s) return { ok: false, error: "编辑页未打开" };
    if (s.locked || s.conflict) return { ok: false, error: "请先处理保存冲突，再让 AI 修改" };
    if (webEditRef.current?.statusKind === "ai") return { ok: false, error: "AI 正在合并冲突，请稍候" };
    const instruction = payload.text.trim();
    const images = payload.images || [];
    if (!instruction && images.length === 0) return { ok: false, error: "请输入修改要求" };
    const initialPath = String(s.path || deckPathRef.current || "");
    if (!initialPath) return { ok: false, error: "请先保存为 .ppt.html 文件，再让 AI 修改" };
    try {
      // Save pending visual edits first so the agent starts from the exact current page.
      await webEditSaveNow();
      const cur = webSessionRef.current;
      if (!cur) return { ok: false, error: "编辑页已关闭" };
      if (cur.conflict || cur.locked) return { ok: false, error: "保存冲突未解决，未发送给 AI" };
      if (cur.pending) {
        const saved = await flushWebEditSave();
        if (!saved || cur.conflict || cur.locked) return { ok: false, error: "当前页保存失败，未发送给 AI" };
      }
      const path = String(cur.path || deckPathRef.current || "");
      if (!path) return { ok: false, error: "请先保存为 .ppt.html 文件，再让 AI 修改" };
      const message = buildWebEditorAiMessage({
        scope: webAiScope,
        current: cur.index,
        total: cur.slideCount,
        instruction: instruction || "请根据我附上的图片修改演示文稿。",
        filePath: path,
      });
      const sent = sendChatMessage(message, "followUp", images);
      if (!sent) return { ok: false, error: "未找到可发送的会话输入框" };
      webAiPendingRef.current = true;
      setWebAiPending(true);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: "AI 发送失败：" + ((e as Error)?.message || e) };
    }
  }

  function patchWebHist(patch: Partial<WebHistUi>) {
    setWebHist((prev) => {
      const next = { ...prev, ...patch };
      webHistRef.current = next;
      return next;
    });
  }

  async function loadWebHistory() {
    const lz = lazyRef.current;
    const s = webSessionRef.current;
    if (!lz || !s) return;
    try {
      const r = await fetch(apiUrl(API + "/deck/history"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path, index: s.index, limit: 40 }) });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || ("HTTP " + r.status));
      patchWebHist({ loading: false, error: "", entries: Array.isArray(d.entries) ? d.entries : [] });
    } catch (e) {
      patchWebHist({ loading: false, error: "加载历史失败：" + ((e as Error)?.message || e) });
    }
  }

  async function openWebHistory() {
    const lz = lazyRef.current;
    const s = webSessionRef.current;
    if (!lz || !s) {
      patchWebHist({ open: true, loading: false, error: "当前模式不支持历史版本（需打开 .ppt.html 项目文件）", entries: [], confirmId: "", busy: false, msg: "" });
      return;
    }
    patchWebHist({ open: true, loading: true, error: "", entries: [], confirmId: "", busy: false, msg: "" });
    await loadWebHistory();
  }

  function closeWebHistory() {
    patchWebHist({ open: false, confirmId: "", msg: "" });
  }

  function askRestoreHistory(id: string) {
    patchWebHist({ confirmId: id, msg: "" });
  }

  function cancelRestoreHistory() {
    patchWebHist({ confirmId: "", msg: "" });
  }

  async function confirmRestoreHistory() {
    const lz = lazyRef.current;
    const s = webSessionRef.current;
    const id = webHistRef.current.confirmId;
    if (!lz || !s || !id) return;
    patchWebHist({ busy: true, msg: "" });
    try {
      const ready = await webEditBeforePageChange();
      if (!ready) { patchWebHist({ busy: false, confirmId: "", msg: "存在未解决的保存冲突，无法恢复历史版本" }); return; }
      const cur = webSessionRef.current;
      const l2 = lazyRef.current;
      if (!cur || !l2) return;
      const r = await fetch(apiUrl(API + "/deck/history/restore"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: l2.path, index: cur.index, id, baseHash: cur.baseHash || "" }) });
      const d = await r.json().catch(() => null);
      if (r.status === 409 || (d && d.error === "conflict")) {
        patchWebHist({ busy: false, confirmId: "", msg: "恢复失败：磁盘内容已变化，请刷新后重试" });
        return;
      }
      if (!d || !d.ok) throw new Error((d && d.error) || ("HTTP " + r.status));
      const v = await fetchVisual(cur.index);
      if (v) applyWebEditReload(v, "已恢复历史版本 " + fmtClock());
      patchWebHist({ busy: false, confirmId: "", msg: "已恢复历史版本 " + fmtClock() });
      await loadWebHistory();
    } catch (e) {
      patchWebHist({ busy: false, msg: "恢复失败：" + ((e as Error)?.message || e) });
    }
  }

  async function openWebEditor(opts?: { history?: boolean }) {
    if (!slideCount) return;
    const idx = slideIndexRef.current;
    const lz = lazyRef.current;
    if (lz && slideSrcRef.current?.dirty) {
      setError("请先保存当前页源码修改再打开网页编辑");
      return;
    }
    webOpenHistoryRef.current = !!opts?.history;
    patchWebHist({ open: false, loading: false, error: "", entries: [], confirmId: "", busy: false, msg: "" });
    const hid = (hiddenFlagsRef.current || []).slice();
    const count = lz ? lz.manifest.slideCount : countSlides(htmlRef.current);
    webSessionRef.current = {
      mode: lz ? "lazy" : "full",
      path: lz ? lz.path : (deckPathRef.current || ""),
      index: idx, slideCount: count, baseHash: "", baseHtml: "", css: "", stagedHtml: "", savedHtml: "",
      pending: false, saving: false, activeSave: null, saveAgain: false, locked: false, conflict: null, aiMergePending: false,
      lastSavedMtime: 0, baseMtimeMs: 0, remoteMtime: 0, memoryOnly: false, hiddenFlags: hid.slice(), pendingReloadLabel: "",
    };
    if (!lz && deckPathRef.current) {
      try {
        const r = await fetch(apiUrl(API + "/deck/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: deckPathRef.current }) });
        const d = await r.json().catch(() => null);
        if (d && d.ok) {
          webSessionRef.current.baseMtimeMs = Number(d.mtime) || 0;
          if (!dirtyRef.current && typeof d.html === "string" && d.html !== htmlRef.current) {
            htmlRef.current = d.html;
            setHtml(d.html);
          }
        }
      } catch { /* ignore */ }
    }
    webEditorReadyRef.current = false;
    webEditOpenRef.current = true;
    resetWebAiState();
    const ui: WebEditUi = { open: true, index: idx, slideCount: count, hidden: !!hid[idx], statusKind: "loading", statusText: "加载中…", conflict: null, locked: false, confirm: null };
    webEditRef.current = ui;
    setWebEdit(ui);
  }

  async function finishCloseWebEditor() {
    const lz = lazyRef.current;
    webEditOpenRef.current = false;
    webSessionRef.current = null;
    resetWebAiState();
    webEditorReadyRef.current = false;
    webEditRef.current = null;
    setWebEdit(null);
    setPageDelConfirm(false);
    webOpenHistoryRef.current = false;
    patchWebHist({ open: false, loading: false, error: "", entries: [], confirmId: "", busy: false, msg: "" });
    if (lz) {
      const cur = lazyRef.current;
      if (cur) {
        try {
          const mr = await fetch(apiUrl(API + "/deck/manifest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: cur.path }) });
          const md = await mr.json().catch(() => null);
          if (md && md.ok && lazyRef.current === cur) cur.manifest = md;
        } catch { /* ignore */ }
        cur.prefix = "";
        cur.suffix = "";
        cur.shellReady = false;
        cur.pages.clear();
        lazyFetchingRef.current.clear();
        setLazy({ ...cur, manifest: cur.manifest });
        setLazyVer((v) => v + 1);
        applyManifestNarrations(cur.manifest);
        slideSrcRef.current = null;
        setSlideSrc({ index: slideIndexRef.current, html: "", dirty: false });
        void ensureSlides(slideIndexRef.current, 3);
      }
    }
  }

  async function webEditCloseRequest() {
    const s = webSessionRef.current;
    if (!s) { await finishCloseWebEditor(); return; }
    if (s.conflict || s.locked) { patchWebEdit({ confirm: "discard-close" }); return; }
    try {
      const fresh = await requestEditorExport();
      if (fresh && fresh !== s.baseHtml) { s.stagedHtml = fresh; s.pending = true; }
      if (s.activeSave) { try { await s.activeSave; } catch { /* ignore */ } }
      if (s.pending && !s.conflict && !s.locked) await flushWebEditSave();
    } catch { /* ignore */ }
    if (s.conflict || s.locked) { patchWebEdit({ confirm: "discard-close" }); return; }
    if (s.pending) { patchWebEdit({ confirm: "discard-close" }); return; }
    await finishCloseWebEditor();
  }

  async function webEditGoto(delta: number) {
    const s = webSessionRef.current;
    if (!s) return;
    const target = Math.max(0, Math.min(s.slideCount - 1, s.index + delta));
    if (target === s.index) return;
    const ok = await webEditBeforePageChange();
    if (!ok) return;
    await loadWebEditPage(target);
    slideSrcRef.current = null;
    setSlideSrc({ index: target, html: "", dirty: false });
  }

  async function applyPageOpResultLazy(d: any) {
    const lz = lazyRef.current;
    if (!lz) return;
    const mr = await fetch(apiUrl(API + "/deck/manifest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: lz.path }) });
    const md = await mr.json().catch(() => null);
    const cur = lazyRef.current;
    if (!cur) return;
    let count = Number(d.slideCount) || cur.manifest.slideCount;
    if (md && md.ok) {
      cur.manifest = md;
      count = md.slideCount;
      cur.prefix = "";
      cur.suffix = "";
      cur.shellReady = false;
      cur.pages.clear();
      lazyFetchingRef.current.clear();
      setLazy({ ...cur, manifest: md });
      applyManifestNarrations(md);
      setLazyVer((v) => v + 1);
    } else if (Array.isArray(d.hiddenFlags)) {
      cur.manifest = { ...cur.manifest, slideCount: count, hidden: d.hiddenFlags };
      setLazy({ ...cur, manifest: cur.manifest });
    }
    const s = webSessionRef.current;
    const wantIdx = Number.isFinite(Number(d.index)) ? Number(d.index) : (s ? s.index : slideIndexRef.current);
    const newIndex = Math.max(0, Math.min(Math.max(0, count - 1), wantIdx));
    slideIndexRef.current = newIndex;
    setSlideIndex(newIndex);
    slideSrcRef.current = null;
    setSlideSrc({ index: newIndex, html: "", dirty: false });
    setStale(false);
    void ensureSlides(newIndex, 3);
    if (webEditOpenRef.current && s) {
      s.slideCount = count;
      await loadWebEditPage(newIndex);
    }
  }

  async function runPageOp(op: "new" | "duplicate" | "delete" | "visibility", opts?: { hidden?: boolean; index?: number }) {
    const s = webSessionRef.current;
    const lz = lazyRef.current;
    if (lz) {
      if (webEditOpenRef.current && s) {
        const ok = await webEditBeforePageChange();
        if (!ok) return;
      } else if (slideSrcRef.current?.dirty) {
        setError("请先保存当前页源码修改");
        return;
      }
      const idx = opts?.index !== undefined ? opts.index : (webEditOpenRef.current && s ? s.index : slideIndexRef.current);
      if (op === "delete" && lz.manifest.slideCount <= 1) return;
      if (idx < 0 || idx >= lz.manifest.slideCount) return;
      setPageOpBusy(true);
      try {
        const body: any = { path: lz.path, index: idx };
        if (op === "visibility") body.hidden = !!opts?.hidden;
        const r = await fetch(apiUrl(API + "/deck/page/" + op), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const d = await r.json().catch(() => null);
        if (!d || !d.ok) throw new Error((d && d.error) || ("HTTP " + r.status));
        await applyPageOpResultLazy(d);
      } catch (e) {
        setError("页面操作失败：" + ((e as Error)?.message || e));
      } finally {
        setPageOpBusy(false);
      }
      return;
    }
    if (webEditOpenRef.current && s) {
      const ok = await webEditBeforePageChange();
      if (!ok) return;
    }
    const cur = htmlRef.current || "";
    const idx = opts?.index !== undefined ? opts.index : slideIndexRef.current;
    let next = cur;
    let newIndex = idx;
    try {
      if (op === "new") { next = insertSlideHtml(cur, idx, blankSlideHtml()); newIndex = idx + 1; }
      else if (op === "duplicate") { next = duplicateSlideHtml(cur, idx); newIndex = idx + 1; }
      else if (op === "delete") {
        if (slideSpans(cur).length <= 1) return;
        next = deleteSlideHtml(cur, idx);
        newIndex = Math.min(idx, Math.max(0, slideSpans(next).length - 1));
      } else if (op === "visibility") {
        next = setSlideHidden(cur, idx, !!opts?.hidden);
        newIndex = idx;
      }
    } catch (e) {
      setError("页面操作失败：" + ((e as Error)?.message || e));
      return;
    }
    htmlRef.current = next;
    setHtml(next);
    setDirty(true);
    slideIndexRef.current = newIndex;
    setSlideIndex(newIndex);
    if (webEditOpenRef.current && s) await loadWebEditPage(newIndex);
  }

  async function webEditConflictReload() {
    const s = webSessionRef.current;
    if (!s || !s.conflict) return;
    if (lazyRef.current) {
      const v = await fetchVisual(s.index);
      if (!v) return;
      s.conflict = null;
      s.locked = false;
      s.aiMergePending = false;
      applyWebEditReload(v, "已载入磁盘版本");
      return;
    }
    const path = String(s.path || deckPathRef.current || "");
    if (!path) {
      s.conflict = null; s.locked = false; s.aiMergePending = false;
      patchWebEdit({ conflict: null, locked: false, statusKind: "ready", statusText: "已载入磁盘版本" });
      return;
    }
    const rd = await fetch(apiUrl(API + "/deck/read"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).then((x) => x.json().catch(() => null)).catch(() => null);
    if (!rd || !rd.ok) return;
    const fresh = String(rd.html || "");
    htmlRef.current = fresh;
    setHtml(fresh);
    setDirty(false);
    s.baseMtimeMs = Number(rd.mtime) || 0;
    s.lastSavedMtime = s.baseMtimeMs;
    s.remoteMtime = 0;
    s.conflict = null;
    s.locked = false;
    s.aiMergePending = false;
    const ex = extractSlideForEdit(fresh, s.index);
    if (ex) {
      s.baseHtml = ex.html;
      s.stagedHtml = ex.html;
      s.savedHtml = ex.html;
      s.pending = false;
      s.slideCount = ex.slideCount;
      s.hiddenFlags = ex.hiddenFlags;
      s.pendingReloadLabel = "已载入磁盘版本";
      postToEditor({ type: "reload", payload: { html: ex.html, css: ex.css, varsCss: "", index: s.index, slideCount: ex.slideCount, hash: "" } });
      patchWebEdit({ conflict: null, locked: false, statusKind: "syncing", statusText: "已载入磁盘版本", slideCount: ex.slideCount, hidden: !!ex.hiddenFlags[s.index] });
    } else {
      patchWebEdit({ conflict: null, locked: false, statusKind: "ready", statusText: "已载入磁盘版本" });
    }
  }

  async function webEditConflictOverwrite() {
    const s = webSessionRef.current;
    if (!s || !s.conflict) return;
    const fresh = await requestEditorExport();
    if (fresh) s.stagedHtml = fresh;
    if (!s.stagedHtml) return;
    if (lazyRef.current) s.baseHash = s.conflict.currentHash || s.baseHash;
    else if (s.remoteMtime) s.baseMtimeMs = s.remoteMtime;
    s.conflict = null;
    s.locked = false;
    s.aiMergePending = false;
    patchWebEdit({ conflict: null, locked: false, statusKind: "saving", statusText: "保存中…" });
    s.pending = true;
    const ok = await flushWebEditSave();
    if (ok) patchWebEdit({ statusKind: "saved", statusText: s.memoryOnly ? "已应用到页面" : "已覆盖保存 " + fmtClock() });
  }

  function webEditConflictAi() {
    const s = webSessionRef.current;
    if (!s || !s.conflict) return;
    const c = s.conflict;
    const files = c.files || {};
    const path = String(s.path || deckPathRef.current || "");
    const lang = conflictPromptLang(getLocale());
    const prompt = buildConflictMergePrompt(lang, {
      path,
      index: s.index,
      basePath: files.base || "",
      localPath: files.local || "",
      remotePath: files.remote || "",
      patchTool: c.patchTool || "",
    });
    const sent = sendChatMessage(prompt, "followUp");
    if (!sent) {
      patchWebEdit({ statusKind: "conflict", statusText: "无可用的聊天会话，请手动处理冲突" });
      return;
    }
    s.aiMergePending = true;
    s.locked = true;
    patchWebEdit({ locked: true, statusKind: "ai", statusText: "AI 合并中…" });
  }

  // keep long-lived listeners pointed at the latest handlers
  webMsgHandlerRef.current = handleWebEditorMessage;
  webSseHandlerRef.current = handleWebEditSse;

  useEffect(() => {
    const onMsg = (ev: MessageEvent) => { webMsgHandlerRef.current?.(ev); };
    window.addEventListener("message", onMsg);
    return () => { window.removeEventListener("message", onMsg); };
  }, []);

  const frameHeight = previewW > 0 ? Math.round(previewW * 9 / 16) : 360;
  void lazyVer; // subscribed for lazy page cache updates
  void lazyPageSize;
  const lazyPreviewShell = lazy ? lazyShellDoc(`<style id="__ppt_preview__">${PREVIEW_CSS}</style>`) : null;
  const lazyPresentShell = lazy ? lazyShellDoc(`<style id="__ppt_present__">${PRESENT_CSS}</style>`) : null;
  const pageSetupSlideHtml = useMemo(() => {
    if (slideSrc && slideSrc.index === current && slideSrc.html) return slideSrc.html;
    if (lazy) return lazy.pages.get(current)?.html || "";
    const spans = slideSpans(html);
    const sp = spans[current];
    return sp ? html.slice(sp.start, sp.end) : "";
  }, [slideSrc, lazy, lazyVer, current, html]);
  const localUp = !!(localRunning || speekStatus?.local?.up || String(speekStatus?.local?.status || "") === "ready");
  const localPrep = localPrepare || speekStatus?.local?.prepare || null;
  const localPhase = String(localPrep?.phase || "");
  const localPreparing = localBusy || (!!localPhase && !["ready", "failed", "idle-stop"].includes(localPhase));
  const localStatusLabel = localPreparing
    ? `准备中 ${localPhase}${typeof localPrep?.percent === "number" ? " " + localPrep.percent + "%" : ""}`.trim()
    : localUp ? `运行中${speekStatus?.local?.provider ? " · " + speekStatus.local.provider : ""}` : "未运行";
  const localHint = localPreparing
    ? String(localPrep?.message || "正在准备环境/加载模型…")
    : localUp
      ? String(localPrep?.message || "本地服务已就绪，可直接试听或自动演示")
      : "未运行：点击启动会自动准备环境并加载模型（首次需下载）";
  const edgeAvailable = speekStatus ? !!speekStatus.edge?.available : true;
  const edgeFeatureOn = speekStatus ? !!speekStatus.edge?.featureOn : true;
  const ns = (narration?.slides && narration.slides[current]) || {};
  const curRec = narrations[current] || null;
  function patchSplitLeft(next: number, persist = false) {
    const clamped = Math.round(Math.min(SPLIT_MAX_PCT, Math.max(SPLIT_MIN_PCT, next)) * 10) / 10;
    splitLeftPctRef.current = clamped;
    setSplitLeftPct(clamped);
    if (persist) { try { localStorage.setItem(SPLIT_LEFT_KEY, String(clamped)); } catch { /* ignore */ } }
  }
  function startSplitDrag(e: any) {
    if (leftPanel !== "source") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const main = pptMainRef.current;
    if (!main) return;
    splitDragCleanupRef.current?.();
    e.preventDefault();
    const rect = main.getBoundingClientRect();
    if (!rect.width) return;
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    const startX = e.clientX;
    const startPct = splitLeftPctRef.current;
    setSplitDragging(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const onMove = (ev: PointerEvent) => {
      patchSplitLeft(startPct + ((ev.clientX - startX) / rect.width) * 100);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setSplitDragging(false);
      try { localStorage.setItem(SPLIT_LEFT_KEY, String(splitLeftPctRef.current)); } catch { /* ignore */ }
      if (splitDragCleanupRef.current === cleanup) splitDragCleanupRef.current = null;
    };
    splitDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  }
  function resetSplitLeft() {
    patchSplitLeft(46, true);
  }
  function onSplitKeyDown(e: any) {
    if (leftPanel !== "source") return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const step = e.shiftKey ? 8 : 2;
    patchSplitLeft(splitLeftPctRef.current + (e.key === "ArrowRight" ? step : -step), true);
  }
  function toggleLibCollapsed(next?: boolean) {
    const v = typeof next === "boolean" ? next : !libCollapsed;
    setLibCollapsed(v);
    try { localStorage.setItem("aiti-ppt:lib-collapsed", v ? "1" : "0"); } catch { /* ignore */ }
  }
  function setLeftPanelMode(mode: LeftPanelMode) {
    setLeftPanel(mode);
    try { localStorage.setItem(LEFT_PANEL_KEY, mode); } catch { /* ignore */ }
    if (mode !== "source" && splitDragging) setSplitDragging(false);
  }
  function closeAllMenus() {
    setWsPopOpen(false);
    setEditMenuOpen(false);
    setPresentMenuOpen(false);
    setMoreMenuOpen(false);
    setPagePopOpen(false);
  }
  function openImportDialog(kind: "pptx" | "html" = "pptx", source: "upload" | "server" = "upload") {
    closeAllMenus();
    setImportDialog({ open: true, kind, source, addr: "", busy: false, msg: "" });
  }
  function openExportCenter(tab: "pptx" | "pdf" | "video" | "site", dest?: "download" | "server") {
    closeAllMenus();
    setSidePanel("");
    setExportCenter((c) => ({ open: true, tab, dest: dest || c.dest }));
  }
  function pushToast(kind: "ok" | "err" | "warn" | "info", text: string, actions?: Array<{ label: string; onClick: () => void }>) {
    const id = "t" + (++toastSeqRef.current);
    setToasts((prev) => [...prev.slice(-2), { id, kind, text, actions }]);
    if (kind === "ok" || kind === "info") {
      const tm = setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
        toastTimersRef.current.delete(id);
      }, 6000);
      toastTimersRef.current.set(id, tm);
    }
  }
  function dismissToast(id: string) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    const tm = toastTimersRef.current.get(id);
    if (tm) { clearTimeout(tm); toastTimersRef.current.delete(id); }
  }
  function setExportDest(dest: "download" | "server") {
    setExportCenter((c) => ({ ...c, dest }));
  }
  const floatProps = embedded ? {} : {
    "data-ext-float": "1",
    "data-ext-float-key": "aiti-ppt:panel",
    "data-ext-float-dock": "right-panel",
    "data-ext-float-dock-default": "right-panel",
    "data-ext-float-w": 1280,
    "data-ext-float-h": 820,
    "data-ext-float-full": "1",
  };

  const activeDeckPath = lazy?.path || deckPath || "";
  const aiAttachCwd = cwd || wsDir || "";
  const webEditCanUseAi = !!lazy || !!deckPath;
  const webEditAiDisabled = !webEdit || webEdit.locked || webEdit.statusKind === "loading" || webEdit.statusKind === "ai" || !!webEdit.conflict || !webEditCanUseAi;
  const webEditAiReason = !webEdit
    ? ""
    : !webEditCanUseAi
      ? "请先保存为 .ppt.html 文件，再让 AI 修改"
      : (webEdit.conflict || webEdit.locked)
        ? (webEdit.statusKind === "ai" ? "AI 正在合并冲突，请稍候" : "请先处理保存冲突，再让 AI 修改")
        : webEdit.statusKind === "loading"
          ? "编辑器加载中…"
          : "";
  const docTitle = slideTitleFromPath(activeDeckPath, "未命名演示");
  const wsDisplayName = workspaceNameFromPath(wsDir || cwd, "工作区");
  const briefs = lazy?.manifest.textBriefs || [];
  const anyDirty = dirty || !!slideSrc?.dirty;
  const savingNow = !!slideSrc?.saving;
  const exportBusy = exporting || pdfBusy || videoBusy || pubBusy;
  const exportDest = exportCenter.dest;
  const exportTab = exportCenter.tab;
  const defaultServerDir = dirnameOfPath(activeDeckPath) || wsDir || cwd || "";
  const exportDirValue = exportOpts.dir || defaultServerDir;
  const wsDecks = decks.filter((d) => {
    const q = wsQuery.trim().toLowerCase();
    if (!q) return true;
    return String(d.name || "").toLowerCase().includes(q) || String(d.path || "").toLowerCase().includes(q);
  });
  const hiddenCurrent = !!hiddenFlags[current];

  function toggleWsPop() {
    const open = wsPopOpen;
    closeAllMenus();
    if (!open) {
      setWsPopOpen(true);
      if (wsDir) void refreshLibrary();
    }
  }
  function toggleMenu(name: "edit" | "present" | "more") {
    const open = name === "edit" ? editMenuOpen : name === "present" ? presentMenuOpen : moreMenuOpen;
    closeAllMenus();
    if (open) return;
    if (name === "edit") setEditMenuOpen(true);
    else if (name === "present") setPresentMenuOpen(true);
    else setMoreMenuOpen(true);
  }
  function toggleSidePanel(mode: "narration" | "page") {
    closeAllMenus();
    if (sidePanel === mode) { setSidePanel(""); return; }
    if (leftPanel === "source") setLeftPanelMode("thumbs");
    if (mode === "narration") { openNarration(); } else setSidePanel("page");
  }
  function openSourcePanel() {
    closeAllMenus();
    setSidePanel("");
    setLeftPanelMode("source");
  }
  async function submitImportDialog() {
    if (importDialog.busy || importing) return;
    if (importDialog.source === "upload") { importFileRef.current?.click(); return; }
    const kind = detectImportKind(importDialog.addr) || importDialog.kind;
    setImportDialog((d) => ({ ...d, kind, busy: true, msg: "" }));
    const res = await importFromServer(kind, importDialog.addr);
    setImportDialog((d) => (res.ok ? { ...d, busy: false, open: false, msg: "" } : { ...d, busy: false, msg: res.error || "导入失败" }));
    if (res.ok) pushToast("ok", kind === "pptx" ? "PPTX 已导入" : "HTML 已导入");
  }
  async function handleImportFilePicked(file: File) {
    const kind = detectImportKind(file.name);
    if (!kind) {
      setImportDialog((d) => ({ ...d, busy: false, msg: "仅支持 .pptx 或 .html 文件" }));
      return;
    }
    setImportDialog((d) => ({ ...d, kind, busy: true, msg: "" }));
    const ok = kind === "pptx" ? await importPptx(file) : await importHtmlFile(file);
    if (ok) {
      setImportDialog((d) => ({ ...d, busy: false, open: false, msg: "" }));
      pushToast("ok", kind === "pptx" ? "PPTX 已导入" : "HTML 已导入");
    } else {
      setImportDialog((d) => ({ ...d, busy: false, msg: "导入失败（详情见页面提示）" }));
    }
  }
  async function runExportPrimary() {
    if (exportTab === "pptx") await exportDeck(exportDest);
    else if (exportTab === "pdf") await exportPdf(exportDest);
    else if (exportTab === "video") await exportVideo(exportDest);
    else await publishDeck(pubTarget !== "local", exportDest);
  }
  const exportPrimaryLabel = exportBusy
    ? (exportTab === "pptx" ? "导出中…" : exportTab === "pdf" ? "导出 PDF 中…" : exportTab === "video" ? "导出视频中…" : "发布中…")
    : exportTab === "pptx" ? "导出 PPTX" : exportTab === "pdf" ? "导出 PDF" : exportTab === "video" ? "导出视频" : pubTarget === "local" ? "生成站点" : "确认发布";
  function addMasterFromServer() {
    const raw = masterAddr.trim();
    if (!raw) return;
    const isUrl = /^https?:\/\//i.test(raw);
    const base = raw.split(/[?#]/)[0].split(/[\\/]/).filter(Boolean).pop() || "master.pptx";
    setTemplate(isUrl ? { name: base, sourceUrl: raw } : { name: base, sourcePath: raw });
    setMasterAddr("");
    setMasterServerOpen(false);
  }

  saveCurrentRef.current = saveCurrent;
  return (
    <>
    <div className={embedded ? "ppt-embedwrap" : "ppt-mask"} onClick={embedded ? undefined : onClose}>
      <div
        className={"ppt-panel" + (embedded ? " embedded" : "") + " ppt-m-" + mobileTab}
        {...floatProps}
        onClick={(e: any) => e.stopPropagation()}
        style={{ fontFamily: "inherit" }}
      >
        <div className="ppt-shell">
        <div className="ppt-head" data-ext-float-drag="1">
          <div className="ppt-menuhost ppt-ws-only">
            <button type="button" className="ppt-hbtn" aria-label={"工作区：" + (wsDir || cwd || "未选择")} title={"工作区：" + (wsDir || cwd || "未选择")} onClick={toggleWsPop}>
              <Ic name="folder" size={15} /><span className="ppt-hbtn-label">{wsDisplayName}</span><Ic name="chevron-down" size={13} />
            </button>
            {wsPopOpen ? (
              <div className="ppt-menu left ppt-wspop" onClick={(e: any) => e.stopPropagation()}>
                <div className="ppt-ws-head">
                  <div className="ppt-ws-title"><b>工作区</b><span className="ppt-ws-path">{wsDir || cwd || "未选择工作区"}</span></div>
                  <button type="button" className="ppt-sbtn" onClick={() => setWsAdding((v) => !v)}>管理…</button>
                </div>
                <div className="ppt-ws-chips">
                  {workspaces.map((d) => (
                    <button key={d} type="button" title={d} className={"ppt-ws-chip" + (d === wsDir ? " on" : "")} onClick={() => { setWsDir(d); setWsQuery(""); }}>{workspaceNameFromPath(d, d)}</button>
                  ))}
                  <button type="button" className="ppt-ws-chip add" onClick={() => setWsAdding((v) => !v)}>＋ 添加工作区</button>
                </div>
                {wsAdding ? (
                  <div className="ppt-ws-addrow">
                    <input className="ppt-input" placeholder="/path/to/workspace" value={wsPath} onChange={(e: any) => setWsPath((e.target as HTMLInputElement).value)} onKeyDown={(e: any) => { if (e.key === "Enter") void addWorkspace(); }} />
                    <button type="button" className="ppt-sbtn" onClick={() => void addWorkspace()}>添加</button>
                  </div>
                ) : null}
                <div className="ppt-ws-searchrow"><Ic name="search" size={14} /><input placeholder="搜索当前工作区中的演示…" value={wsQuery} onChange={(e: any) => setWsQuery((e.target as HTMLInputElement).value)} /></div>
                <div className="ppt-ws-sec"><span>当前工作区演示</span><span>{wsDecks.length} 份</span></div>
                <div className="ppt-ws-list">
                  {libBusy ? <div className="ppt-muted" style={{ padding: "8px 6px" }}>扫描中…</div> : null}
                  {!libBusy && !wsDecks.length ? <div className="ppt-muted" style={{ padding: "8px 6px" }}>当前工作区还没有演示</div> : null}
                  {wsDecks.map((d) => (
                    <button key={d.path} type="button" title={d.path} className={"ppt-ws-item" + (d.path === activeDeckPath ? " on" : "")} onClick={() => { setWsPopOpen(false); setMobileTab("preview"); void loadDeck(d.path); }}>
                      <span className="ppt-ws-ico"><Ic name="file" size={14} /></span>
                      <span className="ppt-ws-main"><b>{String(d.name || "").replace(/\.ppt\.html$/i, "")}</b><small>{Number(d.slides) || 0} 页{formatDeckTime(d.mtime) ? " · " + formatDeckTime(d.mtime) : ""}{d.narration ? " · 有解说" : ""}{d.audio ? " · 有语音" : ""}</small></span>
                      {d.path === activeDeckPath ? <span className="ppt-ws-chk"><Ic name="check" size={14} /></span> : null}
                    </button>
                  ))}
                </div>
                <div className="ppt-ws-foot">
                  <button type="button" className="ppt-sbtn primary" onClick={() => { setWsPopOpen(false); openNewDialog(); }}><Ic name="plus" size={12} />新建</button>
                  <button type="button" className="ppt-sbtn" title="导入演示（本地上传或服务端文件）" onClick={() => { setWsPopOpen(false); openImportDialog(); }}><Ic name="upload" size={12} />导入</button>
                  <span style={{ flex: 1 }} />
                  <button type="button" className="ppt-sbtn" title="加载示例" onClick={() => { setWsPopOpen(false); void loadDemo(); }}><Ic name="film" size={12} /></button>
                  {activeDeckPath ? <button type="button" className="ppt-sbtn" title="在文件夹中显示" onClick={() => { setWsPopOpen(false); openFolderInApp(dirnameOfPath(activeDeckPath)); }}><Ic name="folder" size={12} /></button> : null}
                  <button type="button" className="ppt-sbtn" title="工具链状态" onClick={() => { setWsPopOpen(false); setToolchainOpen(true); }}><Ic name="settings" size={12} /></button>
                  <button type="button" className="ppt-sbtn" title="重新扫描当前工作区" disabled={libBusy} onClick={() => void refreshLibrary()}><Ic name="refresh" size={12} /></button>
                </div>
              </div>
            ) : null}
          </div>
          <div className="ppt-v2-doc">
            <span className="ppt-v2-title" title={activeDeckPath || docTitle}>{docTitle}</span>
            {savingNow
              ? <span className="ppt-v2-save"><span className="ppt-spin" />保存中…</span>
              : anyDirty
                ? <><span className="ppt-v2-save dirty">未保存</span><button type="button" className="ppt-hbtn sm" onClick={saveCurrent}>保存</button></>
                : <span className="ppt-v2-save"><Ic name="check" size={12} />已保存</span>}
          </div>
          <button type="button" className="ppt-hbtn" aria-label="导入" title="导入演示（本地上传或服务端文件）" onClick={() => openImportDialog()}>
            <Ic name="upload" size={15} /><span className="ppt-hbtn-label">导入</span>
          </button>
          <div className="ppt-v2-spacer" />
          <div className="ppt-v2-actions">
            <button type="button" className={"ppt-hbtn ppt-act-rail" + (leftPanel === "thumbs" ? " active" : "")} aria-label="幻灯片导航" title="显示/收起幻灯片缩略图导航" onClick={() => { closeAllMenus(); if (leftPanel === "thumbs") setLeftPanelMode("hidden"); else setLeftPanelMode("thumbs"); }}><Ic name="panel-left" size={15} /><span className="ppt-hbtn-label">幻灯片</span></button>
            <button type="button" className={"ppt-hbtn ppt-act-secondary" + (sidePanel === "narration" ? " active" : "")} aria-label="解说词" title="解说词" onClick={() => toggleSidePanel("narration")}><Ic name="message" size={15} /><span className="ppt-hbtn-label">解说词</span></button>
            <button type="button" className={"ppt-hbtn ppt-act-secondary" + (sidePanel === "page" ? " active" : "")} aria-label="页面设置" title="页面设置" onClick={() => toggleSidePanel("page")}><Ic name="sliders" size={15} /><span className="ppt-hbtn-label">页面设置</span></button>
            <div className="ppt-menuhost ppt-act-edit">
              <button type="button" className={"ppt-hbtn" + (editMenuOpen ? " active" : "")} aria-label="编辑" title="编辑" onClick={() => toggleMenu("edit")}><Ic name="pen" size={15} /><span className="ppt-hbtn-label">编辑</span><Ic name="chevron-down" size={13} /></button>
              {editMenuOpen ? (
                <div className="ppt-menu right" onClick={(e: any) => e.stopPropagation()}>
                  <MenuItem icon="pen" title="可视化编辑当前页" sub="拖拽排版、文字与样式" disabled={!slideCount} onClick={() => { closeAllMenus(); void openWebEditor(); }} />
                  <MenuItem icon="file" title="编辑源码" sub="直接修改当前页 HTML" checked={leftPanel === "source"} onClick={() => { if (leftPanel === "source") { closeAllMenus(); setLeftPanelMode("thumbs"); } else openSourcePanel(); }} />
                  <MenuItem icon="history" title="历史版本…" sub="查看与恢复本页历史" disabled={!lazy || pageOpBusy || (!!slideSrc && slideSrc.dirty)} onClick={() => { closeAllMenus(); setPagePopOpen(false); void openWebEditor({ history: true }); }} />
                </div>
              ) : null}
            </div>
            <div className="ppt-menuhost ppt-compact-only">
              <button type="button" className={"ppt-hbtn" + (moreMenuOpen ? " active" : "")} aria-label="更多" title="更多" onClick={() => toggleMenu("more")}><Ic name="more" size={16} /><Ic name="chevron-down" size={13} /></button>
              {moreMenuOpen ? (
                <div className="ppt-menu right" onClick={(e: any) => e.stopPropagation()}>
                  <MenuItem icon="play" title="放映" sub="全屏演示，方向键 / 触屏翻页" disabled={!slideCount} onClick={() => { closeAllMenus(); startPresent(); }} />
                  <div className="ppt-menu-sep" />
                  <MenuItem icon="message" title="解说词" checked={sidePanel === "narration"} onClick={() => { closeAllMenus(); toggleSidePanel("narration"); }} />
                  <MenuItem icon="sliders" title="页面设置" checked={sidePanel === "page"} onClick={() => { closeAllMenus(); toggleSidePanel("page"); }} />
                  <div className="ppt-menu-sep" />
                  <MenuItem icon="pen" title="可视化编辑当前页" disabled={!slideCount} onClick={() => { closeAllMenus(); void openWebEditor(); }} />
                  <MenuItem icon="file" title="编辑源码" checked={leftPanel === "source"} onClick={() => { closeAllMenus(); if (leftPanel === "source") setLeftPanelMode("hidden"); else openSourcePanel(); }} />
                  <MenuItem icon="history" title="历史版本…" disabled={!lazy || pageOpBusy || (!!slideSrc && slideSrc.dirty)} onClick={() => { closeAllMenus(); setPagePopOpen(false); void openWebEditor({ history: true }); }} />
                  <div className="ppt-menu-sep" />
                  <MenuItem icon="settings" title="播放器库…" onClick={() => { closeAllMenus(); openPlayerLibrary(); }} />
                  <MenuItem icon="folder" title="工具链状态…" onClick={() => { closeAllMenus(); setToolchainOpen(true); }} />
                </div>
              ) : null}
            </div>
            <span style={{ width: 1, height: 20, background: "var(--border, #e0e0e0)", margin: "0 4px" }} />
            <button type="button" className="ppt-hbtn primary" onClick={startPresent} aria-label="放映" title="播放：全屏演示，方向键/触屏翻页，Esc 退出"><Ic name="play" size={14} /><span className="ppt-hbtn-label">放映</span></button>
            <div className="ppt-menuhost">
              <button type="button" className="ppt-hbtn primary" style={{ padding: "0 6px", marginLeft: -4 }} aria-label="选择放映播放器" title="选择放映播放器" onClick={() => toggleMenu("present")}><Ic name="chevron-down" size={13} /></button>
              {presentMenuOpen ? (
                <div className="ppt-menu right" onClick={(e: any) => e.stopPropagation()}>
                  <div className="ppt-menu-title">放映播放器</div>
                  {presentPlayerOptions.map((o) => (
                    <MenuItem key={o.id} title={o.label} checked={presentPlayerId === o.id} onClick={() => { patchPresentPlayer(o.id); setPresentMenuOpen(false); }} />
                  ))}
                  <div className="ppt-menu-sep" />
                  <MenuItem icon="settings" title="播放器库…" onClick={() => { closeAllMenus(); openPlayerLibrary(); }} />
                </div>
              ) : null}
            </div>
            <button type="button" className="ppt-hbtn outline" aria-label="导出" title="导出演示（下载或服务端文件）" disabled={!slideCount} onClick={() => openExportCenter("pptx")}>
              {exportBusy ? <span className="ppt-spin" /> : <Ic name="download" size={15} />}<span className="ppt-hbtn-label">导出</span>
            </button>
          </div>
          {!embedded && onClose ? <button type="button" className="ppt-x" aria-label="关闭" title="关闭" onClick={onClose}>✕</button> : null}
        </div>

        <div className="ppt-mobile-tabs" role="tablist" aria-label="HTML 演示面板">
          {embedded ? null : (
            <button type="button" role="tab" aria-selected={mobileTab === "lib"} className={"ppt-mtab" + (mobileTab === "lib" ? " on" : "")} onClick={() => { setMobileTab("lib"); closeAllMenus(); }}>演示库</button>
          )}
          <button type="button" role="tab" aria-selected={mobileTab === "edit"} className={"ppt-mtab" + (mobileTab === "edit" ? " on" : "")} onClick={() => { setMobileTab("edit"); closeAllMenus(); setLeftPanelMode("source"); }}>编辑</button>
          <button type="button" role="tab" aria-selected={mobileTab === "preview"} className={"ppt-mtab" + (mobileTab === "preview" ? " on" : "")} onClick={() => { setMobileTab("preview"); closeAllMenus(); if (leftPanel === "source") setLeftPanelMode("thumbs"); }}>预览</button>
          <button type="button" role="tab" aria-selected={mobileTab === "export"} className={"ppt-mtab" + (mobileTab === "export" ? " on" : "")} onClick={() => { setMobileTab("export"); closeAllMenus(); }}>导出</button>
        </div>

        <div className="ppt-body">
          {embedded ? null : (
            <>
              {libCollapsed ? (
                <aside className="ppt-lib-strip" aria-label="演示库">
                  <button type="button" className="ppt-icbtn" title="展开演示库" aria-label="展开演示库" onClick={() => toggleLibCollapsed(false)}><Ic name="chevrons-right" size={14} /></button>
                </aside>
              ) : null}
              <aside className={"ppt-lib" + (libCollapsed ? " collapsed" : "")}>
              <div className="ppt-lib-head">
                <span>演示库</span>
                <button type="button" className="ppt-icbtn" title="收起演示库" aria-label="收起演示库" onClick={() => toggleLibCollapsed(true)}><Ic name="chevrons-left" size={14} /></button>
              </div>
              <div className="ppt-lib-top">
                <input className="ppt-lib-input" placeholder="搜索演示…" value={libSearch} onChange={(e: any) => setLibSearch((e.target as HTMLInputElement).value)} />
                <button className="ppt-btn primary ppt-newbtn" onClick={openNewDialog}>＋ 新建演示</button>
                <div className="ppt-lib-row">
                  <select className="ppt-sel" value={wsDir} onChange={(e: any) => setWsDir((e.target as HTMLSelectElement).value)} title={wsDir}>
                    {workspaces.map((d) => <option key={d} value={d}>{d.split("/").filter(Boolean).pop() || d}</option>)}
                  </select>
                  <button className="ppt-btn" title="添加工作区" onClick={() => setWsAdding((v) => !v)}>+</button>
                </div>
                {wsAdding ? (
                  <div className="ppt-lib-row">
                    <input className="ppt-lib-input" placeholder="/path/to/workspace" value={wsPath} onChange={(e: any) => setWsPath((e.target as HTMLInputElement).value)} onKeyDown={(e: any) => { if (e.key === "Enter") addWorkspace(); }} />
                    <button className="ppt-btn" onClick={addWorkspace}>添加</button>
                  </div>
                ) : null}
                <div className="ppt-lib-filters">
                  <button className={"ppt-btn" + (libFilter === "all" ? " on" : "")} onClick={() => setLibFilter("all")}>全部</button>
                  <button className={"ppt-btn" + (libFilter === "narration" ? " on" : "")} onClick={() => setLibFilter("narration")}>有解说</button>
                  <button className={"ppt-btn" + (libFilter === "audio" ? " on" : "")} onClick={() => setLibFilter("audio")}>有语音</button>
                </div>
                <div className="ppt-lib-row">
                  <button type="button" className="ppt-btn" style={{ flex: 1, justifyContent: "center" }} onClick={() => openImportDialog()}><Ic name="upload" size={12} />导入</button>
                </div>
              </div>
              <div className="ppt-lib-list">
                {libBusy ? <div className="ppt-muted" style={{ padding: "8px 10px" }}>加载中…</div> : null}
                {filteredDecks.map((d) => (
                  <div key={d.path} className={"ppt-lib-item" + (d.path === deckPath ? " on" : "")} title={d.path} onClick={() => { void loadDeck(d.path); }}>
                    <div className="ppt-lib-name">{String(d.name).replace(/\.ppt\.html$/i, "")}</div>
                    <div className="ppt-lib-meta">{d.slides} 页 · {new Date(Number(d.mtime)).toLocaleDateString()} {d.narration ? "· 解说" : ""}{d.audio ? " · 语音" : ""}</div>
                    <button className="ppt-rename" title="重命名（同步移动资源目录并改写引用）" onClick={(e: any) => { e.stopPropagation(); void renameDeckFromLib(d); }}>✎</button>
                  </div>
                ))}
                {!filteredDecks.length && !libBusy ? <div className="ppt-muted" style={{ padding: "8px 10px" }}>没有 *.ppt.html</div> : null}
              </div>
              <div className="ppt-lib-foot">
                <div className="ppt-lib-chips">
                  {caps ? ([['工具链', caps.toolkit], ['TTS', caps.tts], ['ASR', caps.asr], ['Chrome', caps.chrome], ['ffmpeg', caps.ffmpeg], ['Video', caps.videoStudio], ['EdgeOne', caps.edgeone]] as Array<[string, boolean]>).map(([k, v]) => (
                    <span key={k} className={"ppt-cap" + (v ? " ok" : "")}>{k} {v ? "✓" : "✗"}</span>
                  )) : null}
                </div>
                <div className="ppt-lib-row">
                  <button className="ppt-btn" disabled={!filteredDecks.length} title="批量导出（下载 ZIP 或保存为服务端文件）" onClick={() => setBatchExportOpen(true)}><Ic name="download" size={12} />导出</button>
                  <button className="ppt-btn" title="刷新" onClick={() => refreshLibrary()}>⟳</button>
                </div>
                {libMsg ? <div className="ppt-msg err">{libMsg}</div> : null}
                {error ? <div className="ppt-msg err ppt-lib-err">{error}</div> : null}
                {batchMsg ? <div className="ppt-muted">{batchMsg}</div> : null}
              </div>
            </aside>
            </>
          )}
          <div className="ppt-work">
            <div className="ppt-mobile-export">
              <button type="button" className="ppt-hbtn outline" onClick={() => openImportDialog()}><Ic name="upload" size={15} />导入</button>
              <button type="button" className="ppt-hbtn outline" disabled={!slideCount} onClick={() => openExportCenter("pptx")}><Ic name="download" size={15} />导出</button>
            </div>

            <div className={"ppt-main" + (splitDragging ? " split-dragging" : "")} ref={pptMainRef} style={{ "--ppt-split-left": splitLeftPct + "%" } as any}>
              {leftPanel === "thumbs" ? (
                <aside className="ppt-rail" aria-label="幻灯片导航">
                  <div className="ppt-rail-head">
                    <span>幻灯片<span className="ppt-rail-count">{slideCount}</span></span>
                    <button type="button" className="ppt-icbtn" title="收起幻灯片导航" onClick={() => setLeftPanelMode("hidden")}><Ic name="chevrons-left" size={14} /></button>
                  </div>
                  <div className="ppt-rail-list" ref={railListRef} onScroll={onRailScroll}>
                    {Array.from({ length: slideCount }).map((_v, i) => {
                      const inWin = i >= thumbWin.start && i <= thumbWin.end;
                      const doc = inWin ? thumbDocFor(i) : "";
                      const h = !!hiddenFlags[i];
                      return (
                        <button key={i} type="button" className={"ppt-thumb-item" + (i === current ? " active" : "") + (h ? " is-hidden" : "")} title={(i + 1) + ". " + (briefs[i] || "")} onClick={() => { setSlideIndex(i); setPagePopOpen(false); }}>
                          <span className="ppt-thumb-meta"><span className="ppt-thumb-num">{i + 1}</span>{h ? <span className="ppt-thumb-hidden"><Ic name="eye-off" size={12} /></span> : null}</span>
                          <span className="ppt-thumb-clip">
                            {doc
                              ? <iframe className="ppt-thumb-frame" title="" srcDoc={doc} sandbox="allow-same-origin" tabIndex={-1} aria-hidden="true" scrolling="no" style={{ width: slideBaseW + "px", height: Math.round(slideBaseW * 9 / 16) + "px", transform: `scale(${THUMB_W / slideBaseW})` }} />
                              : <span className="ppt-thumb-ph" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="ppt-rail-foot">
                    <button type="button" className="ppt-rail-new" disabled={pageOpBusy} onClick={() => void runPageOp("new")}><Ic name="plus" size={14} />新建页</button>
                  </div>
                </aside>
              ) : null}

              {leftPanel === "source" ? (
                <>
                  <div className="ppt-left ppt-source-pane">
                    {lazy ? (
                      <div className="ppt-source-inner">
                        <div className="ppt-source-head">
                          <b>源码</b>
                          <span className="muted">第 {current + 1} 页 · 共 {lazy.manifest.slideCount} 页{lazy.manifest.bytes ? " · " + fmtBytes(lazy.manifest.bytes) : ""}</span>
                          <button type="button" className="ppt-icbtn" title="关闭源码" onClick={() => setLeftPanelMode("thumbs")}><Ic name="x" size={14} /></button>
                        </div>
                        <textarea
                          className="ppt-ta"
                          style={{ flex: 1, minHeight: 120, width: "100%" }}
                          spellCheck={false}
                          value={slideSrc ? slideSrc.html : ""}
                          placeholder="当前页源码加载中…"
                          onChange={(e: any) => {
                            const v = (e.target as HTMLTextAreaElement).value;
                            setSlideSrc((p) => (p && p.index === current ? { ...p, html: v, dirty: true, msg: "" } : p));
                          }}
                        />
                        <div className="ppt-source-foot">
                          <button type="button" className="ppt-btn primary" disabled={!slideSrc || !slideSrc.dirty || !!slideSrc.saving} onClick={saveSlideSrc}>
                            {slideSrc?.saving ? "保存中…" : "保存当前页"}
                          </button>
                          <button type="button" className="ppt-btn" onClick={editFullHtml}>加载完整 HTML 源码编辑</button>
                          <button type="button" className="ppt-btn" disabled={!slideCount || !!slideSrc?.dirty} title={slideSrc?.dirty ? "请先保存当前页源码修改" : "可视化网页编辑当前页（GrapesJS）"} onClick={() => { void openWebEditor(); }}>可视化编辑</button>
                          {slideSrc?.msg ? <span className="ppt-muted">{slideSrc.msg}</span> : null}
                          <span className="ppt-source-hint">保存只替换该页内容；请勿改写 CSS 变量图片引用。</span>
                        </div>
                      </div>
                    ) : (
                      <div className="ppt-source-inner">
                        <div className="ppt-source-head">
                          <b>源码</b>
                          <span className="muted">整文模式 · 共 {slideCount} 页</span>
                          {hiddenFlags[current] ? <span className="ppt-hidden-tag">已隐藏</span> : null}
                          <button type="button" className="ppt-icbtn" title="关闭源码" onClick={() => setLeftPanelMode("thumbs")}><Ic name="x" size={14} /></button>
                        </div>
                        <div className="ppt-source-modebar">
                          <button type="button" className="ppt-btn" disabled={!slideCount} title="可视化网页编辑当前页（GrapesJS）" onClick={() => { void openWebEditor(); }}><Ic name="pen" size={12} />可视化编辑</button>
                          <button type="button" className="ppt-btn" disabled={!deckPath || !slideCount} title={!deckPath ? "当前演示未关联文件，无法切回单页模式" : "切回单页模式（按页加载并编辑源码）"} onClick={() => { void switchToSinglePage(); }}>切回单页模式</button>
                          <span className="ppt-muted">整文模式 · 共 {slideCount} 页</span>
                          <button type="button" className="ppt-btn primary" disabled={!dirty} onClick={() => void saveNow()}>保存</button>
                        </div>
                        <textarea ref={taRef} className="ppt-ta" spellCheck={false} value={html} onChange={(e: any) => { setHtml((e.target as HTMLTextAreaElement).value); setSlideIndex(0); setDirty(true); }} />
                      </div>
                    )}
                  </div>
                  <div
                    className={"ppt-splitter" + (splitDragging ? " on" : "")}
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="调整源码与预览区域宽度"
                    aria-valuemin={SPLIT_MIN_PCT}
                    aria-valuemax={SPLIT_MAX_PCT}
                    aria-valuenow={Math.round(splitLeftPct)}
                    tabIndex={0}
                    title="拖动调整宽度，双击恢复默认；←/→ 微调"
                    onPointerDown={startSplitDrag}
                    onDoubleClick={resetSplitLeft}
                    onKeyDown={onSplitKeyDown}
                  />
                </>
              ) : null}

              <main className="ppt-stage" aria-label="幻灯片预览">
                {(error || stale) ? (
                  <div className="ppt-stage-banners">
                    {error ? <div className="ppt-stage-banner err"><Ic name="x" size={14} /><span>{error}</span><button type="button" className="ppt-icbtn" title="关闭" onClick={() => setError("")}><Ic name="x" size={12} /></button></div> : null}
                    {stale ? <div className="ppt-stage-banner warn"><span>文件已更新</span><button type="button" className="ppt-sbtn" onClick={() => void reloadDeck()}>重新载入</button></div> : null}
                  </div>
                ) : null}
                {slideCount ? (
                  <>
                    <button type="button" className="ppt-stage-arrow left" disabled={current <= 0} title="上一页" onClick={() => setSlideIndex(current - 1)}><Ic name="chevron-left" size={18} /></button>
                    <button type="button" className="ppt-stage-arrow right" disabled={current >= slideCount - 1} title="下一页" onClick={() => setSlideIndex(current + 1)}><Ic name="chevron-right" size={18} /></button>
                  </>
                ) : null}
                <div className="ppt-framewrap" ref={wrapRef}>
                  {slideCount ? (
                    <iframe
                      ref={iframeRef}
                      className="ppt-frame"
                      title="slide preview"
                      sandbox="allow-same-origin"
                      style={{ width: previewW ? previewW + "px" : "100%", height: frameHeight }}
                      srcDoc={lazy
                        ? (lazyPreviewShell || `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;font:14px sans-serif;color:#8a94a8;background:#fff}</style></head><body>加载第 ${current + 1} 页…</body></html>`)
                        : resolvePreviewAssetUrls(html, deckPath) + `<style id="__ppt_preview__">${PREVIEW_CSS}</style>`}
                      onLoad={() => {
                        fillLazySlot(iframeRef.current?.contentDocument, current);
                        applyPreview();
                      }}
                    />
                  ) : (
                    <div className="ppt-empty">
                      <div className="ppt-empty-card">
                        <h2>开始制作演示</h2>
                        <p>新建、导入 PPTX 或选择一个 HTML 演示文件开始。</p>
                        <div className="ppt-empty-actions">
                          <button type="button" className="ppt-hbtn primary" onClick={openNewDialog}><Ic name="plus-doc" size={14} />新建演示</button>
                          <button type="button" className="ppt-hbtn outline" onClick={() => openImportDialog()}><Ic name="upload" size={14} />导入</button>
                          <button type="button" className="ppt-hbtn" onClick={() => void loadDemo()}>加载示例</button>
                        </div>
                      </div>
                    </div>
                  )}
                  {hiddenCurrent ? <span className="ppt-hidden-badge">本页已隐藏（放映/导出时跳过）</span> : null}
                </div>
                {slideCount ? (
                  <div className="ppt-pagepill">
                    <button type="button" className="ppt-pill-arrow" disabled={current <= 0} title="上一页" onClick={() => setSlideIndex(current - 1)}><Ic name="chevron-left" size={14} /></button>
                    <button type="button" className={"ppt-pill-mid" + (pagePopOpen ? " open" : "")} title="页面列表与操作" onClick={(e: any) => { e.stopPropagation(); closeAllMenus(); setPagePopOpen((v) => !v); }}>
                      <span>第 <b>{current + 1}</b> / <span className="total">{slideCount}</span> 页</span><Ic name="chevron-down" size={12} />
                    </button>
                    <button type="button" className="ppt-pill-arrow" disabled={current >= slideCount - 1} title="下一页" onClick={() => setSlideIndex(current + 1)}><Ic name="chevron-right" size={14} /></button>
                  </div>
                ) : null}
                {pagePopOpen ? (
                  <div className="ppt-pagepop" onClick={(e: any) => e.stopPropagation()}>
                    <div className="ppt-pagepop-list">
                      {Array.from({ length: slideCount }).map((_v, i) => (
                        <button key={i} type="button" className={"ppt-pagepop-item" + (i === current ? " active" : "") + (hiddenFlags[i] ? " is-hidden" : "")} onClick={() => { setSlideIndex(i); setPagePopOpen(false); }}>
                          <span className="n">{i + 1}</span>
                          <span className="t">{briefs[i] ? String(briefs[i]).slice(0, 80) : `第 ${i + 1} 页`}</span>
                          {hiddenFlags[i] ? <span className="hidden-ic"><Ic name="eye-off" size={12} /></span> : null}
                        </button>
                      ))}
                    </div>
                    <div className="ppt-pagepop-foot">
                      <button type="button" disabled={pageOpBusy || !slideCount} onClick={() => { void runPageOp("new"); }}><Ic name="plus" size={12} />新建页</button>
                      <button type="button" disabled={pageOpBusy || !slideCount} onClick={() => { void runPageOp("duplicate"); }}>复制页</button>
                      <button type="button" disabled={pageOpBusy || !slideCount} onClick={() => { void runPageOp("visibility", { hidden: !hiddenFlags[current] }); }}><Ic name="eye-off" size={12} />{hiddenFlags[current] ? "取消隐藏" : "隐藏页"}</button>
                      {pageDelConfirm ? (
                        <>
                          <button type="button" className="danger" disabled={pageOpBusy} onClick={() => { setPageDelConfirm(false); void runPageOp("delete"); }}>确认删除</button>
                          <button type="button" onClick={() => setPageDelConfirm(false)}>取消</button>
                        </>
                      ) : (
                        <button type="button" className="danger" disabled={pageOpBusy || slideCount <= 1 || (!!slideSrc && slideSrc.dirty)} title="删除当前页" onClick={() => setPageDelConfirm(true)}>删除页</button>
                      )}
                      <button type="button" disabled={!lazy || pageOpBusy || (!!slideSrc && slideSrc.dirty)} title="查看/恢复当前页历史版本" onClick={() => { setPagePopOpen(false); void openWebEditor({ history: true }); }}><Ic name="history" size={12} />历史版本</button>
                    </div>
                  </div>
                ) : null}
              </main>

              {sidePanel ? (
                <aside className="ppt-pane" aria-label={sidePanel === "narration" ? "解说词" : "页面设置"}>
                  <div className="ppt-pane-head">
                    <b>{sidePanel === "narration" ? "解说词" : "页面设置"}</b>
                    <span className="sub">{sidePanel === "narration" ? "随页面切换" : "页眉 · 页脚 · 背景 · 页码"}</span>
                    <button type="button" className="ppt-icbtn" title="关闭" onClick={() => setSidePanel("")}><Ic name="x" size={14} /></button>
                  </div>
                  {sidePanel === "page" ? (
                    <PageSetupPanel
                      key={(deckPath || lazy?.path || "") + ":" + current}
                      deckPath={deckPath || lazy?.path || ""}
                      index={current}
                      slideCount={slideCount}
                      slideHtml={pageSetupSlideHtml}
                      supported={!!status?.elements}
                      onChanged={reloadDeckKeepIndex}
                    />
                  ) : (
                    <div className="ppt-pane-body ppt-dock-body">
                      {narration ? (
                        <>
                          <div className="ppt-narr-head">
                            <button type="button" className="ppt-btn" disabled={current <= 0} onClick={() => setSlideIndex(current - 1)}><Ic name="chevron-left" size={12} /></button>
                            <b>第 {current + 1} 页 / 共 {narration.slides.length} 页</b>
                            <button type="button" className="ppt-btn" disabled={current >= narration.slides.length - 1} onClick={() => setSlideIndex(current + 1)}><Ic name="chevron-right" size={12} /></button>
                            <label>时长 <input type="number" min={0} step={0.5} value={ns.durationMs ? ns.durationMs / 1000 : ""} placeholder="自动"
                              onChange={(e: any) => patchNarr(current, { durationMs: Math.round(Number((e.target as HTMLInputElement).value) * 1000) || 0 })} /> s</label>
                          </div>
                          <div className="ppt-narr-head">
                            <span className="ppt-chip" title={curRec?.src ? `音频：${curRec.src}` : "未录制，使用 TTS 自动生成"}>
                              来源：{curRec?.source === "record" ? "用户录制" : curRec?.source === "upload" ? "附加文件" : "TTS 自动生成"}
                              {curRec?.audioDuration ? ` · ${(curRec.audioDuration / 1000).toFixed(1)}s` : ""}
                              {curRec?.src ? ` · ${curRec.src.split("/").pop()}` : ""}
                            </span>
                          </div>
                          <div className="ppt-narr-actions">
                            <button type="button" className="ppt-btn" onClick={() => void previewNarration()} title={curRec?.src ? "试听当前页录音/音频" : "生成并试听 TTS"}><Ic name="play" size={12} />{curRec?.src ? "试听" : "试听 TTS"}</button>
                            {recState === "recording" ? (
                              <button type="button" className="ppt-btn primary" onClick={stopRecording}><Ic name="square" size={12} />停止录制（{(recElapsedMs / 1000).toFixed(1)}s）</button>
                            ) : (
                              <button type="button" className="ppt-btn" disabled={recBusy || status?.recording === false} onClick={() => void startRecording()}><Ic name="mic" size={12} />录制本页</button>
                            )}
                            <button type="button" className="ppt-btn" disabled={recBusy || !curRec} onClick={() => void clearRecording()} title="清除录制/附加音频并恢复为 TTS 自动生成（旧文件移入系统回收站）">恢复为 TTS / 清除</button>
                            <label className="ppt-btn">附加音频…<input type="file" accept="audio/*" style={{ display: "none" }}
                              onChange={(e: any) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) void uploadAudio(current, f); e.target.value = ""; }} /></label>
                            <button type="button" className="ppt-btn" disabled={recBusy} onClick={() => void attachAudioFromServer(current)} title="从服务端路径或 URL 附加音频"><Ic name="link" size={12} />服务端地址…</button>
                            <button type="button" className="ppt-btn" disabled={recBusy} onClick={() => setAudioExportOpen(true)} title="导出当前页音频（下载或服务端文件）"><Ic name="download" size={12} />导出</button>
                          </div>
                          <div className="ppt-muted">已录制/附加的音频优先使用；没有录制时按下方解说词自动生成 TTS。可先「试听 TTS」，不满意再自行录制，录制后可随时恢复为 TTS。</div>
                          {status && status.recording === false ? <div className="ppt-msg warn">当前 @aiti-ai/ppt-deck 版本过旧（不支持 &lt;ppt-narration&gt;），请升级工具包后再录音。</div> : null}
                          <textarea className="ppt-narr-ta" value={ns.text || ""} placeholder="第 N 页解说词；断句点写 [[pause 1.5]]"
                            onChange={(e: any) => patchNarr(current, { text: (e.target as HTMLTextAreaElement).value })} />
                          {ns.subtitle ? <div className="ppt-muted">字幕：{ns.subtitle}</div> : null}
                          {asrAsk && asrAsk.index === current ? (
                            <div className="ppt-narr-actions">
                              <span className="ppt-muted">是否用 ASR 识别这段音频的文字？</span>
                              <button type="button" className="ppt-btn primary" disabled={asrBusy} onClick={runAsr}>{asrBusy ? "识别中…" : "识别为字幕"}</button>
                              <button type="button" className="ppt-btn" onClick={() => setAsrAsk(null)}>跳过</button>
                            </div>
                          ) : null}
                          <div className="ppt-narr-actions">
                            <button type="button" className="ppt-btn" onClick={() => setNarration(normalizeNarration(lazyRef.current ? lazyAutoNarration(lazyRef.current.manifest) : autoNarration(html), slideCount))}>重新生成全部</button>
                            <button type="button" className="ppt-btn" onClick={() => {
                              const lz = lazyRef.current;
                              if (lz) {
                                applyManifestNarrations(lz.manifest);
                              } else {
                                const parsed = parseNarrationsFromHtml(html);
                                narrationsRef.current = parsed;
                                setNarrations(parsed);
                                setNarration(narrationModelFromHtml(html));
                              }
                            }}>重新读取</button>
                            <button type="button" className="ppt-btn primary" disabled={narrAiBusy} title="用 AI 根据本页内容改写成自然口语演说词（表格会归纳结论，不逐格念）" onClick={() => aiOptimizeNarration("current")}><Ic name="sparkles" size={12} />{narrAiBusy ? "AI 优化中…" : "AI 优化本页"}</button>
                            <button type="button" className="ppt-btn" disabled={narrAiBusy} title="用 AI 重写全部页的解说词" onClick={() => aiOptimizeNarration("all")}>AI 优化全部</button>
                            <button type="button" className="ppt-btn primary" onClick={saveNarration}>保存解说词</button>
                            <span className="ppt-muted">{narrMsg}</span>
                          </div>
                        </>
                      ) : <div className="ppt-muted">无解说词</div>}
                    </div>
                  )}
                </aside>
              ) : null}
            </div>

            <div className="ppt-ai">
              <div className="ppt-ai-inner">
                <span className="ppt-ai-mark"><Ic name="sparkles" size={15} />AI</span>
                <PptScopePicker scope={aiScope} current={current} total={slideCount} onChange={(next) => setAiScope(next)} />
                <PptAiComposer
                  surface="aiti-ppt-main"
                  cwd={aiAttachCwd}
                  busy={aiBusy}
                  disabled={!slideCount}
                  placeholder={slideCount ? "告诉 AI 怎么改，支持图片与附件" : "打开或新建演示后，可让 AI 帮你修改"}
                  onSubmit={(text, images) => sendToAi({ text, images })}
                />
              </div>
            </div>
          </div>
        </div>

        <div className="ppt-toasts" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={"ppt-toast " + t.kind} role={t.kind === "err" ? "alert" : "status"}>
              <span className="ppt-toast-msg">{t.text}</span>
              {t.actions ? t.actions.map((a, i) => <button key={i} type="button" className="ppt-toast-act" onClick={a.onClick}>{a.label}</button>) : null}
              <button type="button" className="ppt-toast-x" title="关闭" onClick={() => dismissToast(t.id)}><Ic name="x" size={12} /></button>
            </div>
          ))}
        </div>

        {batchExportOpen ? (
          <div className="ppt-dlg-mask" onClick={() => setBatchExportOpen(false)}>
            <div className="ppt-dlg" role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} onClick={(e: any) => e.stopPropagation()} onKeyDown={(e: any) => { if (e.key === "Escape") { e.stopPropagation(); setBatchExportOpen(false); } }}>
              <div className="ppt-dlg-head">
                <b>批量导出</b>
                <span className="ppt-dlg-sub">选择下载还是服务端文件</span>
                <button type="button" className="ppt-icbtn" title="关闭" onClick={() => setBatchExportOpen(false)}><Ic name="x" size={14} /></button>
              </div>
              <div className="ppt-dlg-body">
                <div className="ppt-dlg-section">
                  <div className="ppt-dlg-label">导出方式（共 {filteredDecks.length} 份演示）</div>
                  <div className="ppt-radio-cards">
                    <button type="button" className="ppt-radio-card" style={{ textAlign: "left", color: "inherit", font: "inherit" }} onClick={() => { setBatchExportOpen(false); void exportAllZip(); }}>
                      <Ic name="download" size={16} /><span><b>下载 ZIP 压缩包</b><small>所有演示打包为一个 zip，由浏览器直接下载</small></span>
                    </button>
                    <button type="button" className="ppt-radio-card" style={{ textAlign: "left", color: "inherit", font: "inherit" }} onClick={() => { setBatchExportOpen(false); void exportAll(); }}>
                      <Ic name="folder" size={16} /><span><b>保存为服务端文件</b><small>在每个演示所在目录导出对应的 .pptx 文件</small></span>
                    </button>
                  </div>
                </div>
              </div>
              <div className="ppt-dlg-foot">
                <button type="button" className="ppt-sbtn" onClick={() => setBatchExportOpen(false)}>取消</button>
              </div>
            </div>
          </div>
        ) : null}

        {audioExportOpen ? (
          <div className="ppt-dlg-mask" onClick={() => setAudioExportOpen(false)}>
            <div className="ppt-dlg" role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} onClick={(e: any) => e.stopPropagation()} onKeyDown={(e: any) => { if (e.key === "Escape") { e.stopPropagation(); setAudioExportOpen(false); } }}>
              <div className="ppt-dlg-head">
                <b>导出当前页音频</b>
                <span className="ppt-dlg-sub">选择下载还是服务端文件</span>
                <button type="button" className="ppt-icbtn" title="关闭" onClick={() => setAudioExportOpen(false)}><Ic name="x" size={14} /></button>
              </div>
              <div className="ppt-dlg-body">
                <div className="ppt-dlg-section">
                  <div className="ppt-radio-cards">
                    <button type="button" className="ppt-radio-card" style={{ textAlign: "left", color: "inherit", font: "inherit" }} onClick={() => { setAudioExportOpen(false); void exportNarrationAudio("download"); }}>
                      <Ic name="download" size={16} /><span><b>下载</b><small>由浏览器直接下载当前页音频文件</small></span>
                    </button>
                    <button type="button" className="ppt-radio-card" style={{ textAlign: "left", color: "inherit", font: "inherit" }} onClick={() => { setAudioExportOpen(false); void exportNarrationAudio("server"); }}>
                      <Ic name="folder" size={16} /><span><b>服务端文件</b><small>保存到当前演示所在的服务端目录</small></span>
                    </button>
                  </div>
                </div>
              </div>
              <div className="ppt-dlg-foot">
                <button type="button" className="ppt-sbtn" onClick={() => setAudioExportOpen(false)}>取消</button>
              </div>
            </div>
          </div>
        ) : null}

        {importDialog.open ? (
          <div className="ppt-dlg-mask" onClick={() => { if (!importDialog.busy && !importing) setImportDialog((d) => ({ ...d, open: false })); }}>
            <div className="ppt-dlg" role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} onClick={(e: any) => e.stopPropagation()} onKeyDown={(e: any) => { if (e.key === "Escape" && !importDialog.busy && !importing) { e.stopPropagation(); setImportDialog((d) => ({ ...d, open: false })); } }}>
              <div className="ppt-dlg-head">
                <b>导入演示</b>
                <span className="ppt-dlg-sub">本地上传或服务端文件</span>
                <button type="button" className="ppt-icbtn" title="关闭" disabled={importDialog.busy || importing} onClick={() => setImportDialog((d) => ({ ...d, open: false }))}><Ic name="x" size={14} /></button>
              </div>
              <div className="ppt-dlg-body">
                <div className="ppt-dlg-section">
                  <div className="ppt-dlg-label">文件来源</div>
                  <div className="ppt-seg">
                    <button type="button" className={importDialog.source === "upload" ? "on" : ""} onClick={() => setImportDialog((d) => ({ ...d, source: "upload", msg: "" }))}><Ic name="upload" size={14} />本地上传</button>
                    <button type="button" className={importDialog.source === "server" ? "on" : ""} onClick={() => setImportDialog((d) => ({ ...d, source: "server", msg: "" }))}><Ic name="folder" size={14} />服务端文件</button>
                  </div>
                </div>
                {importDialog.source === "upload" ? (
                  <div className="ppt-dlg-section">
                    <input ref={importFileRef} type="file" accept=".pptx,.html,.htm,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/html" style={{ display: "none" }}
                      onChange={(e: any) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) void handleImportFilePicked(f); e.target.value = ""; }} />
                    <button type="button" className="ppt-dropzone" disabled={importDialog.busy || importing} onClick={() => importFileRef.current?.click()}
                      onDragOver={(e: any) => e.preventDefault()}
                      onDrop={(e: any) => { e.preventDefault(); const f = e.dataTransfer?.files?.[0]; if (f && !importDialog.busy && !importing) void handleImportFilePicked(f); }}>
                      <Ic name="upload" size={22} />
                      <b>{importDialog.busy || importing ? "导入中…" : "点击选择或拖拽 .pptx / .html 文件到此处"}</b>
                      <small>支持 .pptx（转为可编辑 HTML）与 .html / .htm（导入到工作区）</small>
                    </button>
                  </div>
                ) : (
                  <div className="ppt-dlg-section">
                    <div className="ppt-dlg-label">服务端文件 <span className="opt">服务器上的文件路径或 URL</span></div>
                    <div className="ppt-pathrow">
                      <input className="ppt-input" value={importDialog.addr}
                        placeholder="/path/to/deck.pptx 或 .html / https://…/deck.pptx"
                        onChange={(e: any) => {
                          const v = (e.target as HTMLInputElement).value;
                          const detected = detectImportKind(v);
                          setImportDialog((d) => ({ ...d, addr: v, msg: "", ...(detected ? { kind: detected } : {}) }));
                        }}
                        onKeyDown={(e: any) => { if (e.key === "Enter" && !importDialog.busy && !importing) { e.preventDefault(); void submitImportDialog(); } }} />
                    </div>
                    <div className="ppt-dlg-label" style={{ marginTop: 10 }}>文件类型</div>
                    <div className="ppt-seg">
                      <button type="button" className={importDialog.kind === "pptx" ? "on" : ""} onClick={() => setImportDialog((d) => ({ ...d, kind: "pptx", msg: "" }))}>PPTX</button>
                      <button type="button" className={importDialog.kind === "html" ? "on" : ""} onClick={() => setImportDialog((d) => ({ ...d, kind: "html", msg: "" }))}>HTML</button>
                    </div>
                    <div className="ppt-dlg-hint">由 pi-web 服务端读取该路径（或拉取 URL）后直接导入；按扩展名自动识别，也可手动指定类型。</div>
                  </div>
                )}
                <div className="ppt-dlg-hint">PPTX 会转换为可编辑 HTML 并保存到当前工作区；HTML 直接导入到当前工作区并打开。</div>
                {importDialog.msg ? <div className="ppt-dlg-hint err">{importDialog.msg}</div> : null}
              </div>
              <div className="ppt-dlg-foot">
                <button type="button" className="ppt-sbtn" disabled={importDialog.busy || importing} onClick={() => setImportDialog((d) => ({ ...d, open: false }))}>取消</button>
                <button type="button" className="ppt-sbtn primary" disabled={importDialog.busy || importing || (importDialog.source === "server" && !importDialog.addr.trim())}
                  onClick={() => { if (importDialog.source === "upload") importFileRef.current?.click(); else void submitImportDialog(); }}>
                  {importDialog.busy || importing ? "导入中…" : importDialog.source === "server" ? "从服务端导入" : "选择文件并上传"}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {exportCenter.open ? (
          <div className="ppt-dlg-mask" onClick={() => { if (!exportBusy) setExportCenter((c) => ({ ...c, open: false })); }}>
            <div className="ppt-dlg wide" role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} onClick={(e: any) => e.stopPropagation()} onKeyDown={(e: any) => { if (e.key === "Escape" && !exportBusy) { e.stopPropagation(); setExportCenter((c) => ({ ...c, open: false })); } }}>
              <div className="ppt-dlg-head">
                <b>{exportTab === "site" ? "生成站点 / 发布" : "导出演示"}</b>
                <span className="ppt-dlg-sub">格式、选项与保存位置</span>
                <button type="button" className="ppt-icbtn" title="关闭" disabled={exportBusy} onClick={() => setExportCenter((c) => ({ ...c, open: false }))}><Ic name="x" size={14} /></button>
              </div>
              <div className="ppt-dlg-tabs" role="tablist" aria-label="导出格式">
                {([["pptx", "PPTX"], ["pdf", "PDF"], ["video", "视频"], ["site", "网站"]] as Array<[typeof exportTab, string]>).map(([id, label]) => (
                  <button key={id} type="button" role="tab" aria-selected={exportTab === id} className={"ppt-dlg-tab" + (exportTab === id ? " on" : "")} disabled={exportBusy} onClick={() => setExportCenter((c) => ({ ...c, tab: id }))}>{label}</button>
                ))}
              </div>
              <div className="ppt-dlg-body">
                {exportTab === "pptx" ? (
                  <div className="ppt-dlg-section">
                    <div className="ppt-dlg-label">导出模式</div>
                    <div className="ppt-radio-cards">
                      <label className={"ppt-radio-card" + (mode === "editable" ? " on" : "")}>
                        <input type="radio" name="ppt-export-mode" checked={mode === "editable"} onChange={() => setMode("editable")} />
                        <span><b>可编辑 PPTX</b><small>原生文本、形状与表格</small></span>
                      </label>
                      <label className={"ppt-radio-card" + (mode === "image" ? " on" : "")}>
                        <input type="radio" name="ppt-export-mode" checked={mode === "image"} onChange={() => setMode("image")} />
                        <span><b>高保真图片版</b><small>逐页截图，还原度最高</small></span>
                      </label>
                    </div>
                    <div className="ppt-dlg-label" style={{ marginTop: 14 }}>PPTX 母版 <span className="opt">可选 · 二选一来源</span></div>
                    <div className="ppt-pathrow">
                      <span className="ppt-input" style={{ display: "inline-flex", alignItems: "center", color: template ? "var(--text, #1a1a1a)" : "var(--text-dim, #888)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{template ? template.name : "未选择母版"}</span>
                      {template ? <button type="button" className="ppt-sbtn" title="移除母版" onClick={() => setTemplate(null)}><Ic name="x" size={12} /></button> : null}
                      <label className="ppt-sbtn"><Ic name="upload" size={12} />本地文件<input type="file" accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" style={{ display: "none" }}
                        onChange={async (e: any) => { const f = (e.target as HTMLInputElement).files?.[0]; if (!f) return; const dataUrl = await readFile(f, "data"); setTemplate({ name: f.name, base64: dataUrl.split(",")[1] || "" }); e.target.value = ""; }} /></label>
                      <button type="button" className="ppt-sbtn" onClick={() => setMasterServerOpen((v) => !v)}><Ic name="link" size={12} />服务端地址</button>
                    </div>
                    {masterServerOpen ? (
                      <div className="ppt-pathrow" style={{ marginTop: 8 }}>
                        <input className="ppt-input" value={masterAddr} placeholder="/path/to/template.pptx 或 https://…/template.pptx" onChange={(e: any) => setMasterAddr((e.target as HTMLInputElement).value)} onKeyDown={(e: any) => { if (e.key === "Enter") { e.preventDefault(); addMasterFromServer(); } }} />
                        <button type="button" className="ppt-sbtn" disabled={!masterAddr.trim()} onClick={addMasterFromServer}>使用</button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {exportTab === "pdf" ? (
                  <div className="ppt-dlg-section">
                    <div className="ppt-dlg-label">PDF 模式</div>
                    <div className="ppt-radio-cards">
                      <label className={"ppt-radio-card" + (pdfMode === "formatted" ? " on" : "")}>
                        <input type="radio" name="pdf-export-mode" checked={pdfMode === "formatted"} onChange={() => setPdfMode("formatted")} />
                        <span><b>带格式 PDF</b><small>文本、矢量与链接可选中</small></span>
                      </label>
                      <label className={"ppt-radio-card" + (pdfMode === "image" ? " on" : "")}>
                        <input type="radio" name="pdf-export-mode" checked={pdfMode === "image"} onChange={() => setPdfMode("image")} />
                        <span><b>图片版 PDF</b><small>每页整图，最高保真</small></span>
                      </label>
                    </div>
                  </div>
                ) : null}
                {exportTab === "video" ? (
                  <div className="ppt-dlg-section">
                    <div className="ppt-dlg-label">视频导出</div>
                    <div className="ppt-dlg-hint" style={{ marginTop: 0 }}>通过 Video Studio 按页录制（带解说词与 TTS 音频），输出 MP4。导出耗时取决于页数与语音设置。</div>
                  </div>
                ) : null}
                {exportTab === "site" ? (
                  <div className="ppt-dlg-section">
                    <div className="ppt-dlg-label">站点设置</div>
                    <label className="ppt-optsrow"><span>导出音频</span><input type="checkbox" checked={exportOpts.voice} onChange={(e: any) => patchExportOptions({ voice: (e.target as HTMLInputElement).checked })} /></label>
                    <div className="ppt-optssub">勾选时用当前语音设置合成解说音频并内嵌到站点；取消则生成静音站点（有音频时播放器仍可手动切换语音）。</div>
                    <label className="ppt-optsrow" style={{ marginTop: 8 }}><span>全部内联为 data URL（单文件站点）</span><input type="checkbox" checked={exportOpts.inlineAssets} onChange={(e: any) => patchExportOptions({ inlineAssets: (e.target as HTMLInputElement).checked })} /></label>
                    <div className="ppt-optssub">勾选后把引用的图片、背景图、音频等全部内联成 data URL 写入 index.html（不复制 assets 文件，生成单文件即可分享；文件会变大）。</div>
                    <div className="ppt-optslabel">播放器</div>
                    <div className="ppt-pathrow">
                      <select className="ppt-sel" style={{ flex: 1, minWidth: 0 }} value={exportOpts.player} onChange={(e: any) => patchExportOptions({ player: (e.target as HTMLSelectElement).value })}>
                        <optgroup label="我的播放器">{(playerLib.custom || []).map((p) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}</optgroup>
                        <optgroup label="预置播放器">{PPT_SITE_PLAYERS.map((p) => {
                          const presets = playerLib.presets || [];
                          const serverName = presets.find((x) => x.id === p.id)?.nameZh || presets.find((x) => x.id === p.id)?.name;
                          return <option key={p.id} value={p.id}>{serverName || p.label}</option>;
                        })}</optgroup>
                      </select>
                      <button type="button" className="ppt-sbtn" onClick={openPlayerLibrary}>播放器库…</button>
                    </div>
                    {playerLibError ? <div className="ppt-optssub warn">播放器库加载失败：{playerLibError}</div> : null}
                    <div className="ppt-optsrow" style={{ marginTop: 6 }}>
                      <span>播放器主色（可选）</span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <input type="color" value={exportOpts.playerAccent || "#4f8cff"} aria-label="播放器主色" onChange={(e: any) => patchExportOptions({ playerAccent: (e.target as HTMLInputElement).value })} />
                        {exportOpts.playerAccent ? <button type="button" className="ppt-sbtn" onClick={() => patchExportOptions({ playerAccent: "" })}>默认</button> : null}
                      </span>
                    </div>
                    <div className="ppt-optslabel">发布目标</div>
                    <select className="ppt-sel" style={{ width: "100%" }} value={pubTarget} onChange={(e: any) => setPubTarget((e.target as HTMLSelectElement).value as "local" | "github-pages" | "edgeone")}>
                      <option value="local">仅生成站点（本地）</option>
                      <option value="github-pages">GitHub Pages</option>
                      <option value="edgeone">EdgeOne</option>
                    </select>
                    <div className="ppt-optssub">仅生成站点：本地输出静态站点；GitHub Pages / EdgeOne：生成并发布到对应平台（需确认）。</div>
                    {pubTarget !== "local" ? <div className="ppt-optssub warn">将发布到 {pubTarget === "github-pages" ? "GitHub Pages" : "EdgeOne"}，请确认后继续。</div> : null}
                  </div>
                ) : null}

                <div className="ppt-dlg-section">
                  <div className="ppt-dlg-label">保存方式</div>
                  <div className="ppt-seg">
                    <button type="button" className={exportDest === "download" ? "on" : ""} onClick={() => setExportDest("download")}><Ic name="download" size={14} />下载</button>
                    <button type="button" className={exportDest === "server" ? "on" : ""} onClick={() => setExportDest("server")}><Ic name="folder" size={14} />服务端文件</button>
                  </div>
                  {exportDest === "server" ? (
                    <div style={{ marginTop: 10 }}>
                      <div className="ppt-pathrow">
                        <input className="ppt-input" value={exportDirValue} placeholder={defaultServerDir || "/绝对目录"} onChange={(e: any) => { patchExportOptions({ dir: (e.target as HTMLInputElement).value }); setExportOptsMsg(""); }} />
                        <button type="button" className="ppt-sbtn" disabled={exportPickBusy} onClick={() => void chooseExportDir()}>{exportPickBusy ? "选择中…" : "选择文件夹…"}</button>
                      </div>
                      <div className="ppt-dlg-hint">
                        {exportTab === "site" ? "站点将生成到 " : "文件将保存到 "}
                        <code>{String(exportDirValue || defaultServerDir).replace(/[\\/]+$/, "")}/{exportTab === "site" ? `publish-${deckStemName()}/` : `${deckStemName()}.${exportTab === "pptx" ? "pptx" : exportTab === "pdf" ? "pdf" : "mp4"}`}</code>
                      </div>
                      {exportOptsMsg ? <div className="ppt-dlg-hint err">{exportOptsMsg}</div> : null}
                    </div>
                  ) : (
                    <div className="ppt-dlg-hint">{exportTab === "site" ? "完成后将站点打包为 zip，由浏览器直接下载。" : "完成后由浏览器直接下载文件。"}</div>
                  )}
                </div>

                {exportTab === "pptx" && (result || error) ? (
                  <div className="ppt-dlg-result">
                    {result ? <span className="ppt-msg ok">已导出 {result.summary?.slides ?? "?"} 页 · {fmtBytes(result.summary?.mediaBytes)}</span> : null}
                    {error ? <span className="ppt-msg err">{error}</span> : null}
                    {result ? <button type="button" className="ppt-sbtn" onClick={() => triggerBrowserDownload(result.downloadUrl || ("/download/" + result.id), result.name)}>下载</button> : null}
                    {result?.savedPath ? <button type="button" className="ppt-sbtn" onClick={() => openFolderInApp(dirnameOfPath(String(result.savedPath)))}>打开目录</button> : null}
                  </div>
                ) : null}
                {exportTab === "pdf" && (pdfResult || pdfMsg) ? (
                  <div className="ppt-dlg-result">
                    {pdfResult ? <span className="ppt-msg ok">PDF 已导出{pdfResult.mode === "image" ? "（图片版）" : "（带格式）"}</span> : null}
                    {pdfResult?.path ? <span className="ppt-muted" style={{ maxWidth: 300, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={pdfResult.path}>{pdfResult.path}</span> : null}
                    {pdfMsg ? <span className="ppt-msg err">{pdfMsg}</span> : null}
                    {pdfResult?.downloadUrl ? <button type="button" className="ppt-sbtn" onClick={() => triggerBrowserDownload(String(pdfResult.downloadUrl), pdfResult.name || "deck.pdf")}>下载</button> : null}
                    {pdfResult?.path ? <button type="button" className="ppt-sbtn" onClick={() => openFile(pdfResult.path)}>打开 PDF</button> : null}
                    {pdfResult?.path ? <button type="button" className="ppt-sbtn" onClick={() => openFolderInApp(dirnameOfPath(pdfResult.path))}>打开目录</button> : null}
                  </div>
                ) : null}
                {exportTab === "video" && (videoResult || videoMsg) ? (
                  <div className="ppt-dlg-result">
                    {videoResult ? <span className="ppt-msg ok">视频已生成</span> : null}
                    {videoResult?.path ? <span className="ppt-muted" style={{ maxWidth: 300, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={videoResult.path}>{videoResult.path}</span> : null}
                    {videoMsg ? <span className="ppt-msg err">{videoMsg}</span> : null}
                    {videoResult?.downloadUrl ? <button type="button" className="ppt-sbtn" onClick={() => triggerBrowserDownload(String(videoResult.downloadUrl), videoResult.name || "deck.mp4")}>下载</button> : null}
                    {videoResult?.path ? <button type="button" className="ppt-sbtn" onClick={() => openFile(videoResult.path)}>打开视频</button> : null}
                    {videoResult?.path ? <button type="button" className="ppt-sbtn" onClick={() => openFolderInApp(dirnameOfPath(videoResult.path))}>打开目录</button> : null}
                  </div>
                ) : null}
                {exportTab === "site" && (pubResult || pubMsg || pubActionMsg) ? (
                  <div className="ppt-dlg-result">
                    {pubResult ? <span className="ppt-msg ok">{pubResult.deployed ? "已发布" : "站点已生成"}</span> : null}
                    {pubResult?.dir ? <span className="ppt-muted" style={{ maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={pubResult.dir}>{pubResult.dir}</span> : null}
                    {pubMsg ? <span className="ppt-msg err">{pubMsg}</span> : null}
                    {pubActionMsg ? <span className="ppt-msg warn">{pubActionMsg}</span> : null}
                    {pubResult?.zip?.downloadUrl ? <button type="button" className="ppt-sbtn" onClick={() => triggerBrowserDownload(String(pubResult.zip?.downloadUrl || ""), pubResult.zip?.name || "site.zip")}>下载 zip</button> : null}
                    {pubResult?.siteToken ? <button type="button" className="ppt-sbtn primary" onClick={() => openPublishedSite(pubResult.siteToken || "")}>打开站点</button> : null}
                    {pubResult?.dir ? <button type="button" className="ppt-sbtn" onClick={() => openFolderInApp(pubResult.dir)}>打开目录</button> : null}
                    {pubResult?.dir ? <button type="button" className="ppt-sbtn" onClick={() => void revealInFileManager(pubResult.dir)}>在系统中显示</button> : null}
                    {pubResult?.warnings && pubResult.warnings.length ? <span className="ppt-msg warn">{pubResult.warnings.join("；")}</span> : null}
                  </div>
                ) : null}
              </div>
              <div className="ppt-dlg-foot">
                <button type="button" className="ppt-sbtn" disabled={exportBusy} onClick={() => setExportCenter((c) => ({ ...c, open: false }))}>取消</button>
                <button type="button" className="ppt-sbtn primary" disabled={exportBusy || !slideCount} onClick={() => void runExportPrimary()}>{exportPrimaryLabel}</button>
              </div>
            </div>
          </div>
        ) : null}

        {toolchainOpen ? (
          <div className="ppt-dlg-mask" onClick={() => setToolchainOpen(false)}>
            <div className="ppt-dlg" role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} onClick={(e: any) => e.stopPropagation()}>
              <div className="ppt-dlg-head"><b>工具链状态</b><span className="ppt-dlg-sub">本地转换依赖与外部能力</span><button type="button" className="ppt-icbtn" title="关闭" onClick={() => setToolchainOpen(false)}><Ic name="x" size={14} /></button></div>
              <div className="ppt-dlg-body">
                <div className="ppt-dlg-hint" style={{ marginTop: 0 }}>{status?.skill ? `工具链：${status.skill.dir} · dom-to-pptx ${status.versions?.domToPptx ?? "?"}` : "未找到 skills/ppt-deck（可设 AITI_PPT_SKILL_DIR 指向技能目录）"}</div>
                <div className="ppt-dlg-section" style={{ marginTop: 10 }}>
                  <div className="ppt-dlg-label">能力检查</div>
                  <div className="ppt-lib-chips">
                    {caps ? ([['工具链', caps.toolkit], ['TTS', caps.tts], ['ASR', caps.asr], ['Chrome', caps.chrome], ['ffmpeg', caps.ffmpeg], ['Video', caps.videoStudio], ['EdgeOne', caps.edgeone]] as Array<[string, boolean]>).map(([k, v]) => (
                      <span key={k} className={"ppt-cap" + (v ? " ok" : "")}>{k} {v ? "✓" : "✗"}</span>
                    )) : <span className="ppt-muted">检查中…</span>}
                  </div>
                </div>
                {status ? <div className="ppt-dlg-hint">elements: {String(!!status.elements)} · recording: {String(!!status.recording)}</div> : null}
              </div>
              <div className="ppt-dlg-foot"><button type="button" className="ppt-sbtn primary" onClick={() => setToolchainOpen(false)}>关闭</button></div>
            </div>
          </div>
        ) : null}
        </div>
      </div>
    </div>

    {playerLibOpen ? (
      <div className="ppt-plibmask" onClick={() => { if (!playerLibBusy) setPlayerLibOpen(false); }}>
        <div
          className="ppt-plibbox"
          onClick={(e: any) => e.stopPropagation()}
          role="dialog"
          aria-label="播放器库"
          tabIndex={-1}
          data-ext-float="1"
          data-ext-float-key="aiti-ppt:player-library"
          data-ext-float-w={1040}
          data-ext-float-h={780}
          data-ext-float-min-w={560}
          data-ext-float-min-h={420}
          data-ext-float-full="1"
          onKeyDown={(e: any) => { if (e.key === "Escape" && !playerLibBusy) { e.stopPropagation(); setPlayerLibOpen(false); } }}
        >
          <div className="ppt-plibhead" data-ext-float-drag="1">
            <b>播放器库</b>
            <span className="ppt-sub">预置播放器可查看 / 复制；我的播放器支持新建、编辑、复制、删除与搜索</span>
            <div className="ppt-plibheadactions">
              <button className="ppt-btn" onClick={() => loadPlayers(undefined, false)} disabled={playerLibLoading || playerLibBusy}>刷新</button>
              <button className="ppt-x" aria-label="关闭" title="关闭" disabled={playerLibBusy} onClick={() => setPlayerLibOpen(false)}>✕</button>
            </div>
          </div>
          <div className="ppt-plibbody">
            <aside className="ppt-plibleft">
              <div className="ppt-plibleftop">
                <input className="ppt-lib-input" placeholder="搜索播放器…" value={playerLibQuery} onChange={(e: any) => setPlayerLibQuery((e.target as HTMLInputElement).value)} />
                <button className="ppt-btn primary" onClick={startNewPlayer} disabled={playerLibBusy}>＋ 新建</button>
              </div>
              <div className="ppt-pliblist">
                {playerLibLoading ? <div className="ppt-muted" style={{ padding: 8 }}>加载中…</div> : null}
                {playerLibError ? <div className="ppt-msg err" style={{ padding: 8 }}>{playerLibError}</div> : null}
                <div className="ppt-plibsec">我的播放器（{playerLib.custom.length}）</div>
                {playerLib.custom.filter((p) => !playerLibQuery.trim() || [p.name, p.description, p.id].join(" ").toLowerCase().includes(playerLibQuery.trim().toLowerCase())).map((p) => (
                  <button key={p.id} type="button" className={"ppt-plibitem" + (!playerLibNew && playerLibSel === p.id ? " on" : "")} onClick={() => selectPlayerEntry(p)}>
                    <span className="ppt-plibdot" style={{ background: p.accent || PLAYER_THEME_DEFAULT_ACCENT[p.theme || "midnight"] || "#4f8cff" }} />
                    <span className="ppt-plibname">{p.name || p.id}</span>
                    <span className="ppt-plibtag">{p.engine === "bespoke" ? "Bespoke" : "Classic"}</span>
                  </button>
                ))}
                {!playerLib.custom.length ? <div className="ppt-muted" style={{ padding: "4px 8px" }}>还没有自定义播放器，可复制预置或新建</div> : null}
                <div className="ppt-plibsec">预置播放器（{playerLib.presets.length}）</div>
                {playerLib.presets.filter((p) => !playerLibQuery.trim() || [p.name, p.nameZh, p.desc, p.descEn, p.id].join(" ").toLowerCase().includes(playerLibQuery.trim().toLowerCase())).map((p) => (
                  <button key={p.id} type="button" className={"ppt-plibitem" + (!playerLibNew && playerLibSel === p.id ? " on" : "")} onClick={() => selectPlayerEntry(p)}>
                    <span className="ppt-plibdot" style={{ background: PLAYER_THEME_DEFAULT_ACCENT[p.theme || "midnight"] || "#4f8cff" }} />
                    <span className="ppt-plibname">{p.nameZh || p.name || p.id}</span>
                    <span className="ppt-plibtag">{p.engine === "bespoke" ? p.theme : "classic"}</span>
                  </button>
                ))}
                {!playerLib.presets.length && playerLibLoaded ? <div className="ppt-muted" style={{ padding: "4px 8px" }}>预置库为空</div> : null}
              </div>
            </aside>
            <section className="ppt-plibright">
              {playerDraft ? (() => {
                const selected = allPlayers().find((p) => p.id === playerLibSel);
                const isPreset = !playerLibNew && !!selected?.builtin;
                const formLocked = isPreset || playerLibBusy || playerDetailLoading || playerDetailFailed;
                const codeLocked = playerLibBusy || playerDetailLoading || playerDetailFailed;
                const accentFallback = playerDraft.engine === "classic" ? PLAYER_THEME_DEFAULT_ACCENT.classic : (PLAYER_THEME_DEFAULT_ACCENT[playerDraft.theme] || "#5b9cff");
                const patchDraft = (patch: Partial<PlayerDraft>) => setPlayerDraft((prev) => prev ? { ...prev, ...patch } : prev);
                return (
                  <>
                    <div className="ppt-plibtitle">
                      <b>{playerLibNew ? "新建播放器" : (selected?.nameZh || selected?.name || selected?.id || "")}</b>
                      <span className={"ppt-plibtag" + (isPreset ? " preset" : " custom")}>{isPreset ? "预置 · 只读" : (playerLibNew ? "新建" : "我的播放器")}</span>
                      {!playerLibNew && selected ? <span className="ppt-muted">{selected.id}</span> : null}
                    </div>
                    {isPreset ? <div className="ppt-optssub">这是预置播放器，不能直接修改。点击「复制到我的播放器」创建一个可编辑副本。</div> : null}
                    <label className="ppt-newfield"><span>名称</span><input value={playerDraft.name} disabled={formLocked} onChange={(e: any) => patchDraft({ name: (e.target as HTMLInputElement).value })} /></label>
                    <label className="ppt-newfield"><span>描述</span><input value={playerDraft.description} disabled={formLocked} onChange={(e: any) => patchDraft({ description: (e.target as HTMLInputElement).value })} /></label>
                    <div className="ppt-plibrow2">
                      <label className="ppt-newfield"><span>基础引擎</span>
                        <select value={playerDraft.engine} disabled={formLocked} onChange={(e: any) => applyDraftPatch({ engine: (e.target as HTMLSelectElement).value })}>
                          <option value="classic">Classic（底部控制条）</option>
                          <option value="bespoke">Bespoke（极简 HUD / 概览）</option>
                        </select>
                      </label>
                      <label className="ppt-newfield"><span>主题</span>
                        <select value={playerDraft.theme} disabled={formLocked || playerDraft.engine === "classic"} onChange={(e: any) => applyDraftPatch({ theme: (e.target as HTMLSelectElement).value })}>
                          {playerDraft.engine === "classic" ? <option value="default">经典默认</option> : Object.entries(PLAYER_THEME_LABEL).filter(([k]) => k !== "default").map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                        </select>
                      </label>
                    </div>
                    <div className="ppt-plibrow2">
                      <label className="ppt-newfield"><span>主色（可选）</span>
                        <span className="ppt-plibcolor">
                          <input type="color" value={playerDraft.accent || accentFallback} disabled={formLocked} onChange={(e: any) => applyDraftPatch({ accent: (e.target as HTMLInputElement).value })} />
                          <input value={playerDraft.accent} placeholder={`默认 ${accentFallback}`} disabled={formLocked} onChange={(e: any) => applyDraftPatch({ accent: (e.target as HTMLInputElement).value })} />
                          <button type="button" className="ppt-btn" disabled={formLocked || !playerDraft.accent} onClick={() => applyDraftPatch({ accent: "" })}>默认</button>
                        </span>
                      </label>
                      <label className="ppt-newfield"><span>自动播放间隔（ms）</span>
                        <input type="number" min={1000} step={500} value={playerDraft.config.autoplayMs ?? 5000} disabled={formLocked} onChange={(e: any) => applyDraftPatch({ config: { ...playerDraft.config, autoplayMs: Number((e.target as HTMLInputElement).value) || 5000 } })} />
                      </label>
                    </div>
                    <div className="ppt-plibchecks">
                      {([['autoplay','自动播放'],['hudAutoHide','自动隐藏 HUD'],['showTimer','显示计时器'],['loop','循环播放'],['voice','语音默认开启']] as Array<[keyof PlayerDraft['config'], string]>).map(([k, label]) => (
                        <label key={k}><input type="checkbox" checked={playerDraft.config[k] === undefined ? (k === 'hudAutoHide' || k === 'showTimer' || k === 'voice') : !!playerDraft.config[k]} disabled={formLocked} onChange={(e: any) => applyDraftPatch({ config: { ...playerDraft.config, [k]: (e.target as HTMLInputElement).checked } })} /> {label}</label>
                      ))}
                    </div>
                    {isPreset ? (
                      <>
                        <div className="ppt-plibcodehead"><span>CSS</span><button type="button" className="ppt-btn" disabled={playerDetailLoading || playerDetailFailed} onClick={() => copyPlayerCode(playerDraft.css || "", "CSS")}>复制 CSS</button></div>
                        <textarea className="ppt-plibta" readOnly value={playerDraft.css || "加载中…"} />
                        <div className="ppt-plibcodehead"><span>JS</span><button type="button" className="ppt-btn" disabled={playerDetailLoading || playerDetailFailed} onClick={() => copyPlayerCode(playerDraft.js || "", "JS")}>复制 JS</button></div>
                        <textarea className="ppt-plibta" readOnly value={playerDraft.js || "加载中…"} />
                      </>
                    ) : (
                      <>
                        <div className="ppt-plibcodehead"><span>CSS</span><span className="ppt-plibcodebtns"><button type="button" className="ppt-btn" disabled={codeLocked || !playerBaseCode || playerDraft.css === playerBaseCode.css} onClick={() => resetPlayerCode("css")}>重置</button><button type="button" className="ppt-btn" disabled={playerDetailLoading || playerDetailFailed} onClick={() => copyPlayerCode(playerDraft.css || "", "CSS")}>复制</button></span></div>
                        <textarea className="ppt-plibta" spellCheck={false} value={playerDraft.css} disabled={codeLocked} placeholder={playerDetailLoading ? "加载中…" : playerDetailFailed ? "加载失败，请点击左侧播放器重试" : ""} onChange={(e: any) => patchDraft({ css: (e.target as HTMLTextAreaElement).value })} />
                        <div className="ppt-plibcodehead"><span>JS</span><span className="ppt-plibcodebtns"><button type="button" className="ppt-btn" disabled={codeLocked || !playerBaseCode || playerDraft.js === playerBaseCode.js} onClick={() => resetPlayerCode("js")}>重置</button><button type="button" className="ppt-btn" disabled={playerDetailLoading || playerDetailFailed} onClick={() => copyPlayerCode(playerDraft.js || "", "JS")}>复制</button></span></div>
                        <textarea className="ppt-plibta" spellCheck={false} value={playerDraft.js} disabled={codeLocked} placeholder={playerDetailLoading ? "加载中…" : playerDetailFailed ? "加载失败，请点击左侧播放器重试" : ""} onChange={(e: any) => patchDraft({ js: (e.target as HTMLTextAreaElement).value })} />
                      </>
                    )}
                    {playerLibMsg ? <div className="ppt-plibmsg">{playerLibMsg}</div> : null}
                    <div className="ppt-plibactions">
                      {isPreset ? (
                        <>
                          <button type="button" className="ppt-btn primary" disabled={playerLibBusy || playerDetailLoading || playerDetailFailed} onClick={() => clonePlayerEntry(playerLibSel)}>复制到我的播放器</button>
                          <button type="button" className="ppt-btn" disabled={playerLibBusy} onClick={() => usePlayerEntry(playerLibSel)}>用于生成站点</button>
                        </>
                      ) : playerLibNew ? (
                        <>
                          <button type="button" className="ppt-btn primary" disabled={playerLibBusy || playerDetailLoading || playerDetailFailed || !playerDraft.name.trim()} onClick={savePlayerDraft}>{playerLibBusy ? "创建中…" : "创建播放器"}</button>
                          <button type="button" className="ppt-btn" disabled={playerLibBusy || playerDetailLoading || playerDetailFailed} onClick={() => { setPlayerLibNew(false); const f = allPlayers()[0]; if (f) void selectPlayerEntry(f); else setPlayerDraft(null); }}>取消</button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="ppt-btn primary" disabled={playerLibBusy || playerDetailLoading || playerDetailFailed || !playerDraft.name.trim()} onClick={savePlayerDraft}>{playerLibBusy ? "保存中…" : "保存修改"}</button>
                          <button type="button" className="ppt-btn" disabled={playerLibBusy || playerDetailLoading || playerDetailFailed} onClick={() => clonePlayerEntry(playerLibSel)}>复制一份</button>
                          <button type="button" className={"ppt-btn" + (playerLibDel === playerLibSel ? " danger" : "")} disabled={playerLibBusy} onClick={() => deletePlayerEntry(playerLibSel)}>{playerLibDel === playerLibSel ? "确认删除？" : "删除"}</button>
                          <button type="button" className="ppt-btn" disabled={playerLibBusy} onClick={() => usePlayerEntry(playerLibSel)}>用于生成站点</button>
                        </>
                      )}
                    </div>
                  </>
                );
              })() : <div className="ppt-muted">选择左侧播放器查看或编辑，或新建一个播放器。</div>}
            </section>
          </div>
        </div>
      </div>
    ) : null}

    {newOpen ? (
      <div className="ppt-newmask" onClick={() => { if (!newBusy) setNewOpen(false); }}>
        <div className="ppt-newbox" onClick={(e: any) => e.stopPropagation()}>
          <div className="ppt-newhead">
            <b>{tx.title}</b>
            <span className="ppt-sub">{tx.sub}</span>
            <div className="ppt-newlang" role="group" aria-label={tx.langLabel}>
              <button className={newLang === "zh" ? "on" : ""} onClick={() => changeNewLang("zh")}>中文</button>
              <button className={newLang === "en" ? "on" : ""} onClick={() => changeNewLang("en")}>English</button>
            </div>
            <button className="ppt-btn" disabled={tplCatalog.loading} title={tx.refreshTitle} onClick={() => loadTemplates(true)}>{tx.refresh}</button>
            <button className="ppt-x" aria-label={tx.close} title={tx.close} disabled={newBusy} onClick={() => setNewOpen(false)}>✕</button>
          </div>
          <div className="ppt-newbody">
            <div className="ppt-newleft">
              <div className="ppt-newtoolbar">
                <input className="ppt-lib-input" placeholder={tx.searchPh} value={tplQuery} onChange={(e: any) => setTplQuery((e.target as HTMLInputElement).value)} />
              </div>
              <div className="ppt-newtags">
                <button className={"ppt-newtag" + (!tplTag ? " on" : "")} onClick={() => setTplTag("")}>{tx.all}</button>
                {templateTags.slice(0, 18).map((tag) => (
                  <button key={tag} className={"ppt-newtag" + (tplTag === tag ? " on" : "")} onClick={() => setTplTag(tplTag === tag ? "" : tag)}>{tag}</button>
                ))}
              </div>
              <div className="ppt-newgrid">
                <div className={"ppt-newcard" + (!newTplId ? " on" : "")} onClick={() => setNewTplId("")}>
                  <div className="ppt-newthumb blank"><span>＋</span><small>{tx.blankShort}</small></div>
                  <div className="ppt-newname">{tx.blank}</div>
                  <div className="ppt-newtagsrow"><span className="ppt-newtagchip">{tx.blankShort}</span></div>
                </div>
                {tplCatalog.loading ? <div className="ppt-muted" style={{ padding: 12 }}>{tx.loading}</div> : null}
                {tplCatalog.error ? (
                  <div className="ppt-newerr">
                    {tx.loadErr}{tplCatalog.error}
                    <button className="ppt-btn" onClick={() => loadTemplates(true)}>{tx.retry}</button>
                  </div>
                ) : null}
                {filteredTemplates.map((t) => (
                  <div key={t.id} className={"ppt-newcard" + (newTplId === t.id ? " on" : "")} title={tplDesc(t) || tplName(t)} onClick={() => setNewTplId(t.id)}>
                    <div className="ppt-newthumb"><img loading="lazy" src={apiUrl(API + "/templates/" + t.id + "/preview" + (newEn ? "?lang=en" : ""))} alt={tplName(t)} /></div>
                    <div className="ppt-newname">{tplName(t)}<span>{tplSubName(t)}</span></div>
                    <div className="ppt-newtagsrow">{tplTags(t).slice(0, 3).map((tag) => <span key={tag} className="ppt-newtagchip">{tag}</span>)}</div>
                  </div>
                ))}
                {!tplCatalog.loading && !tplCatalog.error && !filteredTemplates.length ? <div className="ppt-muted" style={{ padding: 12 }}>{tx.noMatch}</div> : null}
              </div>
            </div>
            <div className="ppt-newright">
              <div className="ppt-newselected">
                {newTplId ? <>{tx.selected}<b>{(() => { const t = tplCatalog.templates.find((x) => x.id === newTplId); return t ? tplName(t) : newTplId; })()}</b></> : <><b>{tx.blankShort}</b> · {tx.noneSelected}</>}
              </div>
              <label className="ppt-newfield">
                <span>{tx.promptLabel}</span>
                <textarea value={newPrompt} onChange={(e: any) => setNewPrompt((e.target as HTMLTextAreaElement).value)} placeholder={tx.promptPh} />
              </label>
              <label className="ppt-newfield">
                <span>{tx.nameLabel}</span>
                <input className="ppt-lib-input" value={newName} onChange={(e: any) => setNewName((e.target as HTMLInputElement).value)} placeholder={tx.namePh} />
              </label>
              <div className="ppt-newhint">
                {tx.ws}{wsDir || cwd || tx.wsNone}<br />
                {newPrompt.trim() ? tx.hintPrompt : newTplId ? tx.hintTemplate : tx.hintNone}
              </div>
              {newMsg ? <div className="ppt-newmsg">{newMsg}</div> : null}
              <div className="ppt-newactions">
                <button className="ppt-btn" disabled={newBusy} onClick={() => setNewOpen(false)}>{tx.cancel}</button>
                <button className="ppt-btn primary" disabled={newBusy || (!newTplId && !newPrompt.trim())} onClick={createNewDeck}>
                  {newBusy ? tx.creating : newPrompt.trim() ? tx.createAI : tx.createTpl}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    ) : null}

    {fixDialog ? (
      <div className="ppt-fixmask" onClick={() => setFixDialog(null)}>
        <div className="ppt-fixbox" onClick={(e: any) => e.stopPropagation()}>
          <div className="ppt-fixhead">
            <b>{fixDialog.kind === "import" ? "导入完成" : "导出完成"}</b>
            <button className="ppt-x" aria-label="关闭" title="关闭" onClick={() => setFixDialog(null)}>✕</button>
          </div>
          <div className="ppt-muted" style={{ wordBreak: "break-all" }}>
            {fixDialog.kind === "import" ? (
              <>结果：<button type="button" className="ppt-linkbtn" title="在文件面板打开所在目录" onClick={() => openFolderInApp(dirnameOfPath(fixDialog.outputPath))}>{fixDialog.outputPath}</button></>
            ) : (
              <>{fixDialog.sourcePath ? <>源：<button type="button" className="ppt-linkbtn" title="在文件面板打开所在目录" onClick={() => openFolderInApp(dirnameOfPath(fixDialog.sourcePath || ""))}>{fixDialog.sourcePath}</button></> : "源："}</>
            )}
            <br />
            {fixDialog.kind === "import" ? `源：原始 PPTX（${fixDialog.sourceName || "上传文件"}）` : (
              <>结果：<button type="button" className="ppt-linkbtn" title="在文件面板打开所在目录" onClick={() => openFolderInApp(dirnameOfPath(fixDialog.outputPath))}>{fixDialog.outputPath}</button></>
            )}
          </div>
          <label className="ppt-fixopt">
            <input type="checkbox" checked={!!fixDialog.useAi} onChange={(e: any) => setFixDialog({ ...fixDialog, useAi: (e.target as HTMLInputElement).checked })} />
            让 AI 进一步修复 / 优化
          </label>
          <div className="ppt-muted">勾选后会把源文件和结果文件一起 @ 给 AI，并让它参考 ppt-deck 的规范与转换白名单。</div>
          <div className="ppt-fixactions">
            <button className="ppt-btn" style={{ marginRight: "auto" }} onClick={() => openFolderInApp(dirnameOfPath(fixDialog.outputPath))}>打开所在目录</button>
            <button className="ppt-btn" onClick={() => setFixDialog(null)}>完成</button>
            <button className="ppt-btn primary" disabled={!fixDialog.useAi} onClick={runFixAi}>发给 AI</button>
          </div>
        </div>
      </div>
    ) : null}

    {presenting ? (
      <div ref={presentRootRef} tabIndex={-1} data-aiti-no-dialog-ai="1" data-player={presentPlayerDef.id} style={presentStyle} className={"ppt-present" + (chromeHidden ? " chrome-hidden" : "") + presentRotClass}>
        <div className="ppt-present-top">
          <span className="ppt-present-count">{slideCount ? `${current + 1} / ${slideCount}` : "没有 .slide"}</span>
          {showPresentTimer ? <span className="ppt-present-count" title="已用时间" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}><Ic name="clock" size={13} />{String(Math.floor(presentElapsed / 60)).padStart(2, "0")}:{String(presentElapsed % 60).padStart(2, "0")}</span> : null}
          <span className="ppt-present-hint ppt-present-hint-desktop">← → / 空格翻页 · N 备注 · F 全屏 · Esc 退出</span>
          <span className="ppt-present-hint ppt-present-hint-touch">左右滑动翻页 · 点按画面切换控制栏</span>
          <div className="ppt-present-actions">
            <button
              type="button"
              className="ppt-btn ppt-orient-btn"
              title={presentDisplayOrient === "landscape" ? "切换为竖屏显示" : "切换为横屏显示"}
              aria-label={presentDisplayOrient === "landscape" ? "切换为竖屏显示" : "切换为横屏显示"}
              onClick={togglePresentOrientation}
            >
              <Ic name="rotate" size={13} />
              <span>{presentDisplayOrient === "landscape" ? "竖屏" : "横屏"}</span>
            </button>
            <select className="ppt-sel" value={presentPlayerDef.id} title="切换播放器" aria-label="播放器" onChange={(e: any) => patchPresentPlayer((e.target as HTMLSelectElement).value)}>
              {presentPlayerOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
            <button className={"ppt-btn" + (autoPlay ? " on" : "")} title="自动演示：自动翻页并按解说词播放语音" onClick={toggleAuto}>{autoPlay ? <Ic name="pause" size={13} /> : <Ic name="play" size={13} />}<span className="ppt-present-lbl-full">自动演示</span><span className="ppt-present-lbl-short">演示</span></button>
            <button className={"ppt-btn" + (voiceSettings.enabled ? " on" : "")} title={voiceSettings.enabled ? "自动演示时自动播放语音（点击静音）" : "自动演示时静音（点击开启自动语音）"} onClick={() => patchVoiceSettings({ enabled: !voiceSettings.enabled })}>{voiceSettings.enabled ? <Ic name="volume" size={13} /> : <Ic name="volume-x" size={13} />}<span className="ppt-present-lbl-full"> 自动语音</span></button>
            {voiceSettings.enabled ? <button className="ppt-btn" title="语音设置：音色、语速、音量、字幕" onClick={openVoiceSettings}><span className="ppt-present-lbl-full">语音设置</span><span className="ppt-present-lbl-short">语音</span></button> : null}
            <button className="ppt-btn" onClick={() => { setShowNotes((v) => !v); setChromeHidden(false); }}>{showNotes ? "隐藏备注" : "备注"}</button>
            <button className="ppt-btn" title={presentFs ? "退出全屏 (F)" : "全屏 (F)"} onClick={togglePresentFullscreen}>{presentFs ? "退出全屏" : "全屏"}</button>
            <button className="ppt-btn exit" onClick={closePresent}>退出 ✕</button>
          </div>
        </div>
        <div className="ppt-progress"><div style={{ width: slideCount ? `${((current + 1) / slideCount) * 100}%` : "0%" }} /></div>
        {voiceSettingsOpen ? (
          <div className="ppt-voice-mask" onClick={closeVoiceSettings}>
            <div className="ppt-voice-pop" onClick={(e: any) => e.stopPropagation()}>
              <div className="ppt-voice-head">
                <b>语音播放设置</b>
                <button className="ppt-voice-x" aria-label="关闭" title="关闭" onClick={closeVoiceSettings}>✕</button>
              </div>
              <label className="ppt-voice-row">
                <span>自动演示时自动播放语音</span>
                <input type="checkbox" checked={voiceSettings.enabled} onChange={(e: any) => patchVoiceSettings({ enabled: (e.target as HTMLInputElement).checked })} />
              </label>
              <label className="ppt-voice-row">
                <span>显示字幕</span>
                <input type="checkbox" checked={voiceSettings.subtitles} onChange={(e: any) => patchVoiceSettings({ subtitles: (e.target as HTMLInputElement).checked })} />
              </label>
              <label className="ppt-voice-field">
                <span>引擎</span>
                <select value={voiceSettings.engine} onChange={(e: any) => patchVoiceSettings({ engine: (e.target as HTMLSelectElement).value as VoiceEngine })}>
                  <option value="auto">自动（edge-tts → 本地 TTS → 浏览器）</option>
                  <option value="edge">edge-tts（微软神经语音）</option>
                  <option value="local">本地 TTS（Hojo / Qwen3）</option>
                  <option value="browser">浏览器 Web Speech</option>
                </select>
              </label>
              {(voiceSettings.engine === "auto" || voiceSettings.engine === "edge") ? (
                <>
                  <label className="ppt-voice-field">
                    <span>{voiceSettings.engine === "auto" ? "Edge 音色" : "音色"}</span>
                    <select value={voiceSettings.edgeVoice} onChange={(e: any) => patchVoiceSettings({ edgeVoice: (e.target as HTMLSelectElement).value })}>
                      {!voiceList.some((v) => v.id === voiceSettings.edgeVoice) ? <option value={voiceSettings.edgeVoice}>{voiceSettings.edgeVoice || "默认音色"}</option> : null}
                      {voiceList.map((v) => <option key={v.id} value={v.id}>{v.label || v.id}</option>)}
                    </select>
                  </label>
                  {speekStatus && (!edgeAvailable || !edgeFeatureOn) ? <div className="ppt-voice-mini warn">edge-tts {!edgeAvailable ? "未安装" : "已在跟读设置中关闭"}；自动模式会回退本地/浏览器</div> : null}
                </>
              ) : null}
              {voiceSettings.engine === "browser" ? (
                <>
                  <label className="ppt-voice-field">
                    <span>浏览器音色</span>
                    <select value={voiceSettings.browserVoice} onChange={(e: any) => patchVoiceSettings({ browserVoice: (e.target as HTMLSelectElement).value })}>
                      <option value="">浏览器默认</option>
                      {browserVoices.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                    </select>
                  </label>
                  {typeof speechSynthesis === "undefined" ? <div className="ppt-voice-mini warn">当前浏览器不支持 Web Speech（speechSynthesis 不可用）</div> : null}
                </>
              ) : null}
              {(voiceSettings.engine === "auto" || voiceSettings.engine === "local") ? (
                <div className="ppt-voice-box">
                  <div className="ppt-voice-boxhd">
                    <span>本地 TTS 引擎{voiceSettings.engine === "auto" ? "（Edge 不可用时回退）" : ""}</span>
                    <span className={"ppt-voice-badge" + (localUp ? " ok" : localPreparing ? " warn" : "")}>{localStatusLabel}</span>
                  </div>
                  <label className="ppt-voice-field">
                    <span>Provider</span>
                    <select value={voiceSettings.localProvider} onChange={(e: any) => { void applyLocalProvider((e.target as HTMLSelectElement).value); }}>
                      {LOCAL_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                    </select>
                  </label>
                  <label className="ppt-voice-field">
                    <span>本地音色</span>
                    <select value={voiceSettings.localVoice} onChange={(e: any) => patchVoiceSettings({ localVoice: (e.target as HTMLSelectElement).value })}>
                      <option value="">{localVoices.length ? "默认（第一个音色）" : localUp ? "该 Provider 无内置音色（需克隆）" : "本地服务未运行"}</option>
                      {voiceSettings.localVoice && !localVoices.some((v) => v.id === voiceSettings.localVoice) ? <option value={voiceSettings.localVoice}>{voiceSettings.localVoice}</option> : null}
                      {localVoices.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                    </select>
                  </label>
                  <div className="ppt-voice-actions">
                    <button className="ppt-btn" disabled={localPreparing} onClick={() => { void startLocalTts(localUp ? "restart" : "start"); }}>{localPreparing ? "准备中…" : localUp ? "重启本地服务" : "启动本地服务"}</button>
                    <span className="ppt-muted">{localHint}</span>
                  </div>
                </div>
              ) : null}
              <label className="ppt-voice-field">
                <span>语速</span>
                <select value={voiceSettings.rate} onChange={(e: any) => patchVoiceSettings({ rate: (e.target as HTMLSelectElement).value })}>
                  {VOICE_RATES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </label>
              <label className="ppt-voice-field">
                <span>音量 {Math.round(voiceSettings.volume * 100)}%</span>
                <input type="range" min="0" max="100" step="5" value={Math.round(voiceSettings.volume * 100)} onChange={(e: any) => patchVoiceSettings({ volume: Number((e.target as HTMLInputElement).value) / 100 })} />
              </label>
              <div className="ppt-voice-foot">
                <button className="ppt-btn" disabled={voicePreviewBusy} onClick={previewVoice}><Ic name="play" size={12} />{voicePreviewBusy ? "试听中…" : "试听"}</button>
                <span className="ppt-muted">{voiceListMsg || "设置立即生效并记住"}</span>
                <button className="ppt-btn primary" onClick={closeVoiceSettings}>完成</button>
              </div>
            </div>
          </div>
        ) : null}
        <div className="ppt-present-stage" ref={presentStageRef}>
          <iframe
            ref={presentFrameRef}
            title="presentation"
            sandbox="allow-same-origin"
            tabIndex={-1}
            srcDoc={lazy
              ? (lazyPresentShell || `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;font:14px sans-serif;color:#8a94a8;background:#0b0d12}</style></head><body>加载第 ${current + 1} 页…</body></html>`)
              : resolvePreviewAssetUrls(html, deckPath) + `<style id="__ppt_present__">${PRESENT_CSS}</style>`}
            onLoad={() => {
              if (lazyRef.current) fillLazySlot(presentFrameRef.current?.contentDocument, slideIndexRef.current);
              applyPresent();
              const win = presentFrameRef.current?.contentWindow;
              const doc = presentFrameRef.current?.contentDocument;
              win?.addEventListener("keydown", presentKey);
              win?.addEventListener("wheel", presentWheel as EventListener, { passive: false });
              doc?.addEventListener("mousedown", presentFrameMouseDown as EventListener);
              doc?.addEventListener("touchstart", presentTouchStart as EventListener, { passive: true });
              doc?.addEventListener("touchmove", presentTouchMove as EventListener, { passive: false });
              doc?.addEventListener("touchend", presentTouchEnd as EventListener, { passive: false });
              doc?.addEventListener("touchcancel", presentTouchCancel as EventListener, { passive: true });
            }}
          />
          {presentSubtitle ? <div className="ppt-subtitle">{presentSubtitle}</div> : null}
          <button className="ppt-nav left" title="上一页" onClick={() => presentNavigateRef.current(presentIndexRef.current - 1)}>‹</button>
          <button className="ppt-nav right" title="下一页" onClick={() => presentNavigateRef.current(presentIndexRef.current + 1)}>›</button>
        </div>
        {showNotes ? <div className="ppt-notes">{presentNotes || "（本页无备注）"}</div> : null}
      </div>
    ) : null}
    {webEdit ? (
      <WebEditorModal
        ui={webEdit}
        iframeSrc={apiUrl(API + "/assets/web-editor/index.html")}
        iframeRef={webEditorIframeRef}
        onClose={() => { void webEditCloseRequest(); }}
        onSaveNow={() => { void webEditSaveNow(); }}
        onPrevPage={() => { void webEditGoto(-1); }}
        onNextPage={() => { void webEditGoto(1); }}
        onNewPage={() => { void runPageOp("new", { index: webSessionRef.current?.index }); }}
        onDuplicatePage={() => { void runPageOp("duplicate", { index: webSessionRef.current?.index }); }}
        onDeletePage={() => { const s = webSessionRef.current; if (!s || s.slideCount <= 1) return; patchWebEdit({ confirm: "delete" }); }}
        onToggleHidden={() => { const s = webSessionRef.current; if (!s) return; void runPageOp("visibility", { index: s.index, hidden: !(hiddenFlagsRef.current[s.index]) }); }}
        onConfirmDelete={() => { const s = webSessionRef.current; patchWebEdit({ confirm: null }); if (s) void runPageOp("delete", { index: s.index }); }}
        onConfirmDiscardClose={() => { patchWebEdit({ confirm: null }); void finishCloseWebEditor(); }}
        onCancelConfirm={() => { patchWebEdit({ confirm: null }); }}
        onConflictAi={() => { webEditConflictAi(); }}
        onConflictReload={() => { void webEditConflictReload(); }}
        onConflictOverwrite={() => { void webEditConflictOverwrite(); }}
        history={webHist}
        onOpenHistory={() => { void openWebHistory(); }}
        onCloseHistory={() => { closeWebHistory(); }}
        onRefreshHistory={() => { void loadWebHistory(); }}
        onAskRestore={(id: string) => { askRestoreHistory(id); }}
        onConfirmRestore={() => { void confirmRestoreHistory(); }}
        onCancelRestore={() => { cancelRestoreHistory(); }}
        aiNotice={webAiNotice}
        footer={
          <PptAiComposer
            surface="aiti-ppt-editor"
            cwd={aiAttachCwd}
            disabled={webEditAiDisabled}
            disabledReason={webEditAiReason}
            placeholder="告诉 AI 怎么改，支持粘贴截图或上传附件"
            header={
              <>
                <span className="ppt-ai-mark"><Ic name="sparkles" size={14} />AI</span>
                <PptScopePicker scope={webAiScope} current={webEdit.index} total={webEdit.slideCount} onChange={(next) => setWebAiScope(next)} />
                <span className="ppt-ac-hint">{webAiPending ? "AI 修改中，保存后会自动应用到画布…" : "AI 改完会自动同步到编辑画布"}</span>
              </>
            }
            onSubmit={(text, images) => sendWebEditAi({ text, images })}
          />
        }
      />
    ) : null}
    </>
  );
}
