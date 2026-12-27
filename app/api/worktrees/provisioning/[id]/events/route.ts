import {
  getProvisioningSnapshot,
  isTerminalProvisioningState,
  subscribeProvisioning,
  type ProvisioningEvent,
  type ProvisioningSnapshot,
} from "@/lib/worktree-provisioning";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEARTBEAT_MS = 15_000;

function doneEvent(snapshot: ProvisioningSnapshot) {
  return { state: snapshot.state, exitCode: snapshot.exitCode, ...(snapshot.error ? { error: snapshot.error } : {}) };
}

// GET /api/worktrees/provisioning/[id]/events
// SSE: one `snapshot` first, then state/output/warning, then done and close.
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const initial = await getProvisioningSnapshot(id);
  if (!initial) return new Response("Provisioning job not found", { status: 404 });

  const encoder = new TextEncoder();
  let stop: () => void = () => undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;
      const cleanup = (closeController: boolean) => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
        req.signal.removeEventListener("abort", abort);
        if (closeController) {
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
      };
      const abort = () => cleanup(true);
      stop = () => cleanup(true);
      const write = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup(false);
        }
      };
      const forward = (event: ProvisioningEvent) => {
        if (event.type === "output") {
          write("output", { text: event.text });
        } else if (event.type === "state") {
          write("state", event);
        } else if (event.type === "warning") {
          write("warning", event);
        } else if (event.type === "done") {
          write("done", event);
          cleanup(true);
        }
      };

      req.signal.addEventListener("abort", abort);
      write("snapshot", initial);
      if (isTerminalProvisioningState(initial.state)) {
        write("done", doneEvent(initial));
        cleanup(true);
        return;
      }
      unsubscribe = subscribeProvisioning(id, forward);
      // Close the gap between the first snapshot and the subscription: a job
      // that finished meanwhile has no future event to deliver.
      void getProvisioningSnapshot(id).then((current) => {
        if (closed || !current) return;
        if (isTerminalProvisioningState(current.state)) {
          write("done", doneEvent(current));
          cleanup(true);
        }
      });
      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch {
          cleanup(false);
        }
      }, HEARTBEAT_MS);
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
