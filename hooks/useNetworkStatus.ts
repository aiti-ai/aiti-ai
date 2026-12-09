"use client";

import { useSyncExternalStore } from "react";
import { getNetworkStatus, onNetworkStatusChange, type NetworkStatus } from "@/lib/network-status";

const SERVER_SNAPSHOT: NetworkStatus = "online";

/** Subscribe to the page-wide network status (lib/network-status). */
export function useNetworkStatus(): NetworkStatus {
  return useSyncExternalStore(onNetworkStatusChange, getNetworkStatus, () => SERVER_SNAPSHOT);
}
