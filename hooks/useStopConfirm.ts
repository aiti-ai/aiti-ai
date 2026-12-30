import { useSyncExternalStore } from "react";
import {
  getStopConfirmMode,
  isStopConfirmArmed,
  setStopConfirmMode,
  subscribeStopConfirmArmed,
  subscribeStopConfirmMode,
  type StopConfirmMode,
} from "../lib/stop-confirm.ts";

function subscribeMode(listener: () => void): () => void {
  return subscribeStopConfirmMode(listener);
}

/** The stop-key confirm mode in effect on this browser (`Settings > Chat`). */
export function useStopConfirmMode(): StopConfirmMode {
  return useSyncExternalStore(subscribeMode, getStopConfirmMode, () => "double");
}

/** Whether the double-press stop window is open (the composer hint shows). */
export function useStopConfirmArmed(): boolean {
  return useSyncExternalStore(subscribeStopConfirmArmed, isStopConfirmArmed, () => false);
}

export { setStopConfirmMode };
