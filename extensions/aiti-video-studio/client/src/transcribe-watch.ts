/**
 * transcribe-watch — auto-transcribe audio/video chat attachments in the background.
 *
 * Why: pi-ai has no audio/video content blocks (input modalities are text+image only),
 * so non-image chat attachments land in `<cwd>/.pi-attachments/` as @mentions whose
 * content the agent cannot see. This module watches the composer for such references
 * and fires a background `transcribe/start` as soon as they appear (host upload
 * inserts @mentions → `pi-web:composer-value-written` broadcast), so the sidecar
 * transcript (`.transcript.md/.srt/.vtt/.segments.json` next to the source) exists
 * before/shortly after the user sends. The agent then reads the transcript or calls
 * the `video_transcribe` tool on any model, vision-capable or not.
 *
 * Zero polling: composer changes arrive via the host broadcast; task completion
 * arrives as a `kind:"transcribe"` frame on the event-bus topic the jobs already use.
 */
import { apiUrl, extSvc, getHostCtx, t } from "./host-shim";

const API = "/api/extensions/aiti-video-studio";
const TOPIC = "aiti-video-studio:jobs";
const DONE_KEY = "pi:vs-transcribe:done";
const DONE_CAP = 200;

const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "oga", "opus", "m4a", "aac", "flac", "weba"]);
const VIDEO_EXTS = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);
const REF_RE = /(?:^|[\s(`["'@])@?(\.pi-attachments\/([A-Za-z0-9._\-]+\.[A-Za-z0-9]+))/g;

interface MediaRef { rel: string; name: string; kind: "audio" | "video" }

/** rel-path → completion timestamp; survives reloads via localStorage. */
const done = new Map<string, number>();
/** References with a task in flight (from POST until the done/error frame). */
const pending = new Set<string>();
/** In-flight POSTs (dedupe within one scan burst). */
const starting = new Set<string>();
let busAttached = false;

function loadDone(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(DONE_KEY) || "{}") as Record<string, number>;
    for (const [k, v] of Object.entries(raw)) if (typeof v === "number") done.set(k, v);
  } catch { /* corrupted → start empty */ }
}

function saveDone(): void {
  try {
    while (done.size > DONE_CAP) {
      const oldest = [...done.entries()].sort((a, b) => a[1] - b[1])[0];
      if (!oldest) break;
      done.delete(oldest[0]);
    }
    localStorage.setItem(DONE_KEY, JSON.stringify(Object.fromEntries(done)));
  } catch { /* storage unavailable (private mode) → session-only */ }
}

function markDone(rel: string): void {
  done.set(rel, Date.now());
  pending.delete(rel);
  saveDone();
}

function notifyEnabled(): boolean {
  try {
    const f = getHostCtx()?.getFeatures?.() as Record<string, boolean | string> | undefined;
    return !f || f["transcribe.notify"] !== false;
  } catch { return true; }
}

function composerText(): string {
  return (document.querySelector("textarea[data-chat-input]") as HTMLTextAreaElement | null)?.value || "";
}

function cwdAbs(): string {
  return String((window as unknown as { __piWebCwd?: string | null }).__piWebCwd || "").replace(/\/+$/, "");
}

function refsFrom(text: string): MediaRef[] {
  const out = new Map<string, MediaRef>();
  let m: RegExpExecArray | null;
  while ((m = REF_RE.exec(String(text || "")))) {
    const rel = m[1];
    const name = m[2] || "";
    const ext = (name.split(".").pop() || "").toLowerCase();
    const kind = AUDIO_EXTS.has(ext) ? "audio" : VIDEO_EXTS.has(ext) ? "video" : null;
    if (!name || !kind || out.has(rel)) continue;
    out.set(rel, { rel, name, kind });
  }
  return [...out.values()];
}

function absPath(rel: string): string {
  const c = cwdAbs();
  return c ? `${c}/${rel}` : "";
}

// ---------- toast ----------

let toastHost: HTMLDivElement | null = null;

function ensureToastHost(): HTMLDivElement {
  if (toastHost && toastHost.isConnected) return toastHost;
  toastHost = document.createElement("div");
  toastHost.dataset.extFloatIgnore = "1";
  toastHost.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;gap:8px;pointer-events:none";
  document.body.appendChild(toastHost);
  return toastHost;
}

function toast(message: string, tone: "ok" | "warn"): void {
  try {
    const el = document.createElement("div");
    el.textContent = message;
    el.style.cssText = [
      "max-width:420px", "padding:10px 14px", "border-radius:10px", "font-size:13px", "line-height:1.45",
      "background:rgba(15,18,24,.94)", "color:#eef2f7", "box-shadow:0 6px 24px rgba(0,0,0,.35)",
      "border:1px solid rgba(255,255,255,.12)", "pointer-events:auto", "word-break:break-all",
      tone === "warn" ? "border-left:3px solid #e5484d" : "border-left:3px solid #46a758",
    ].join(";");
    const host = ensureToastHost();
    host.appendChild(el);
    setTimeout(() => { el.remove(); if (!host.hasChildNodes()) host.remove(); }, 6000);
  } catch { /* DOM unavailable */ }
}

// ---------- transcription trigger ----------

async function startTranscribe(ref: MediaRef): Promise<void> {
  if (done.has(ref.rel) || pending.has(ref.rel) || starting.has(ref.rel)) return;
  const file = absPath(ref.rel);
  if (!file) return; // no cwd yet (fresh session): the send-time scan retries
  starting.add(ref.rel);
  let taskId: string | null = null;
  try {
    const res = await fetch(apiUrl(`${API}/transcribe/start`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file }),
    });
    const data = await res.json().catch(() => null) as { ok?: boolean; cached?: boolean; taskId?: string; error?: string } | null;
    if (data?.ok) {
      taskId = data.taskId || null;
      if (data.cached) { markDone(ref.rel); return; }
      pending.add(ref.rel);
      if (notifyEnabled()) toast(t("vs.transcribe.toast.started", { name: ref.name }), "ok");
    } else {
      // Real problems only: .pi-attachments audio/video refs are always allowed, so an
      // error here is a broken file / no audio track / engine missing — tell the user.
      toast(t("vs.transcribe.toast.failed", { name: ref.name, error: String(data?.error || `HTTP ${res.status}`) }).slice(0, 300), "warn");
    }
  } catch { /* offline: the next composer event retries */ }
  finally {
    starting.delete(ref.rel);
    if (!taskId) pending.delete(ref.rel);
  }
}

function scanComposer(): void {
  for (const ref of refsFrom(composerText())) void startTranscribe(ref);
}

// ---------- event bus (task completion frames) ----------

function onFrame(f: Record<string, unknown> | null): void {
  if (!f || f.kind !== "transcribe") return;
  const file = String(f.file || "");
  const cwd = cwdAbs();
  const rel = cwd && file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file;
  const name = String(f.name || rel.split("/").pop() || rel);
  if (f.state === "done") {
    const out = Array.isArray(f.files) && f.files.length ? String(f.files[0]).split("/").pop() : "";
    markDone(rel);
    if (notifyEnabled()) toast(t("vs.transcribe.toast.done", { name, out }), "ok");
    window.dispatchEvent(new CustomEvent("aiti-video-studio:transcribe-done", { detail: { file, files: f.files } }));
  } else if (f.state === "error") {
    pending.delete(rel);
    if (notifyEnabled()) toast(t("vs.transcribe.toast.failed", { name, error: String(f.error || "unknown error") }).slice(0, 300), "warn");
  }
}

function attachBus(): boolean {
  if (busAttached) return true;
  const direct = extSvc<((h: (f: unknown) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
  const fallback = (globalThis as unknown as { __piEventBus?: { subscribeTopics?: unknown } }).__piEventBus?.subscribeTopics;
  const svc = (typeof fallback === "function" ? fallback : direct) as ((h: (f: unknown) => void, types: string[]) => { off: () => void }) | undefined;
  if (typeof svc !== "function") return false;
  try {
    svc((f: unknown) => onFrame((f as Record<string, unknown> | null) ?? null), [TOPIC]);
    busAttached = true;
  } catch { return false; }
  return true;
}

// ---------- install ----------

export function installTranscribeWatch(): void {
  loadDone();
  // Host-programmatic composer writes (upload @mentions, draft restore) broadcast here;
  // manual typing does not (and needs no transcription until send).
  window.addEventListener("pi-web:composer-value-written", scanComposer);
  // Send-time safety net: catch references added by other means (draft restore before
  // the listener attached, templates, contract injections). preSend is synchronous.
  try {
    getHostCtx()?.registerChatHook?.({
      preSend: (raw: unknown) => {
        for (const ref of refsFrom(String(raw || ""))) void startTranscribe(ref);
        return null; // never modifies the message
      },
    });
  } catch { /* hook API absent on old hosts */ }
  // The event bus extension may load after this one — retry until it is up (same
  // pattern as global-interaction: service-change hook + bounded timers + focus).
  if (!attachBus()) {
    try {
      getHostCtx()?.onExtServiceChange?.((key: string, phase: string) => {
        if (key === "aiti-event-bus.subscribe-topics" && phase === "up") attachBus();
      });
    } catch { /* optional host API */ }
    for (const ms of [300, 1500, 5000]) setTimeout(() => attachBus(), ms);
    window.addEventListener("focus", () => attachBus());
    window.addEventListener("aiti-video-studio:open", () => attachBus());
  }
  // First scan: composer may already hold references (page reload with a draft).
  scanComposer();
}
