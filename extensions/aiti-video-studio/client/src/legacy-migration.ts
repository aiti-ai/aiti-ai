/**
 * legacy-migration — one-shot browser storage migration after the
 * aiti-demo-studio → aiti-video-studio rename.
 *
 * Migrates everything that can be migrated without touching unrelated state:
 *   - pinned projects (`pi:demo:pin` → `pi:video:pin`)
 *   - float/dock position keys containing the old extension id
 *   - app-center pinned/hidden arrays containing old ids
 * Runtime-only identifiers (DOM `data-demo-*`, window flags) need no migration.
 */
const OLD_ID = "aiti-demo-studio";
const NEW_ID = "aiti-video-studio";
const OLD_PIN = "pi:demo:pin";
const NEW_PIN = "pi:video:pin";

function replaceId(value: string): string {
  return value.split(OLD_ID).join(NEW_ID);
}

export function migrateLegacyStorage(): void {
  try {
    const oldPin = localStorage.getItem(OLD_PIN);
    if (oldPin && !localStorage.getItem(NEW_PIN)) localStorage.setItem(NEW_PIN, oldPin);
    if (oldPin) localStorage.removeItem(OLD_PIN);
  } catch { /* private mode / storage disabled */ }

  // keys that embed the extension id (float position, dock preference, ...)
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key) keys.push(key);
    }
    for (const key of keys) {
      if (!key.includes(OLD_ID)) continue;
      const next = replaceId(key);
      const value = localStorage.getItem(key);
      if (value !== null && !localStorage.getItem(next)) localStorage.setItem(next, value);
      localStorage.removeItem(key);
    }
  } catch { /* storage unavailable */ }

  // app-center pinned/hidden arrays store composite ids, not keys
  for (const key of ["pi:app-center:pinned:v1", "pi:app-center:hidden:v1"]) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const arr = JSON.parse(raw) as unknown;
      if (!Array.isArray(arr)) continue;
      let changed = false;
      const next = arr.map((v) => {
        if (typeof v !== "string" || !v.includes(OLD_ID)) return v;
        changed = true;
        return replaceId(v);
      });
      if (changed) localStorage.setItem(key, JSON.stringify([...new Set(next)]));
    } catch { /* malformed value — leave it */ }
  }
}
