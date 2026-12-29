/**
 * edit-history.ts - per-slide revision snapshots for the web editor.
 *
 * Every successful save and every save conflict stores a small revision folder
 * under <stateDir>/edit-history/<deckKey>/<slideIndex>/<revId>/:
 *   meta.json    revision metadata (hashes, kind, timestamps)
 *   local.html   content being saved / edited in the visual editor
 *   remote.html  on-disk slide content at a conflict
 *   base.html    last synced baseline of the conflicting edit (when resolvable)
 *
 * The snapshots provide the three-way comparison inputs for AI conflict
 * resolution and are pruned to the newest MAX_REVISIONS per slide.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { slideHtmlHash } from "./deck-index.ts";
import { agentDir } from "@aiti-ai/ext-shared/paths";

const MAX_REVISIONS = 30;

export type RevisionKind = "base" | "save" | "conflict" | "merged" | "restore";

export interface RevisionInput {
  deckPath: string;
  index: number;
  kind: RevisionKind;
  baseHash?: string;
  localHash?: string;
  remoteHash?: string;
  hash?: string;
  baseHtml?: string;
  localHtml?: string;
  remoteHtml?: string;
}

export interface RevisionRecord {
  id: string;
  at: number;
  kind: RevisionKind;
  deckPath: string;
  index: number;
  baseHash?: string;
  localHash?: string;
  remoteHash?: string;
  hash?: string;
  files: { meta: string; base?: string; local?: string; remote?: string };
  dir: string;
  /** Short plain-text preview + byte size of the stored html (list responses only). */
  preview?: string;
  size?: number;
}

function historyRoot(ctx: any): string {
  const base = String(ctx?.stateDir || ctx?.configDir || ctx?.cacheDir || agentDir());
  return path.join(base, "edit-history");
}

export function deckHistoryKey(deckPath: string): string {
  return createHash("sha1").update(path.resolve(String(deckPath || ""))).digest("hex").slice(0, 16);
}

function slideHistoryDir(ctx: any, deckPath: string, index: number): string {
  return path.join(historyRoot(ctx), deckHistoryKey(deckPath), String(index));
}

function readMeta(file: string): any | null {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function toRecord(meta: any, dir: string): RevisionRecord {
  const files: RevisionRecord["files"] = { meta: path.join(dir, "meta.json") };
  if (meta.files?.base) files.base = path.join(dir, "base.html");
  if (meta.files?.local) files.local = path.join(dir, "local.html");
  if (meta.files?.remote) files.remote = path.join(dir, "remote.html");
  return {
    id: String(meta.id || path.basename(dir)),
    at: Number(meta.at) || 0,
    kind: meta.kind,
    deckPath: String(meta.deckPath || ""),
    index: Number(meta.index) || 0,
    ...(meta.baseHash ? { baseHash: String(meta.baseHash) } : {}),
    ...(meta.localHash ? { localHash: String(meta.localHash) } : {}),
    ...(meta.remoteHash ? { remoteHash: String(meta.remoteHash) } : {}),
    ...(meta.hash ? { hash: String(meta.hash) } : {}),
    files,
    dir,
  };
}

function pruneRevisions(slideDir: string): void {
  let names: string[] = [];
  try { names = readdirSync(slideDir).filter((n) => !n.startsWith(".")); } catch { return; }
  if (names.length <= MAX_REVISIONS) return;
  names.sort();
  for (const n of names.slice(0, names.length - MAX_REVISIONS)) {
    try { rmSync(path.join(slideDir, n), { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

/** Record one revision snapshot and return its metadata/paths. */
export function recordRevision(ctx: any, input: RevisionInput): RevisionRecord {
  const at = Date.now();
  const slideDir = slideHistoryDir(ctx, input.deckPath, input.index);
  const rand = Math.random().toString(36).slice(2, 6);
  const id = `${at}-${input.kind}-${rand}`;
  const dir = path.join(slideDir, id);
  mkdirSync(dir, { recursive: true });
  const files: any = {};
  const meta: any = {
    id, at, kind: input.kind, deckPath: input.deckPath, index: input.index,
    ...(input.baseHash ? { baseHash: input.baseHash } : {}),
    ...(input.localHash ? { localHash: input.localHash } : {}),
    ...(input.remoteHash ? { remoteHash: input.remoteHash } : {}),
    ...(input.hash ? { hash: input.hash } : {}),
    files,
  };
  if (typeof input.baseHtml === "string") { writeFileSync(path.join(dir, "base.html"), input.baseHtml, "utf8"); files.base = true; }
  if (typeof input.localHtml === "string") { writeFileSync(path.join(dir, "local.html"), input.localHtml, "utf8"); files.local = true; }
  if (typeof input.remoteHtml === "string") { writeFileSync(path.join(dir, "remote.html"), input.remoteHtml, "utf8"); files.remote = true; }
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  pruneRevisions(slideDir);
  return toRecord(meta, dir);
}

/** Whether a revision with this exact saved-content hash already exists. */
export function hasRevisionWithHash(ctx: any, deckPath: string, index: number, hash: string): boolean {
  if (!hash) return false;
  const slideDir = slideHistoryDir(ctx, deckPath, index);
  let names: string[] = [];
  try { names = readdirSync(slideDir).filter((n) => !n.startsWith(".")); } catch { return false; }
  for (const n of names) {
    const meta = readMeta(path.join(slideDir, n, "meta.json"));
    if (meta && String(meta.hash || "") === hash) return true;
  }
  return false;
}

/** Find the html whose hash matches `baseHash` (the three-way merge base). */
export function findBaseHtml(ctx: any, deckPath: string, index: number, baseHash: string): string | undefined {
  if (!baseHash) return undefined;
  const slideDir = slideHistoryDir(ctx, deckPath, index);
  let names: string[] = [];
  try { names = readdirSync(slideDir).filter((n) => !n.startsWith(".")); } catch { return undefined; }
  names.sort().reverse();
  // 1) Any revision whose stored content hash matches the baseline.
  for (const n of names) {
    const dir = path.join(slideDir, n);
    const meta = readMeta(path.join(dir, "meta.json"));
    if (!meta) continue;
    if (meta.kind !== "base" && meta.kind !== "save" && meta.kind !== "merged" && meta.kind !== "restore") continue;
    if (String(meta.hash || "") !== baseHash) continue;
    try {
      const p = path.join(dir, "local.html");
      return existsSync(p) ? readFileSync(p, "utf8") : undefined;
    } catch { return undefined; }
  }
  // 2) Fallback: a save revision whose recorded pre-save base matches the baseline.
  for (const n of names) {
    const dir = path.join(slideDir, n);
    const meta = readMeta(path.join(dir, "meta.json"));
    if (!meta || meta.kind !== "save") continue;
    if (String(meta.baseHash || "") !== baseHash) continue;
    try {
      const p = path.join(dir, "base.html");
      return existsSync(p) ? readFileSync(p, "utf8") : undefined;
    } catch { return undefined; }
  }
  return undefined;
}

function previewOf(record: RevisionRecord): { preview?: string; size?: number } {
  const file = record.files.local || record.files.remote;
  if (!file) return {};
  try {
    const st = statSync(file);
    const fd = openSync(file, "r");
    let head = "";
    try {
      const buf = Buffer.allocUnsafe(Math.min(4096, st.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, n).toString("utf8");
    } finally { closeSync(fd); }
    const text = head.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return { preview: text.slice(0, 90), size: st.size };
  } catch {
    return {};
  }
}

/** Keep history folders aligned with slide indices after insert/delete page operations. */
export function shiftHistoryForPageOp(ctx: any, deckPath: string, op: "insert" | "delete", index: number): void {
  const deckDir = path.join(historyRoot(ctx), deckHistoryKey(deckPath));
  let names: string[] = [];
  try { names = readdirSync(deckDir); } catch { return; }
  const nums = names.filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b);
  const rewriteIndex = (slideDir: string, nextIndex: number) => {
    let revs: string[] = [];
    try { revs = readdirSync(slideDir).filter((n) => !n.startsWith(".")); } catch { return; }
    for (const rev of revs) {
      const metaFile = path.join(slideDir, rev, "meta.json");
      const meta = readMeta(metaFile);
      if (!meta) continue;
      meta.index = nextIndex;
      try { writeFileSync(metaFile, JSON.stringify(meta, null, 2), "utf8"); } catch { /* best-effort */ }
    }
  };
  if (op === "delete") {
    // Drop the deleted slide's history folder and shift every higher index down by one.
    try { rmSync(path.join(deckDir, String(index)), { recursive: true, force: true }); } catch { /* ignore */ }
    for (const n of nums.filter((x) => x > index)) {
      const from = path.join(deckDir, String(n));
      const to = path.join(deckDir, String(n - 1));
      try {
        if (existsSync(to)) rmSync(to, { recursive: true, force: true });
        if (!existsSync(from)) continue;
        renameSync(from, to);
        rewriteIndex(to, n - 1);
      } catch { /* best-effort */ }
    }
    return;
  }
  // insert after `index`: every index >= index + 1 moves up by one (descending avoids collisions)
  for (const n of nums.filter((x) => x >= index + 1).sort((a, b) => b - a)) {
    const from = path.join(deckDir, String(n));
    const to = path.join(deckDir, String(n + 1));
    try {
      if (existsSync(to)) rmSync(to, { recursive: true, force: true });
      renameSync(from, to);
      rewriteIndex(to, n + 1);
    } catch { /* best-effort */ }
  }
}

/** Load one revision (meta + stored local html). Returns null when the id/dir is unknown. */
export function getRevision(ctx: any, deckPath: string, index: number, id: string): { record: RevisionRecord; localHtml?: string } | null {
  if (!id || /[\\/]/.test(id) || id.includes("..")) return null;
  const slideDir = slideHistoryDir(ctx, deckPath, index);
  let names: string[] = [];
  try { names = readdirSync(slideDir); } catch { return null; }
  if (!names.includes(id)) return null;
  const dir = path.join(slideDir, id);
  const meta = readMeta(path.join(dir, "meta.json"));
  if (!meta) return null;
  if (Number(meta.index) !== Number(index)) return null;
  const record = toRecord(meta, dir);
  let localHtml: string | undefined;
  try {
    const p = path.join(dir, "local.html");
    if (existsSync(p)) localHtml = readFileSync(p, "utf8");
  } catch { /* ignore */ }
  return { record, localHtml };
}

/** List revisions for a deck (optionally one slide index), newest first. */
export function listHistory(ctx: any, deckPath: string, index?: number, limit = 200): RevisionRecord[] {
  const out: RevisionRecord[] = [];
  const deckDir = path.join(historyRoot(ctx), deckHistoryKey(deckPath));
  const indexes: number[] = [];
  if (typeof index === "number" && Number.isInteger(index)) {
    indexes.push(index);
  } else {
    try {
      for (const n of readdirSync(deckDir)) {
        if (/^\d+$/.test(n)) indexes.push(Number(n));
      }
    } catch { return []; }
  }
  for (const idx of indexes) {
    const slideDir = path.join(deckDir, String(idx));
    let names: string[] = [];
    try { names = readdirSync(slideDir).filter((n) => !n.startsWith(".")); } catch { continue; }
    for (const n of names) {
      const dir = path.join(slideDir, n);
      try { if (!statSync(dir).isDirectory()) continue; } catch { continue; }
      const meta = readMeta(path.join(dir, "meta.json"));
      if (meta) {
        const rec = toRecord(meta, dir);
        Object.assign(rec, previewOf(rec));
        out.push(rec);
      }
    }
  }
  out.sort((a, b) => b.at - a.at);
  return out.slice(0, Math.max(1, Math.min(1000, limit)));
}

/** Convenience: build a revision input from raw html strings (hashes auto-computed). */
export function revisionFromHtml(kind: RevisionKind, deckPath: string, index: number, html: { base?: string; local?: string; remote?: string }): RevisionInput {
  return {
    deckPath, index, kind,
    ...(html.base !== undefined ? { baseHtml: html.base, baseHash: slideHtmlHash(html.base) } : {}),
    ...(html.local !== undefined ? { localHtml: html.local, localHash: slideHtmlHash(html.local) } : {}),
    ...(html.remote !== undefined ? { remoteHtml: html.remote, remoteHash: slideHtmlHash(html.remote) } : {}),
  };
}
