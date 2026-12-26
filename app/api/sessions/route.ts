import { NextResponse } from "next/server";
import { createHash } from "crypto";
import {
  attachSessionProjectInfo,
  getSessionListVersion,
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
  invalidateSessionListCache,
} from "@/lib/session-reader";
import {
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRpcSessionInfos,
  getRunningRpcSessionIds,
  withSubagentDisplayStatus,
} from "@/lib/rpc-manager";
import { getHandleSessionInfos, getRunningHandleIds, getHandle, warmHandleFirstMessages } from "@/lib/session";
import { getBridgeRunningIds } from "@/lib/session/bridge-running";
import { getRegistry } from "@/lib/ext/registry";
import { getRecentProjects } from "@/lib/project-groups";
import { stampExternalSessions } from "@/lib/session/placeholder";
import { listDetachedPreferenceIds } from "@/lib/agent-starter/registry";
import { startServerPerf } from "@/lib/perf";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const perf = startServerPerf("GET /api/sessions");
  try {
    const searchParams = new URL(req.url).searchParams;
    // Extension-triggered mutations (e.g. session-manager archive) change the
    // on-disk list out from under the 5s TTL cache — let callers force a
    // fresh scan instead of waiting for the cache to expire.
    if (searchParams.get("refresh") === "1") {
      invalidateSessionListCache();
    }
    const force = searchParams.get("force") === "1";
    // `summary=1` serves header/stat metadata so the sidebar can paint without
    // waiting for every session transcript to be parsed.
    const summary = searchParams.get("summary") === "1";
    // `limit=<n>`: callers that only need the most recent rows (the welcome page's
    // recent-sessions widget asks for 8) must not transfer the whole ~2MB catalogue.
    // Rows are sorted by modified desc before slicing; the ETag then covers the slice.
    const limitRaw = Number(searchParams.get("limit") ?? 0);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 0;
    perf?.span("start");
    const persistedSessionsPromise = summary
      ? listSessionSummaries()
      : listAllSessions({ force });
    // Capture before awaiting: mutations during the scan still require a later refresh.
    const sessionListVersion = getSessionListVersion();
    const [persistedSessions, runtimeSessions] = await Promise.all([
      persistedSessionsPromise,
      attachSessionProjectInfo(getRpcSessionInfos()),
    ]);
    // Live backend sessions (attach/spawn/extension handles) — transient rows
    // so the sidebar lists them and ?session=<composite-id> restore works.
    // Warm the firstMessage cache first (backends without placeholder files, e.g. omp):
    // the first load already carries the real first user message, matching the semantics
    // of pi sessions on disk (the sidebar shows firstMessage when there is no name).
    await warmHandleFirstMessages();
    const backendRows = await attachSessionProjectInfo(getHandleSessionInfos());

    const pathKeyedHandles = backendRows.filter((r) => !r.id.startsWith("/"));
    // Subagent rows carry their actual model / thinking depth for the sidebar (#1440).
    const sessions = withSubagentDisplayStatus(mergeSessionLists(
      mergeSessionLists(persistedSessions as never[], runtimeSessions),
      pathKeyedHandles,
    ));
    perf?.span("scan+projects");
    // `projects=1`: the welcome-page helpers only need the deduplicated recent
    // project roots (count + top-N). Shipping the whole summary catalogue for
    // that (817KB with ~1.5k sessions) is pure transfer — answer with the roots.
    if (searchParams.get("projects") === "1") {
      const projectsPayload = { projects: getRecentProjects(sessions), sessionListVersion };
      const projectsBody = JSON.stringify(projectsPayload);
      const projectsEtag = `"${createHash("sha256").update(projectsBody).digest("hex")}"`;
      if (req.headers.get("if-none-match") === projectsEtag) {
        return new Response(null, { status: 304, headers: { ETag: projectsEtag, "Cache-Control": "no-store" } });
      }
      return NextResponse.json(projectsPayload, { headers: { ETag: projectsEtag, "Cache-Control": "no-store" } });
    }
    // Placeholder-row annotation: external-session placeholders found by the disk scan do
    // not carry header extension fields -- fill in the agent label from the registry
    // (frontend badges / external model directory routing depend on it).
    stampExternalSessions(sessions);
    // Placeholder-row activity time for external sessions: the placeholder file is a
    // static anchor (no message lines) and its modified time is frozen at creation --
    // continuing a chat does not update it. While the handle is alive (the user has the
    // session open), override it with the handle's last activity time so the sidebar's
    // "x ago / just now" refreshes with the conversation.
    let refreshPatched = false;
    for (const s of sessions) {
      const h = getHandle(s.id);
      const act = h?.alive() ? h.getLastActivity?.() : undefined;
      if (typeof act === "number" && act > 0) {
        s.modified = new Date(act).toISOString();
        refreshPatched = true;
      }
    }
    if (refreshPatched || limit > 0) sessions.sort((a, b) => String(b.modified ?? "").localeCompare(String(a.modified ?? "")));
    if (limit > 0) sessions.splice(limit);
    // Survive-restart markers: cold pi sessions that were last hosted detached
    // (row-menu shows "Start in process" only on those; the marker also makes
    // the next open re-host detached). One readdir, then a Set lookup per row.
    const detachedPrefIds = listDetachedPreferenceIds();
    if (detachedPrefIds.size > 0) {
      const runningIds = new Set([...getRunningRpcSessionIds(), ...getRunningHandleIds(), ...getBridgeRunningIds()]);
      for (const s of sessions) {
        // "Start in process" is a pi-only action; external agents use their own
        // provider door and must not surface the pi row-menu conversion.
        const piSession = !s.agent || s.agent === "pi";
        if (piSession && !runningIds.has(s.id) && detachedPrefIds.has(s.id)) s.detachPref = true;
      }
    }
    // Session annotation slot: extensions append their own fields (e.g. the TUI bridge's
    // in-use marker). Data ownership stays with the extension -- the core knows nothing
    // about bridge registries or other concrete formats.
    try {
      await getRegistry().dispatchSessionAnnotations(sessions);
    } catch (e) {
      console.error("[sessions] annotate failed:", e instanceof Error ? e.message : e);
    }
    // ETag/304: the first load has multiple trigger points (running backfill / SSE frames /
    // recovery flow) that can re-fetch the full list; when the list and running set are
    // unchanged -> 304 empty transfer (client sends If-None-Match). sha256 over ~250KB of
    // JSON is millisecond-scale, far cheaper than the network transfer and client-side parse.
    const payload = {
      sessions,
      sessionListVersion,
      // running = local runtime + backend sessions alive and executing + TUI bridges (visible even when unclaimed)
      runningSessionIds: [...new Set([...getRunningRpcSessionIds(), ...getRunningHandleIds(), ...getBridgeRunningIds()])],
      awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
      completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
    };
    const body = JSON.stringify(payload);
    const etag = `"${createHash("sha256").update(body).digest("hex")}"`;
    if (req.headers.get("if-none-match") === etag) {
      const notModified = new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "no-store" } });
      return perf ? perf.attach(notModified) : notModified;
    }
    // The ETag is computed over the exact body NextResponse.json serializes, so the
    // client's If-None-Match matches; Next compresses the response itself (16.4.6+).
    const response = () => NextResponse.json(payload, { headers: { ETag: etag, "Cache-Control": "no-store" } });
    return perf?.attach(response()) ?? response();
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
