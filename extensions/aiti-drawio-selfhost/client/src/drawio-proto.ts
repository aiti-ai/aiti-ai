/**
 * aiti-drawio-selfhost · pure helpers shared by the editor view and tests.
 *
 * No DOM / window access at module import time except the module-level carried
 * edit-buffer map (which only stores strings per file path).
 */

export const EXT_ID = "aiti-drawio-selfhost";
export const PROVIDER_ID = "aiti-drawio-selfhost.drawio";

export interface EditState {
  /** Last content known to be on disk (the save baseline). */
  savedXml: string;
  /** Latest content held by the editor (may contain unsaved changes). */
  bufferXml: string;
}

export interface EmbedMessage {
  event: string;
  action?: string;
  xml?: string;
  exit?: boolean;
}

export interface PreviewMessage {
  type: string;
  xml?: string;
  dark?: boolean;
  message?: string;
}

export function decodeDrawioBytes(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function hasVisibleXml(xml: string): boolean {
  return typeof xml === "string" && xml.trim().length > 0;
}

export function makeState(diskXml: string): EditState {
  return { savedXml: diskXml, bufferXml: diskXml };
}

export function isDirty(state: EditState): boolean {
  return state.bufferXml !== state.savedXml;
}

/** Editor autosave/save delivered new XML for the buffer; the disk baseline is unchanged. */
export function applyBuffer(state: EditState, xml: string): EditState {
  return { savedXml: state.savedXml, bufferXml: xml };
}

/** A save of `savedXml` succeeded; keep any buffer changes that arrived while saving. */
export function markSaved(state: EditState, savedXml: string): EditState {
  return { savedXml, bufferXml: state.bufferXml };
}

export function resetFromDisk(diskXml: string): EditState {
  return { savedXml: diskXml, bufferXml: diskXml };
}

/**
 * Unsaved buffers survive preview/edit capability switches (the host disposes and
 * re-mounts the provider view on capability changes). Only dirty states are kept;
 * a successful save / disk reload removes the entry.
 */
const carriedStates = new Map<string, EditState>();

export function rememberState(filePath: string, state: EditState): void {
  if (isDirty(state)) carriedStates.set(filePath, state);
  else carriedStates.delete(filePath);
}

export function carriedState(filePath: string): EditState | null {
  const state = carriedStates.get(filePath);
  return state && isDirty(state) ? state : null;
}

export function forgetState(filePath: string): void {
  carriedStates.delete(filePath);
}

export function clearCarriedStatesForTest(): void {
  carriedStates.clear();
}

export function drawioBase(extBase: string): string {
  return String(extBase || "").replace(/\/+$/, "") + "/drawio";
}

export function statusUrl(extBase: string): string {
  return drawioBase(extBase) + "/status";
}

export function previewPageUrl(extBase: string): string {
  return drawioBase(extBase) + "/preview.html";
}

export function embedEditorUrl(extBase: string, dark: boolean): string {
  const params = ["embed=1", "proto=json", "spin=1", "offline=1", "pwa=0", "noSaveBtn=1", "noExitBtn=1"];
  if (dark) params.push("dark=1");
  return drawioBase(extBase) + "/index.html?" + params.join("&");
}

export function buildEmbedLoad(xml: string, title: string): string {
  return JSON.stringify({ action: "load", xml, autosave: 1, title, modified: false });
}

export function buildPreviewLoad(xml: string, dark: boolean): string {
  return JSON.stringify({ type: "drawio-preview-load", xml, dark: !!dark });
}

function parseJsonObject(data: unknown): Record<string, unknown> | null {
  let value: unknown = data;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function parseEmbedMessage(data: unknown): EmbedMessage | null {
  const obj = parseJsonObject(data);
  if (!obj || typeof obj.event !== "string" || !obj.event) return null;
  const msg: EmbedMessage = { event: obj.event };
  if (typeof obj.action === "string") msg.action = obj.action;
  if (typeof obj.xml === "string") msg.xml = obj.xml;
  if (typeof obj.exit === "boolean") msg.exit = obj.exit;
  return msg;
}

export function parsePreviewMessage(data: unknown): PreviewMessage | null {
  const obj = parseJsonObject(data);
  if (!obj || typeof obj.type !== "string" || !obj.type) return null;
  const msg: PreviewMessage = { type: obj.type };
  if (typeof obj.xml === "string") msg.xml = obj.xml;
  if (typeof obj.dark === "boolean") msg.dark = obj.dark;
  if (typeof obj.message === "string") msg.message = obj.message;
  return msg;
}
