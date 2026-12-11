/**
 * keybindings-sync — the browser half of the user binding file: load it at
 * boot, apply it to the registry, and save it back when the manager edits it.
 *
 * The server owns the file; this module owns the round trip. Applying is a
 * plain `setKeybindingSources({ user })` (the registry re-resolves and
 * re-renders), so every page shows the new keys without a reload. Errors are
 * never thrown at the caller: a failed load merely means "defaults only", and
 * a failed save reports its message so the panel can show it.
 */

import { apiUrl } from "../base-path.ts";
import {
  setKeybindingSources,
  setKeybindingsEnabled,
} from "./keybindings-runtime.ts";
import type { UserBindingDeclaration } from "./keybindings.ts";
import type { KeybindingsDocument } from "../keybindings-shared.ts";

let loaded = false;
/**
 * Same-browser, cross-tab channel: a save in one tab applies in every other tab
 * of this browser at once. Other browsers/profiles still pick the file up on
 * their next load (a server-side broadcast is the remaining step).
 */
const CHANNEL_NAME = "pi-web:keybindings";
let channel: BroadcastChannel | null = null;

function openChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel !== "function") return null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent) => {
      const data = event.data as { enabled?: boolean; bindings?: UserBindingDeclaration[] } | null;
      if (!data || !Array.isArray(data.bindings)) return;
      setKeybindingSources({ user: data.bindings });
      setKeybindingsEnabled(data.enabled !== false);
    };
    return channel;
  } catch {
    channel = null;
    return null;
  }
}
/**
 * Bumped whenever a save starts. A load that was already in flight when the
 * user saved must not apply its older answer and silently drop the edit (the
 * boot-time read can land after the panel's first save).
 */
let saveEpoch = 0;

async function request(method: "GET" | "PUT", body?: KeybindingsDocument): Promise<Response> {
  return fetch(apiUrl("/api/keybindings"), {
    method,
    cache: "no-store",
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
}

export interface KeybindingsLoadResult {
  ok: boolean;
  error?: string;
  enabled: boolean;
  bindings: UserBindingDeclaration[];
}

/**
 * Reads the user layer and applies it. Idempotent: called once per page from
 * the extension-slot provider's boot effect, and again after a save.
 */
export async function loadUserKeybindings(): Promise<KeybindingsLoadResult> {
  const epochAtStart = saveEpoch;
  try {
    const response = await request("GET");
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}`, enabled: true, bindings: [] };
    const doc = (await response.json()) as Partial<KeybindingsDocument>;
    // A save finished while this read was in flight: its document is newer.
    if (epochAtStart !== saveEpoch) return { ok: true, enabled: doc.enabled !== false, bindings: Array.isArray(doc.bindings) ? doc.bindings : [] };
    const bindings = Array.isArray(doc.bindings) ? doc.bindings : [];
    const enabled = doc.enabled !== false;
    setKeybindingSources({ user: bindings });
    setKeybindingsEnabled(enabled);
    loaded = true;
    openChannel();
    return { ok: true, enabled, bindings };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), enabled: true, bindings: [] };
  }
}

/** Whether the user file has been read at least once on this page. */
export function userKeybindingsLoaded(): boolean {
  return loaded;
}

export interface KeybindingsSaveResult {
  ok: boolean;
  error?: string;
  errors?: string[];
}

/**
 * Writes the user layer and applies it. The panel sends the whole document it
 * built, so a removal is just a shorter list.
 */
export async function saveUserKeybindings(doc: KeybindingsDocument): Promise<KeybindingsSaveResult> {
  saveEpoch += 1;
  try {
    const response = await request("PUT", doc);
    const payload = await response.json().catch(() => ({})) as Partial<KeybindingsDocument> & { error?: string; errors?: string[] };
    if (!response.ok) {
      return { ok: false, error: payload.error ?? `HTTP ${response.status}`, errors: payload.errors };
    }
    const bindings = Array.isArray(payload.bindings) ? payload.bindings : doc.bindings;
    setKeybindingSources({ user: bindings });
    setKeybindingsEnabled(payload.enabled !== false);
    loaded = true;
    openChannel()?.postMessage({ enabled: payload.enabled !== false, bindings });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}