/**
 * Work-item timeline helpers, shared by the HTTP route and the agent tool.
 *
 * One place owns the merge rules so the route and the tool can never drift:
 *  - provider events come from `ProviderWorkItems.activities` (already normalized);
 *  - comments are appended unless the provider timeline already contains them;
 *  - every entry gets a platform-namespaced id (comment ids and event ids live in
 *    different numeric spaces, and two repos can reuse the same issue number);
 *  - the result is sorted oldest → newest, missing timestamps last.
 */
import type { ForgeActivity, ForgeComment, ForgeProvider, ForgeWorkItem, Http, ProviderConfig } from "./contract.ts";
import { sanitizeErrorText } from "./http.ts";

/** Server-side cache TTL for one work item's timeline. */
export const ACTIVITY_TTL = 60 * 1000;
/** Hard cap per response; the UI tells the user to open the platform for the rest. */
export const ACTIVITY_LIMIT = 200;

/** Comment → timeline entry (used by every provider without a native timeline). */
export function toCommentActivity(c: ForgeComment): ForgeActivity {
  return {
    id: `comment:${c.id}`,
    kind: "comment",
    action: "commented",
    rawAction: "comment",
    ...(c.author ? { actor: c.author } : {}),
    ...(c.createdAt !== undefined ? { createdAt: c.createdAt } : {}),
    body: c.body,
    ...(c.bodyFormat ? { bodyFormat: c.bodyFormat } : {}),
    ...(c.bodyHtml ? { bodyHtml: c.bodyHtml } : {}),
  };
}

/** Prefix ids with the platform, then order by time (stable on id). Provider ids normally
 * carry their own kind prefix (`comment:` / `event:` / `log:` / `note:` / `label:` ...); a bare
 * id gets one, so a comment and an event with the same number can never collide. */
export function mergeActivities(rows: ForgeActivity[], platform: string): ForgeActivity[] {
  const namespaced = rows.map((row) => {
    const local = String(row.id ?? "");
    return { ...row, id: `${platform}:${local.includes(":") ? local : `${row.kind}:${local}`}` };
  });
  namespaced.sort((a, b) => {
    const at = typeof a.createdAt === "number" && Number.isFinite(a.createdAt) ? a.createdAt : Number.MAX_SAFE_INTEGER;
    const bt = typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : Number.MAX_SAFE_INTEGER;
    return at - bt || String(a.id).localeCompare(String(b.id));
  });
  return namespaced;
}

export interface ActivityCollection {
  activities: ForgeActivity[];
  capabilities: { activities: boolean; timelineIncludesComments: boolean };
  /** Per-source failures, already sanitized; one failing source never drops the other. */
  partial: { comments?: string; activities?: string };
  truncated: boolean;
  platformNote?: "issues_removed";
}

function errorText(e: unknown): string {
  return sanitizeErrorText(e instanceof Error ? e.message : String(e));
}

/** Fetch + merge one work item's timeline. Never throws for a single failing source. */
export async function collectActivity(p: {
  provider: ForgeProvider;
  cfg: ProviderConfig;
  http: Http;
  item: ForgeWorkItem;
  platform: string;
}): Promise<ActivityCollection> {
  const { provider, cfg, http, item, platform } = p;
  const workItems = provider.workItems;
  const hasActivities = typeof workItems?.activities === "function";
  const partial: { comments?: string; activities?: string } = {};
  let rows: ForgeActivity[] = [];
  if (workItems && hasActivities) {
    try {
      rows = await workItems.activities!(cfg, http, item);
    } catch (e) {
      partial.activities = errorText(e);
    }
  }
  if (workItems && !workItems.timelineIncludesComments) {
    try {
      const comments = await workItems.comments(cfg, http, item);
      rows = rows.concat(comments.map(toCommentActivity));
    } catch (e) {
      partial.comments = errorText(e);
    }
  }
  const merged = mergeActivities(rows, platform);
  const activities = merged.slice(0, ACTIVITY_LIMIT);
  return {
    activities,
    capabilities: {
      activities: hasActivities,
      timelineIncludesComments: !!workItems?.timelineIncludesComments,
    },
    partial,
    truncated: merged.length > activities.length,
    /* The platform removed its native issue tracker; keep the note so the UI can say so
     * instead of pretending the work item simply has no activity. */
    ...(!hasActivities && provider.id === "bitbucket" ? { platformNote: "issues_removed" as const } : {}),
  };
}

/** Short payload for agent tools: drop fields the model does not need. */
export function activityForAgent(a: ForgeActivity): Record<string, unknown> {
  return {
    kind: a.kind,
    action: a.action,
    ...(a.rawAction ? { rawAction: a.rawAction } : {}),
    ...(a.actor ? { actor: a.actor } : {}),
    ...(a.createdAt !== undefined ? { at: new Date(a.createdAt).toISOString() } : {}),
    ...(a.body ? { body: a.body.slice(0, 2000) } : {}),
    ...(a.fields?.length ? { fields: a.fields } : {}),
  };
}
