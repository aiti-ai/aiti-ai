"use client";

import { useEffect, useState } from "react";
import { subscribePageFrames } from "@/lib/agent-running-events";

/**
 * The server's own internet reachability (lib/server-internet.ts), delivered on
 * the page-wide SSE as `server-internet` frames. `null` until the first frame
 * (the SSE connection sends a snapshot on open); the module-level cache covers
 * a component that mounts after the frame already arrived.
 */
export type ServerInternetState = "online" | "down";

let lastState: ServerInternetState | null = null;

export function useServerInternet(): ServerInternetState | null {
  const [state, setState] = useState<ServerInternetState | null>(lastState);
  useEffect(() => {
    return subscribePageFrames((frame) => {
      if (frame.type !== "server-internet") return;
      const next = frame.state;
      if (next !== "online" && next !== "down") return;
      lastState = next;
      setState(next);
    });
  }, []);
  return state;
}
