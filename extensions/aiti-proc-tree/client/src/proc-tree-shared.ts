/**
 * aiti-proc-tree · tiny shared constants between the thin entry and the heavy app chunk.
 * Kept dependency-light so the entry (always loaded) never pulls the panel implementation.
 */
import { apiUrl } from "./host-shim";

export const PT_KEY = "aiti-proc-tree:panel";

export function ptIconUrl(): string {
  return apiUrl("/api/extensions/aiti-proc-tree/assets/icons/process-tree.svg");
}
