import { NextResponse } from "next/server";
import { getSessionListVersion } from "@/lib/session-reader";
import {
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRunningRpcSessionIds,
} from "@/lib/rpc-manager";
import { getRunningHandleIds, getHandleActivityInfos } from "@/lib/session/handle-store";
import { getBridgeRunningIds } from "@/lib/session/bridge-running";
import { mergeRunningSources } from "@/lib/running-broadcast-core";
import { ensureRunningBroadcast } from "@/lib/running-broadcast";
import { ensureServerInternetBroadcast, getServerInternetState } from "@/lib/server-internet";
import { getSessionUiStateRevision } from "@/lib/session-ui-state";
import { getSessionIdsWithUnsettledSubagentRuns } from "@/lib/subagent-runtime";

export const dynamic = "force-dynamic";

/** Running set = local rpc + handles (attach/spawn and similar backends) + TUI
 *  bridge (visible even when unclaimed), merged (design doc
 *  attach-rpc-session-running-sync §2.2; the bridge-side gap was closed after
 *  live testing on 2026-08-28).
 *  Must not be exported — Next route files may only export HTTP
 *  methods/config; extra exports are rejected by .next/types validation. */
function runningSessionIds(): string[] {
  return [...new Set([...getRunningRpcSessionIds(), ...getRunningHandleIds(), ...getBridgeRunningIds()])];
}

/** Per-id origin of the running set (extension source chips); bridge wins over handle/rpc. */
function runningSources(): Record<string, string> {
  return mergeRunningSources(
    { kind: "rpc", ids: getRunningRpcSessionIds() },
    { kind: "handle", ids: getRunningHandleIds() },
    { kind: "bridge", ids: getBridgeRunningIds() },
  );
}

// GET /api/agent/running - Lightweight snapshot for visible-tab polling.
// sessionUiStateRevision (null when unreadable) tells the sidebar its pins and
// archive changed elsewhere; it costs one stat while the file is unchanged.
// subagentsActiveSessionIds: sessions whose subagents can still start a run
// there, so the sidebar announces their completion only after the last one.
// serverNow: this server's clock, which stamps reads (`readAt`); a browser
// dates its unread markers on it (lib/unread-markers.ts), never on its own.
export async function GET() {
  // Fallback activation of the running-set broadcast (three-way changes → bus
  // running frames; normally registered by the instrumentation startup section,
  // this guards against deployment-shape differences — idempotent O(1). See
  // lib/running-broadcast.ts)
  ensureRunningBroadcast();
  // Same fallback for the server-internet broadcast (idempotent).
  ensureServerInternetBroadcast();
  return NextResponse.json(
    {
      sessionListVersion: getSessionListVersion(),
      runningSessionIds: runningSessionIds(),
      runningSources: runningSources(),
      // Backend (handle) run activity: stage/tool/input/queue/pending UI for sessions
      // that do not dispatch extension agent hooks. Live updates ride sm:handle-activity.
      runActivity: getHandleActivityInfos(),
      serverInternet: getServerInternetState(),
      awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
      completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
      subagentsActiveSessionIds: getSessionIdsWithUnsettledSubagentRuns(),
      sessionUiStateRevision: getSessionUiStateRevision(),
      serverNow: Date.now(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
