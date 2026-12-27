/**
 * scene-watch — fs.watch registry for project scene.json files.
 *
 * Event-driven only (extension hard rule: no polling). One watcher per project
 * dir with reference counting; events are debounced, parse-checked and
 * content-hashed, then published on the "aiti-video-studio:scene" event-bus
 * topic so open panels can follow external edits (agent tools, ai-fix
 * write-back, CLI, hand editors) smoothly.
 *
 * Dedup semantics: the hash only suppresses IDENTICAL-content repeat frames; it
 * does not distinguish writers — in-process writes (writeSceneFile / ai-fix
 * write-back / video_scene_save) publish like any other edit, which is exactly
 * the "AI changed the scene → the panel follows" mechanism.
 *
 * A half-written (unparseable) read retries ONCE after a short delay — a single
 * event-driven retry, still no polling. Watcher runtime errors (project dir
 * removed, inotify overflow) drop the entry and publish an error frame so the
 * client can notify once instead of leaking a dead watcher.
 */
import { watch, readFileSync, statSync, existsSync, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export const SCENE_TOPIC = "aiti-video-studio:scene";

export interface SceneWatchFrame {
  kind: "scene";
  projectId: string;
  dir: string;
  mtimeMs: number;
  hash: string;
  ts: number;
  error?: string;
}

export type SceneWatchPublish = (topic: string, frame: SceneWatchFrame) => void;

interface Entry {
  watcher: FSWatcher;
  /** Project keys sharing this dir (1:1 in practice; a set keeps it honest). */
  refs: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  lastHash: string;
  retrying: boolean;
}

const DEBOUNCE_MS_DEFAULT = 300;
const RETRY_MS_DEFAULT = 500;

export class SceneWatchRegistry {
  private entries = new Map<string, Entry>();
  private publish: SceneWatchPublish;
  private debounceMs: number;
  private retryMs: number;

  constructor(opts: { publish: SceneWatchPublish; debounceMs?: number; retryMs?: number }) {
    this.publish = opts.publish;
    this.debounceMs = opts.debounceMs ?? DEBOUNCE_MS_DEFAULT;
    this.retryMs = opts.retryMs ?? RETRY_MS_DEFAULT;
  }

  /** Watch `<dir>/scene.json` for a project key (reference-counted). */
  watch(projectKey: string, dir: string): { ok: boolean; error?: string } {
    const key = resolve(dir);
    const existing = this.entries.get(key);
    if (existing) {
      existing.refs.add(projectKey);
      return { ok: true };
    }
    let watcher: FSWatcher;
    try {
      watcher = watch(key, (_event, filename) => {
        // filename can be null on some platforms (cannot filter) — schedule anyway.
        // Windows (ReadDirectoryChangesW) does not guarantee the reported case and
        // delivers rename events for atomic-save editors; case-fold the compare.
        if (filename !== null && filename !== undefined && filename.toLowerCase() !== "scene.json") return;
        this.schedule(key);
      });
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message || e) };
    }
    const entry: Entry = { watcher, refs: new Set([projectKey]), timer: null, retryTimer: null, lastHash: "", retrying: false };
    this.entries.set(key, entry);
    watcher.on("error", () => {
      // Windows: ReadDirectoryChangesW raises on its internal buffer overflow
      // (EPERM) — transient, the dir is fine; Linux: dir removed / inotify queue
      // overflow. Drop silently, then try ONE re-establish (event-driven, still
      // no polling). If the dir is gone, tell the subscribers via error frames.
      const refs = [...entry.refs];
      this.drop(key, undefined, true);
      setTimeout(() => {
        if (!existsSync(key)) {
          for (const projectKey of refs) {
            this.publish(SCENE_TOPIC, { kind: "scene", projectId: projectKey, dir: key, mtimeMs: 0, hash: "", ts: Date.now(), error: "watch lost (dir gone)" });
          }
          return;
        }
        for (const projectKey of refs) this.watch(projectKey, key);
      }, this.retryMs);
    });
    return { ok: true };
  }

  /** Drop one project key; closes the watcher when the last reference goes away. */
  unwatch(projectKey: string, dir: string): void {
    const key = resolve(dir);
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refs.delete(projectKey);
    if (entry.refs.size === 0) this.drop(key);
  }

  /** Close everything (extension shutdown). No frames published. */
  shutdownAll(): void {
    for (const key of [...this.entries.keys()]) this.drop(key, undefined, true);
  }

  activeDirs(): number {
    return this.entries.size;
  }

  private drop(key: string, reason?: string, silent = false): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    try { entry.watcher.close(); } catch { /* already closed */ }
    if (silent) return;
    for (const projectKey of entry.refs) {
      this.publish(SCENE_TOPIC, {
        kind: "scene", projectId: projectKey, dir: key, mtimeMs: 0, hash: "", ts: Date.now(),
        ...(reason ? { error: reason } : {}),
      });
    }
  }

  private schedule(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.check(key, false);
    }, this.debounceMs);
  }

  private check(key: string, isRetry: boolean): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    const file = join(key, "scene.json");
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      return; // deleted mid-write / project gone: wait for the next event
    }
    try {
      JSON.parse(content);
    } catch {
      // Half-written read. One event-driven retry, then give up (the writer's
      // completion fires another watch event anyway on every real write).
      if (isRetry || entry.retrying) return;
      entry.retrying = true;
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null;
        entry.retrying = false;
        this.check(key, true);
      }, this.retryMs);
      return;
    }
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
    if (hash === entry.lastHash) return;
    entry.lastHash = hash;
    let mtimeMs = 0;
    try { mtimeMs = statSync(file).mtimeMs; } catch { /* frame still useful without mtime */ }
    for (const projectKey of entry.refs) {
      this.publish(SCENE_TOPIC, { kind: "scene", projectId: projectKey, dir: key, mtimeMs, hash, ts: Date.now() });
    }
  }
}

/** Module-level registry (index.ts startup wires it; routes call these helpers). */
let registry: SceneWatchRegistry | null = null;

export function initSceneWatch(opts: { publish: SceneWatchPublish; debounceMs?: number; retryMs?: number }): void {
  registry?.shutdownAll();
  registry = new SceneWatchRegistry(opts);
}

export function sceneWatchProject(projectKey: string, dir: string): { ok: boolean; error?: string } {
  if (!registry) return { ok: false, error: "scene watch not initialized" };
  return registry.watch(projectKey, dir);
}

export function sceneUnwatchProject(projectKey: string, dir: string): void {
  registry?.unwatch(projectKey, dir);
}

export function shutdownSceneWatch(): void {
  registry?.shutdownAll();
  registry = null;
}
