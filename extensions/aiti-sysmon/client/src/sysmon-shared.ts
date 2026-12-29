/**
 * aiti-sysmon · tiny shared constants between the thin entry and the heavy app chunk.
 * Kept dependency-light so the entry (always loaded) never pulls the panel implementation.
 */
import { apiUrl } from "./host-shim";

export const SY_KEY = "aiti-sysmon:panel";

/** Complete URL form of the extension-local dock icon (five-form contract, {url}). */
export function gaugeIconUrl(): string {
  return apiUrl("/api/extensions/aiti-sysmon/assets/icons/gauge.svg");
}
