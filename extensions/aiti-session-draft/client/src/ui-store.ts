/** Small module store for the pad's own window preference (minimized to the corner bar). */
import { useEffect, useState } from "react";

const STORAGE_KEY = "aiti-session-draft:minimized";
const listeners = new Set<() => void>();
let minimized = read();

function read(): boolean {
  try { return localStorage.getItem(STORAGE_KEY) === "1"; } catch { return false; }
}

export function isMinimized(): boolean { return minimized; }

export function setMinimized(next: boolean): void {
  if (minimized === next) return;
  minimized = next;
  try { localStorage.setItem(STORAGE_KEY, next ? "1" : "0"); } catch { /* storage disabled */ }
  for (const listener of [...listeners]) { try { listener(); } catch { /* ignore */ } }
}

export function subscribeUi(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useMinimized(): boolean {
  const [value, setValue] = useState(minimized);
  useEffect(() => subscribeUi(() => setValue(minimized)), []);
  return value;
}
