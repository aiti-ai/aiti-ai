/**
 * Cold external-session history service (pi-web external-agent cold-open plan, E1/E2/E15/E17).
 *
 * session-manager already owns the authoritative AgentAdapter readers for 30+
 * agent families. This module exposes their indexed messages in the SAME raw
 * shape the live handles' `get_messages` returns, so pi-web can render a cold
 * external session without spawning any backend process.
 *
 * Wire contract (service key `session-manager.externalHistory`):
 *   read(ref) -> { messages, model?, name?, sourceEntryIds? } | null
 * The caller passes a composite `agent:sid` id (or any ref the index resolves).
 * Core never learns an agent's storage format.
 */
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import { join, resolve } from "node:path";
import { createSeedToolReplay } from "@aiti-ai/ext-shared/seed-tool";
import type { IndexedMessage, SessionFileMeta } from "../lib/session-file.ts";
import { ensureProviders, resolveExtId } from "./ext-sources.ts";
import { loadSettings, runtime, saveSettings, syncIndex, type ExtCoreLike } from "./runtime.ts";
import { readHandoffSettings } from "../lib/handoff/handoff-config.ts";
import { writePiSession } from "../lib/agents/to-pi.ts";

export interface ExternalHistoryResult {
  /** pi-AgentMessage-shaped entries, same shape as handle `get_messages`. */
  messages: Record<string, unknown>[];
  model?: { id: string; provider: string };
  name?: string;
  /** Adapter-native message ids, parallel to `messages`, for search-result location (E17). */
  sourceEntryIds: string[];
}

type Indexed = IndexedMessage & { entryId?: string };

/** data: URL / remote URL → pi image content blocks (E15; same policy as the qoder seed path). */
function imageBlocks(images: Indexed["images"], deferMedia?: boolean): Array<Record<string, unknown>> {
  if (!Array.isArray(images)) return [];
  const out: Array<Record<string, unknown>> = [];
  let deferred = 0;
  for (const item of images) {
    if (!item || typeof item !== "object") continue;
    const dataUrl = typeof item.dataUrl === "string" ? item.dataUrl : "";
    if (!dataUrl) continue;
    if (/^https?:\/\//i.test(dataUrl)) {
      // Remote URLs carry no inline payload (Qoder uploads screenshots and stores a
      // signed URL), so deferring them only loses the attachment.
      out.push({ type: "image", source: { type: "url", ...(item.mime ? { media_type: item.mime } : {}), url: dataUrl } });
      continue;
    }
    if (deferMedia) {
      // E15/E12: never ship base64 on the first screen. The row keeps a text
      // marker so the user knows an attachment exists (same bounded fallback
      // the local path uses when no per-entry image route is available).
      deferred++;
      continue;
    }
    const inline = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (inline) {
      out.push({ type: "image", source: { type: "base64", media_type: inline[1], data: inline[2] } });
    }
  }
  if (deferred > 0) out.push({ type: "text", text: `[${deferred} image${deferred > 1 ? "s" : ""} omitted]` });
  return out;
}

/**
 * Convert indexed messages into live-shaped raw entries.
 *
 * Tool rows take over the whole entry (same as the five seedHistory producers);
 * an absent tool output replays only the call card. Per-row model/provider win
 * over the session-level fallback. Order is the adapter order (append-only).
 */
export function indexedToRawMessages(
  indexed: Indexed[],
  meta: Partial<SessionFileMeta> = {},
  opts: { idPrefix?: string; deferMedia?: boolean } = {},
): { messages: Record<string, unknown>[]; sourceEntryIds: string[] } {
  const out: Record<string, unknown>[] = [];
  const sourceEntryIds: string[] = [];
  const replay = createSeedToolReplay(opts.idPrefix || "cold-tool");
  const fallbackModel = typeof meta.model === "string" ? meta.model : "";
  for (const m of Array.isArray(indexed) ? indexed : []) {
    if (!m || typeof m !== "object") continue;
    const role = m.role === "assistant" ? "assistant" : m.role === "toolResult" || m.role === "tool" ? "toolResult" : "user";
    const model = (typeof m.model === "string" && m.model) || fallbackModel;
    const provider = (typeof m.provider === "string" && m.provider) || "";
    const text = typeof m.text === "string" ? m.text : "";
    const timestamp = typeof m.ts === "string" ? m.ts : undefined;
    const withTs = (msg: Record<string, unknown>): Record<string, unknown> =>
      timestamp ? { ...msg, timestamp } : msg;

    if (role === "assistant") {
      // Reasoning rides before the row it belongs to (tool card or text bubble), the
      // same order the live handles' seed produces; dropping it here left cold pages
      // without any thinking block while the live transcript had them.
      const thinking = typeof m.thinking === "string" ? m.thinking : "";
      if (thinking.trim()) {
        out.push(withTs({
          role: "assistant",
          content: [{ type: "thinking", thinking }],
          ...(model ? { model } : {}),
          ...(provider ? { provider } : {}),
        }));
        sourceEntryIds.push(String(m.entryId ?? ""));
      }
      const tool = replay.entries(m.tool, { ...(model ? { model } : {}), ...(provider ? { provider } : {}) });
      if (tool) {
        for (const entry of tool) {
          out.push(withTs(entry));
          sourceEntryIds.push(String(m.entryId ?? ""));
        }
        continue;
      }
      out.push(withTs({
        role: "assistant",
        content: text ? [{ type: "text", text }] : [],
        ...(model ? { model } : {}),
        ...(provider ? { provider } : {}),
      }));
      sourceEntryIds.push(String(m.entryId ?? ""));
      continue;
    }
    if (role === "toolResult") {
      const t = (m.tool && typeof m.tool === "object" ? m.tool : {}) as { callID?: string; name?: string; output?: string; isError?: boolean };
      out.push(withTs({
        role: "toolResult",
        toolCallId: t.callID || m.entryId || `cold-tool-result-${out.length}`,
        ...(t.name ? { toolName: t.name } : {}),
        content: [{ type: "text", text }],
        ...(t.isError ? { isError: true } : {}),
      }));
      sourceEntryIds.push(String(m.entryId ?? ""));
      continue;
    }
    const images = imageBlocks(m.images, opts.deferMedia);
    if (!text.trim() && images.length === 0) continue;
    out.push(withTs({
      role: "user",
      content: images.length === 0 ? text : [...(text ? [{ type: "text", text }] : []), ...images],
    }));
    sourceEntryIds.push(String(m.entryId ?? ""));
  }
  return { messages: out, sourceEntryIds };
}

/** Small process-local LRU keyed by normalized ref; keeps cold paging cheap (E12). */
const MAX_ENTRIES = 2000;
const MAX_BYTES = 64 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60_000; // E12 fallback TTL for sources without rev/mtime
const cache = new Map<string, { value: ExternalHistoryResult; bytes: number; at: number }>();

function cacheKey(ref: string, deferMedia: boolean): string {
  return `${deferMedia ? "d" : "f"}:${ref}`;
}

function estimatedBytes(v: ExternalHistoryResult): number {
  return Math.min(1_000_000, JSON.stringify(v.messages).length * 2) + 512;
}

function cacheGet(key: string): ExternalHistoryResult | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) { cache.delete(key); return undefined; }
  cache.delete(key);
  cache.set(key, hit); // LRU touch
  return hit.value;
}

function cacheSet(key: string, value: ExternalHistoryResult): void {
  cache.set(key, { value, bytes: estimatedBytes(value), at: Date.now() });
  let total = 0;
  for (const [k, entry] of cache) {
    total += entry.bytes;
    if (cache.size > MAX_ENTRIES || total > MAX_BYTES) cache.delete(k);
  }
}

/** Test hook: cold cache is process-local and never persisted. */
export function clearExternalHistoryCacheForTest(): void {
  cache.clear();
}

export interface ExternalHistoryDeps {
  configDir?: string;
  /** Persistent data area; falls back to `<configDir>/../state` for old hosts. */
  stateDir?: string;
  /** Declared feature values (extman); absent keeps every handoff default. */
  featureValue?: (id: string) => unknown;
  homeDir?: () => string | Promise<string>;
  core?: ExtCoreLike | null;
}

type ParseResult = { meta: Record<string, unknown>; messages: Array<Record<string, unknown>> } | null;

/** Portable export payload (`pi-web/session-export@1`) built from the adapter result. */
function exportPayload(id: string, parsed: NonNullable<ParseResult>, sourceFile: string | null) {
  return {
    format: "pi-web/session-export@1",
    exportedAt: new Date().toISOString(),
    kind: "ext",
    source: { id, file: sourceFile },
    meta: parsed.meta,
    messageCount: parsed.messages.length,
    messages: parsed.messages,
    note: "Read-only export of a session (pi-web / session-manager).",
  };
}

/**
 * Service implementation factory. `parseSession` is the existing
 * `session-manager.sessions.parseSession` (adapter reader with path fallback).
 */
export function createExternalHistoryService(
  parseSession: (id: string) => Promise<ParseResult>,
  deps: ExternalHistoryDeps = {},
) {
  return {
    async read(ref: string, opts?: { deferMedia?: boolean; force?: boolean }): Promise<ExternalHistoryResult | null> {
      if (!ref || typeof ref !== "string") return null;
      const deferMedia = opts?.deferMedia === true;
      const key = cacheKey(ref, deferMedia);
      if (!opts?.force) {
        const hit = cacheGet(key);
        if (hit) return hit;
      }
      const parsed = await parseSession(ref).catch(() => null);
      if (!parsed) return null;
      const meta = (parsed.meta ?? {}) as Partial<SessionFileMeta>;
      const converted = indexedToRawMessages(
        (Array.isArray(parsed.messages) ? parsed.messages : []) as Indexed[],
        meta,
        { deferMedia, idPrefix: `cold-${ref}` },
      );
      const modelId = typeof meta.model === "string" && meta.model ? meta.model : undefined;
      const result: ExternalHistoryResult = {
        messages: converted.messages,
        sourceEntryIds: converted.sourceEntryIds,
        ...(modelId ? { model: { id: modelId, provider: typeof meta.agent === "string" ? meta.agent : "" } } : {}),
        ...(typeof meta.name === "string" && meta.name ? { name: meta.name } : {}),
      };
      if (!opts?.force) cacheSet(key, result);
      return result;
    },

    /** E20: portable JSON payload, optionally written into a user-picked folder. */
    async export(ref: string, opts?: { dir?: string; filename?: string }): Promise<Record<string, unknown> | null> {
      if (!deps.configDir) return null;
      await ensureProviders(deps.configDir);
      const resolved = resolveExtId(deps.configDir, ref);
      const parsed = await parseSession(ref).catch(() => null);
      let payload: Record<string, unknown> | null = null;
      if (parsed) {
        let sourceFile: string | null = null;
        try {
          const refs = await resolved?.adapter.list();
          sourceFile = refs?.find((r) => r.sid === resolved?.sid)?.path ?? null;
        } catch { /* best effort */ }
        payload = exportPayload(ref, parsed, sourceFile);
      }
      // E20-3: source deleted/archived → degrade to the 771k-row index (text + meta).
      if (!payload) {
        try {
          const row = runtime(deps.configDir).index.sessionMessages(ref, { limit: 2000 });
          if (row?.messages.length) {
            payload = {
              format: "pi-web/session-export@1",
              exportedAt: new Date().toISOString(),
              kind: "ext",
              source: { id: ref, file: null },
              meta: { ...(row.row as unknown as Record<string, unknown>), cwd: (row.row as { cwd?: string }).cwd ?? "" },
              messageCount: row.total,
              messages: row.messages.map((m) => ({ role: m.role, content: [{ type: "text", text: m.text }], timestamp: m.ts ?? undefined })),
              degraded: true,
              note: "Degraded export from the local index; the original agent source is no longer available.",
            };
          }
        } catch { /* no fallback → null below */ }
      }
      if (!payload) return null;
      if (!opts?.dir) return payload;
      // E10 option 4: write into a user-picked folder. Filename is sanitized to
      // a plain basename — no traversal / separators / reserved characters.
      const cleaned = String(opts.filename || `${ref.replace(/[^\w-]+/g, "-")}.json`)
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^[.\s]+/, "").trim();
      if (!cleaned) return null;
      const filename = /\.json$/i.test(cleaned) ? cleaned : `${cleaned}.json`;
      const dir = resolve(opts.dir);
      const stat = await fsp.stat(dir).catch(() => null);
      if (!stat?.isDirectory()) return null;
      const target = join(dir, filename);
      await fsp.writeFile(target, JSON.stringify(payload, null, 2) + "\n", "utf8");
      return { ...payload, path: target };
    },

    /** E10 option 2 / E20-4: import as a native pi session (idempotent via extImports). */
    async import(ref: string): Promise<{ sessionId: string; path: string; alreadyImported?: boolean } | null> {
      if (!deps.configDir) return null;
      await ensureProviders(deps.configDir);
      const resolved = resolveExtId(deps.configDir, ref);
      if (!resolved) return null;
      let sourceRef;
      try {
        sourceRef = (await resolved.adapter.list()).find((r) => r.sid === resolved.sid);
      } catch { return null; }
      if (!sourceRef) return null;
      const parsed = await resolved.adapter.parse(sourceRef);
      if (!parsed) return null;
      const rt = runtime(deps.configDir);
      const imports = rt.settings.extImports ??= {};
      const prior = imports[ref];
      if (prior?.sessionId && existsSync(prior.path)) return { ...prior, alreadyImported: true };
      const homeDir = String(await (deps.homeDir?.() ?? process.env.HOME ?? ""));
      if (!homeDir) return null;
      const handoff = readHandoffSettings(deps.featureValue);
      const protectDirs = Object.values(imports).flatMap((entry) =>
        entry.handoff && existsSync(entry.path) ? [entry.handoff.dir] : []
      );
      const result = writePiSession(parsed, {
        homeDir,
        agentId: resolved.adapter.id,
        sourceSid: resolved.sid,
        sourcePath: sourceRef.path,
        fallbackCwd: join(homeDir, `imported-${resolved.adapter.id}`),
        stateDir: deps.stateDir ?? join(deps.configDir, "..", "state"),
        protectDirs,
        maxHandoffBytes: handoff.maxBytes,
        tailChars: handoff.tailChars,
      });
      if (!result) return null;
      imports[ref] = { sessionId: result.sessionId, path: result.path, handoff: result.handoff };
      // Keep extSources / registered-provider watermarks from the disk snapshot
      // (same rule as the existing session-manager import route).
      const disk = loadSettings(deps.configDir);
      saveSettings(deps.configDir, {
        ...rt.settings,
        extSources: disk.extSources,
        extRegisteredProviders: (disk as unknown as { extRegisteredProviders?: string[] }).extRegisteredProviders,
      } as typeof rt.settings);
      if (deps.core) await syncIndex(deps.configDir, deps.core).catch(() => {});
      return result;
    },
  };
}
