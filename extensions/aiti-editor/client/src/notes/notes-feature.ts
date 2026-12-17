/**
 * aiti-editor · reads an extension feature flag (extman) with live updates.
 *
 * Declared features always appear in getFeatures() with their default applied; an
 * unknown id reads as enabled, matching the host's semantics.
 */
import { useEffect, useState } from "react";
import { getFeatures, onFeatureChange } from "../host-shim";

export function readFeature(id: string): boolean {
  const value = getFeatures()[id];
  return value !== false && value !== "false";
}

export function useFeature(id: string): boolean {
  const [on, setOn] = useState<boolean>(() => readFeature(id));
  useEffect(() => {
    let alive = true;
    const listener = () => { if (alive) setOn(readFeature(id)); };
    const off = onFeatureChange(listener);
    listener();
    return () => { alive = false; off(); };
  }, [id]);
  return on;
}

/** Notes UI is on unless extman turned `notes.enabled` off. */
export function useNotesEnabled(): boolean {
  return useFeature("notes.enabled");
}
