/**
 * Session ↔ work-item bindings (plan §4.2, C5): one file per session, created
 * only while a real association exists, deleted as soon as the last item
 * unbinds. Items are offline snapshots (title/status may go stale; the commit
 * path uses the snapshot so offline commits keep working).
 */
import {
  refFor,
  type PolicyItem,
} from "@aiti-ai/ext-shared/commit-policy";
import { readSession, writeSession, touchSessionRepo } from "./commit-policy-store.ts";
import { pruneSessions } from "./commit-policy-prune.ts";

export const MAX_SESSION_ITEMS = 20;

export interface BindingResult {
  sessionId: string;
  cwd: string;
  items: PolicyItem[];
  repos: string[];
  updatedAt?: number;
}

function toResult(data: ReturnType<typeof readSession>): BindingResult | null {
  if (!data) return null;
  return {
    sessionId: data.sessionId,
    cwd: data.cwd,
    items: (data.items as PolicyItem[]) || [],
    repos: data.repos || [],
    updatedAt: data.updatedAt,
  };
}

export function getBinding(sessionId: string): BindingResult | null {
  return toResult(readSession(sessionId));
}

/** Map an incoming snapshot (from a provider pick) onto the stored PolicyItem shape. */
export function snapshotToPolicyItem(snap: Record<string, unknown>): PolicyItem {
  const ref = typeof snap.ref === "string" && snap.ref
    ? snap.ref
    : refFor({
        ref: "",
        key: String(snap.key ?? snap.id ?? ""),
        number: typeof snap.number === "number" ? snap.number : undefined,
      });
  const item: PolicyItem = {
    ref,
    key: String(snap.key ?? snap.id ?? "") || undefined,
    number: typeof snap.number === "number" ? snap.number : undefined,
    title: typeof snap.title === "string" ? snap.title : undefined,
    type: typeof snap.type === "string" ? snap.type : undefined,
    status: typeof snap.status === "string" ? snap.status : undefined,
    provider: typeof snap.provider === "string" ? snap.provider : undefined,
    instance: typeof snap.instance === "string" ? snap.instance : undefined,
    url: typeof snap.url === "string" ? snap.url : undefined,
    scope: (snap.scope && typeof snap.scope === "object" ? snap.scope : undefined) as PolicyItem["scope"],
    boundAt: typeof snap.boundAt === "number" ? snap.boundAt : Date.now(),
  };
  return item;
}

export function bindItems(sessionId: string, cwd: string, snapshots: Record<string, unknown>[]): BindingResult {
  if (!sessionId) throw new Error("sessionId is required");
  const data = readSession(sessionId);
  const items: PolicyItem[] = ((data?.items as PolicyItem[]) || []).slice();
  const seen = new Set(items.map((i) => i.ref));
  for (const snap of snapshots) {
    const item = snapshotToPolicyItem(snap);
    if (!item.ref) continue;
    if (seen.has(item.ref)) continue;
    if (items.length >= MAX_SESSION_ITEMS) {
      throw new Error(`session binding limit reached (${MAX_SESSION_ITEMS} items)`);
    }
    items.push(item);
    seen.add(item.ref);
  }
  const next = writeSession({
    sessionId,
    cwd: cwd || data?.cwd || "",
    items,
    repos: data?.repos || [],
  });
  pruneSessions();
  return next
    ? toResult(next)!
    : { sessionId, cwd: cwd || "", items: [], repos: data?.repos || [] };
}

export function unbindItem(sessionId: string, refs: string[]): BindingResult {
  const data = readSession(sessionId);
  if (!data) return { sessionId, cwd: "", items: [], repos: [] };
  const drop = new Set(refs.map(String));
  const items = ((data.items as PolicyItem[]) || []).filter((i) => !drop.has(i.ref));
  const next = writeSession({ ...data, items });
  if (next) pruneSessions();
  return next
    ? toResult(next)!
    : { sessionId, cwd: data.cwd, items: [], repos: data.repos || [] };
}

/** Reorder bound items (UI up/down, D2 ordering). */
export function reorderItems(sessionId: string, refs: string[]): BindingResult {
  const data = readSession(sessionId);
  if (!data) return { sessionId, cwd: "", items: [], repos: [] };
  const items = (data.items as PolicyItem[]) || [];
  const idx = new Map(items.map((i, n) => [i.ref, n]));
  const ordered: PolicyItem[] = [];
  for (const ref of refs) {
    const at = idx.get(ref);
    if (at !== undefined) ordered.push(items[at]);
  }
  for (const i of items) if (!ordered.includes(i)) ordered.push(i);
  const next = writeSession({ ...data, items: ordered });
  return toResult(next) ?? { sessionId, cwd: data.cwd, items: ordered, repos: data.repos || [] };
}

/** Record that this session committed in a repo (managed-gate fallback list). */
export function touchRepo(sessionId: string, repoKey: string): void {
  touchSessionRepo(sessionId, repoKey);
}
