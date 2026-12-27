"use client";

import { useEffect } from "react";
import { installNetworkStatusMonitor } from "@/lib/network-status";

/** Mount point for the app-wide network status monitor: installs the offline/online and
 *  visibility listeners once in the root layout (idempotent, renders nothing). */
export function NetworkStatusMonitor() {
  useEffect(() => {
    installNetworkStatusMonitor();
  }, []);
  return null;
}
