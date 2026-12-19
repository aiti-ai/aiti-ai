import { NextResponse } from "next/server";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";
import { attachIfBridged } from "@/lib/session";
import { invalidateSessionListCache, resolveSessionPath } from "@/lib/session-reader";
import { errorMessage, httpErrorStatus } from "@/lib/errors";
import { autoNameForkFromInput, autoNameProviderOwned, findSessionFileOwner, generateTitleForLiveSession } from "@/lib/session-auto-name";
import { SESSION_BRIDGED_CODE, TUI_ATTACH_BACKEND } from "@/lib/session-owner";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  // TUI bridge claims the file: the single-writer gate forbids a local runtime. The
  // `code` lets the frontend tell this apart from a real failure and degrade to a
  // manual rename (parsing the message text alone is brittle).
  const bridgedConflict = () =>
    NextResponse.json(
      { error: "session bridged; auto-name skipped", code: SESSION_BRIDGED_CODE },
      { status: 409 },
    );

  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // A fork's first new input names it (hooks/useAgentSession.ts triggers this
    // after the send): the input plus a little inherited context, once, only
    // while the fork still carries its placeholder name. No runtime is needed.
    const body = await req.json().catch(() => null) as { basis?: unknown; text?: unknown } | null;
    if (body?.basis === "latest-input") {
      const text = typeof body.text === "string" ? body.text : "";
      // The TUI owns its file: name it through the bridge, never a disk append behind it.
      const owner = await findSessionFileOwner(filePath);
      const result = await autoNameForkFromInput(id, filePath, text, undefined, { requireLiveWrite: owner?.type === TUI_ATTACH_BACKEND });
      return NextResponse.json({ title: result.title, usage: result.usage ?? null }, { headers: { "Cache-Control": "no-store" } });
    }

    // Provider-owned file (e.g. an aiti-pi-agent spawn session): the single-writer
    // gate forbids a local runtime, so the name is generated without one — file /
    // handle read + one-shot model call + handle RPC or file append. See
    // lib/session-auto-name.ts. This runs BEFORE the bridge check: attachIfBridged
    // now also revives provider sessions (detached wrapper / spawn resume), and a
    // naming request must not pull a subprocess up just to be named.
    const owner = await findSessionFileOwner(filePath);
    if (owner) {
      // Every provider-owned file is named without a local runtime: read through
      // the live handle (or the file), one-shot invokeAI, write through the handle
      // RPC. The TUI attach backend is included: its bridge protocol carries
      // get_messages / set_session_name and the pi process stays the sole writer.
      // Only an unreachable bridge keeps the 409 (frontend degrades to a rename).
      const isTui = owner.type === TUI_ATTACH_BACKEND;
      try {
        const result = await autoNameProviderOwned(id, filePath, undefined, { requireLiveWrite: isTui });
        return NextResponse.json({ title: result.title, usage: result.usage ?? null });
      } catch (e) {
        if (isTui && (e as { status?: number }).status === 409) return bridgedConflict();
        throw e;
      }
    }

    // Detect bridge occupation for non-owned files (same as agent/[id] POST): a
    // session claimed by a TUI bridge must not start a local runtime for the naming
    // turn (it would double-write the file); attachIfBridged also cleans up the
    // race window (kills the twin).
    try {
      const bridged = await attachIfBridged(filePath);
      if (bridged?.isAlive()) return bridgedConflict();
    } catch (e) {
      if ((e as { name?: string }).name === "BridgeOccupiedError") return bridgedConflict();
      throw e;
    }

    const existing = getRpcSession(id);
    let session: NonNullable<typeof existing>;
    if (existing?.isAlive()) {
      session = existing;
    } else {
      try {
        ({ session } = await startRpcSession(id, filePath, undefined));
      } catch (e) {
        // A bridge-occupied session cannot start a local runtime — fall back to skipping auto-naming
        // (the TUI side can name the session itself)
        if ((e as { name?: string }).name === "BridgeOccupiedError") return bridgedConflict();
        throw e;
      }
    }

    // globalThis keeps wrappers alive across dev hot reloads; older instances
    // may predate waitUntilReady(), but those have already completed startup.
    await session.waitUntilReady?.();
    // Running session: snapshot its live transcript and name it through our own
    // invokeAI chain, then write back through the runtime (setSessionName).
    const result = await generateTitleForLiveSession(id, session.inner as unknown as AgentSession);

    if (!session.isAlive()) {
      return NextResponse.json(
        { error: "The session was closed while its title was being generated. Please try again." },
        { status: 409 },
      );
    }

    session.inner.setSessionName(result.title);
    invalidateSessionListCache();
    return NextResponse.json({ title: result.title, usage: result.usage ?? null });
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: httpErrorStatus(error) },
    );
  }
}
