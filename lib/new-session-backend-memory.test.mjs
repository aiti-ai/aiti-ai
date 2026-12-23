import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getWorkspaceBackend, setWorkspaceBackend } = await jiti.import("./new-session-backend-memory.ts");

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

test("returns null for an unknown workspace", () => {
  assert.equal(getWorkspaceBackend("/ws/a", createStorage()), null);
});

test("set then get round-trips the remembered backend", () => {
  const storage = createStorage();
  setWorkspaceBackend("/ws/a", "aiti-acp-agent/claude-code", storage);
  assert.equal(getWorkspaceBackend("/ws/a", storage), "aiti-acp-agent/claude-code");
});

test("workspaces are remembered independently", () => {
  const storage = createStorage();
  setWorkspaceBackend("/ws/a", "backend-a", storage);
  setWorkspaceBackend("/ws/b", "backend-b", storage);
  assert.equal(getWorkspaceBackend("/ws/a", storage), "backend-a");
  assert.equal(getWorkspaceBackend("/ws/b", storage), "backend-b");
  assert.equal(getWorkspaceBackend("/ws/c", storage), null);
});

test("an explicit built-in pick reads as null and blocks the legacy fallback", () => {
  const storage = createStorage({ "pi-web:last-session-backend": "backend-old" });
  setWorkspaceBackend("/ws/a", null, storage);
  assert.equal(getWorkspaceBackend("/ws/a", storage), null);
  // the legacy key was consumed by the first per-workspace write
  assert.equal(storage.getItem("pi-web:last-session-backend"), null);
});

test("the legacy global key only applies while the workspace map is empty", () => {
  const storage = createStorage({ "pi-web:last-session-backend": "backend-old" });
  assert.equal(getWorkspaceBackend("/ws/a", storage), "backend-old");
  setWorkspaceBackend("/ws/a", "backend-new", storage);
  assert.equal(getWorkspaceBackend("/ws/a", storage), "backend-new");
  // untouched workspaces no longer inherit the global choice
  assert.equal(getWorkspaceBackend("/ws/b", storage), null);
});

test("a null workspace never reads another workspace's entry", () => {
  const storage = createStorage();
  setWorkspaceBackend("/ws/a", "backend-a", storage);
  assert.equal(getWorkspaceBackend(null, storage), null);
});

test("corrupt or non-object storage is ignored", () => {
  for (const raw of ["{not-json", '"just a string"', "[]", "null"]) {
    const storage = createStorage({ "pi-web:last-session-backend-by-workspace": raw });
    assert.equal(getWorkspaceBackend("/ws/a", storage), null);
  }
});

test("non-string map values are dropped", () => {
  const storage = createStorage({
    "pi-web:last-session-backend-by-workspace": JSON.stringify({ "/ws/a": 42, "/ws/b": "ok" }),
  });
  assert.equal(getWorkspaceBackend("/ws/a", storage), null);
  assert.equal(getWorkspaceBackend("/ws/b", storage), "ok");
});

test("unavailable storage degrades silently", () => {
  assert.equal(getWorkspaceBackend("/ws/a", null), null);
  assert.doesNotThrow(() => setWorkspaceBackend("/ws/a", "backend-a", null));
});
