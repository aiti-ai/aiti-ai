/**
 * aiti-ppt · HTML presentation deck -> PPTX from pi-web.
 *
 * Two export modes (delegated to the canonical toolkit at <repo>/skills/ppt-deck):
 *   - editable (default): dom-to-pptx -> native text boxes, shapes, tables
 *   - image: Puppeteer screenshots -> one full-slide picture per slide (PptxGenJS)
 *
 * The extension is only a UI + process boundary: it writes the uploaded HTML to a
 * temp dir, spawns `scripts/export.mjs` as a child process (never blocks the host
 * event loop), and serves the resulting file back for download.
 *
 * Toolkit lookup order: AITI_PPT_SKILL_DIR -> <cwd>/skills/ppt-deck ->
 * ~/.pi/agent/skills/ppt-deck.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, watch, writeFileSync, copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "@aiti-ai/ext-shared/paths";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

type SkillLocation = { dir: string; source: string };

/** The published toolkit installed as a dependency (walks up to the shared node_modules). */
function nodeModuleSkillDir(): string | undefined {
  try {
    const req = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), "noop.js"));
    return path.dirname(req.resolve("@aiti-ai/ppt-deck/package.json"));
  } catch {
    return undefined;
  }
}

function resolveSkillDir(): SkillLocation | null {
  const candidates: Array<[string | undefined, string]> = [
    [process.env.AITI_PPT_SKILL_DIR, "env AITI_PPT_SKILL_DIR"],
    [nodeModuleSkillDir(), "node_modules/@aiti-ai/ppt-deck"],
    [path.join(process.cwd(), "skills", "ppt-deck"), "cwd/skills/ppt-deck"],
    [path.join(agentDir(), "skills", "ppt-deck"), "agent skills/ppt-deck"],
  ];
  for (const [dir, source] of candidates) {
    if (dir && existsSync(path.join(dir, "scripts", "export.mjs"))) return { dir, source };
  }
  return null;
}

function depVersion(dir: string, name: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "node_modules", name, "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return null;
  }
}

type ExportRun = { code: number | null; stdout: string; stderr: string };

function runScript(skillDir: string, script: string, args: string[], timeoutMs = 240_000): Promise<ExportRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(skillDir, "scripts", script), ...args], {
      cwd: skillDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/** id -> exported artifact (kept for the current process; pruned after an hour). */
const artifacts = new Map<string, { file: string; name: string; createdAt: number }>();
const ARTIFACT_TTL_MS = 60 * 60 * 1000;

/** A PPT project is one visible `*.ppt.html` file in the workspace (Video Studio: marker-file project). */
function isPptHtml(file: string): boolean {
  return !!file && path.isAbsolute(file) && /\.ppt\.html$/i.test(file);
}

/** Short-lived opaque tokens for SSE URLs (a real filesystem path must never enter a URL). */
const watchTokens = new Map<string, { path: string; createdAt: number }>();
const WATCH_TOKEN_TTL_MS = 60 * 60 * 1000;

/** Directories skipped while walking a workspace for decks (build/vendor noise). */
const DECK_SCAN_SKIP_DIRS = new Set(["node_modules", "__pycache__", "target", "vendor", "coverage", "dist", "build", "out"]);
const DECK_SCAN_MAX_DEPTH = 5; // subdirectory levels below the workspace root
const DECK_SCAN_MAX_DIRS = 4000; // hard budget so a deep tree cannot stall the API

/** Every *.ppt.html under a workspace (depth-limited), newest first. */
function listDecks(dir: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let visitedDirs = 0;
  const walk = (d: string, depth: number) => {
    if (depth > DECK_SCAN_MAX_DEPTH || out.length >= 500) return;
    if (visitedDirs >= DECK_SCAN_MAX_DIRS) return;
    visitedDirs++;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= 500) return;
      if (e.name.startsWith(".") || DECK_SCAN_SKIP_DIRS.has(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.ppt\.html$/i.test(e.name)) continue;
      try {
        const st = statSync(full);
        const content = readFileSync(full, "utf8");
        out.push({
          path: full,
          name: e.name,
          dir: d,
          size: st.size,
          mtime: st.mtimeMs,
          slides: (content.match(/class="slide(?:\s|["'])/g) || []).length,
          narration: /id="aiti-ppt-narration"/.test(content),
          audio: /\.ppt\.assets\//.test(content),
        });
      } catch { /* unreadable file: skip */ }
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => Number(b.mtime) - Number(a.mtime));
}

/** SSE stream that pushes a file whenever it changes on disk (fs.watch; no polling). */
function fileWatchResponse(file: string): Response {
  const encoder = new TextEncoder();
  let watcher: ReturnType<typeof watch> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      const push = () => {
        try {
          const html = readFileSync(file, "utf8");
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ok: true, html, mtime: statSync(file).mtimeMs })}\n\n`));
        } catch { /* file temporarily absent during an atomic write */ }
      };
      push();
      try {
        // Watch the directory: editors often write a temp file and rename it over the target.
        watcher = watch(path.dirname(file), (_event, name) => {
          if (name && name !== path.basename(file)) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => { timer = null; push(); }, 120);
        });
      } catch { /* watch unsupported: the client keeps the manual reload button */ }
    },
    cancel() {
      watcher?.close();
      if (timer) clearTimeout(timer);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" },
  });
}
const ID_RE = /^aiti-ppt-[A-Za-z0-9]{6,24}$/;

function pruneArtifacts() {
  const now = Date.now();
  for (const [id, a] of artifacts) if (now - a.createdAt > ARTIFACT_TTL_MS) artifacts.delete(id);
}

/** Parse the JSON summary printed by the toolkit scripts (compact or pretty). */
function parseSummary(stdout: string): unknown {
  const raw = stdout.trim();
  const start = raw.indexOf("{");
  try { return JSON.parse(raw); } catch {
    try { return start >= 0 ? JSON.parse(raw.slice(start)) : null; } catch { return null; }
  }
}

/** Local origin + basePath of this pi-web instance (for self-requests to other extensions). */
function apiBase(req: Request): string {
  const u = new URL(req.url, "http://127.0.0.1:3001");
  const origin = "http://127.0.0.1:" + u.port;
  // Next strips basePath from req.url inside route handlers, so prefer the env value.
  const fromPath = u.pathname.match(/^(\/[^/]+)?\/api\/extensions\//)?.[1] || "";
  const envBase = (process.env.PI_WEB_BASE_PATH || "").replace(/\/$/, "");
  return origin + (envBase || fromPath);
}

const AUDIO_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".webm": "audio/webm",
};

/** Absolute audio file referenced by a deck (confined to the deck dir, audio extension only). */
function audioFileOf(deckPath: string, rel: string): string | null {
  if (!isPptHtml(deckPath) || !rel) return null;
  const dir = path.dirname(deckPath);
  const abs = path.resolve(dir, rel);
  if (!abs.startsWith(dir + path.sep)) return null;
  if (!AUDIO_MIME[path.extname(abs).toLowerCase()]) return null;
  return abs;
}

export default {
  id: "aiti-ppt",
  name: "PPT 导出（HTML → PPTX）",
  icon: "icon.svg",
  client: "dist/aiti-ppt.mjs",

  ai: {
    manage: true,
    intro: "帮用户把 HTML 演示（.slide 区块）导出成 PPTX（可编辑版或高保真图片版），也能把现有 PPTX 导入成可编辑 HTML 再导出；还能从一句话起草一份演示 HTML（aiti-ppt）",
    skills: "skills",
  },

  ui: {
    toolbar: [
      { id: "aiti-ppt-open", label: "i18n:ppt.open.label", title: "i18n:ppt.open.title", icon: "icons/monitor.svg", feature: "behavior.showToolbar" },
    ],
    pages: [{ id: "aiti-ppt-panel", label: "i18n:it.aiti-ppt-panel.label" }],
    fileViewer: [{ id: "aiti-ppt-deck", label: "PPT" }],
    i18n: {
      "zh-CN": {
        "ppt.open.label": "PPT",
        "ppt.open.title": "HTML 演示 → PPTX",
        "it.aiti-ppt-panel.label": "PPT 导出",
        "ext.displayName": "PPT 导出",
        "feat.behavior.showToolbar": "顶部工具条显示「PPT」按钮",
        "feat.behavior.showToolbar.desc": "默认隐藏：面板从扩展管理器「打开」进入；打开后顶部工具条常显按钮",
      },
      en: {
        "ppt.open.label": "PPT",
        "ppt.open.title": "HTML deck → PPTX",
        "it.aiti-ppt-panel.label": "PPT Export",
        "ext.displayName": "PPT Export",
        "feat.behavior.showToolbar": "Show the \"PPT\" toolbar button",
        "feat.behavior.showToolbar.desc": "Hidden by default: open the panel from the extension manager; a persistent toolbar button appears once opened",
      },
    },
  },

  features: [
    { id: "behavior.showToolbar", label: "顶部工具条显示「PPT」按钮", group: "UI", description: "默认隐藏：面板从扩展管理器「打开」进入；打开后顶部工具条常显按钮", default: false },
  ],

  server: {
    async api(req, ctx) {
      const p = ctx.path || [];
      if (req.method === "OPTIONS") return new Response(null, { status: 204 });

      // GET /status -> toolkit location + dependency versions
      if (p[0] === "status" && p.length === 1) {
        const skill = resolveSkillDir();
        return json({
          ok: true,
          skill,
          versions: skill ? { domToPptx: depVersion(skill.dir, "dom-to-pptx"), pptxgenjs: depVersion(skill.dir, "pptxgenjs"), puppeteer: depVersion(skill.dir, "puppeteer") } : null,
          node: process.version,
          cwd: process.cwd(),
        });
      }

      // GET /demo -> the bundled sample deck
      if (p[0] === "demo" && p.length === 1) {
        const skill = resolveSkillDir();
        const file = skill ? path.join(skill.dir, "demo", "slides.html") : "";
        if (!file || !existsSync(file)) return json({ ok: false, error: "demo deck not found" }, 404);
        return json({ ok: true, html: readFileSync(file, "utf8") });
      }

      // POST /export { html, mode?, selector?, width?, height?, template?: { name, base64 }, baseLayout?, lang? }
      if (p[0] === "export" && p.length === 1 && req.method === "POST") {
        const lenHeader = Number(req.headers.get("content-length") || 0);
        if (lenHeader > 40 * 1024 * 1024) return json({ ok: false, error: "request too large (40MB limit)" }, 413);
        const body = (await req.json().catch(() => null)) as null | {
          html?: unknown; mode?: unknown; selector?: unknown; width?: unknown; height?: unknown; deckPath?: unknown;
          template?: { name?: unknown; base64?: unknown }; baseLayout?: unknown; lang?: unknown;
        };
        const html = typeof body?.html === "string" ? body.html : "";
        if (!html.trim()) return json({ ok: false, error: "html is required" }, 400);
        const mode = body?.mode === "image" ? "image" : "editable";
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found (set AITI_PPT_SKILL_DIR or install skills/ppt-deck)" }, 503);
        if (!depVersion(skill.dir, "dom-to-pptx")) return json({ ok: false, error: `dependencies missing in ${skill.dir}; run npm install there` }, 503);

        pruneArtifacts();
        const workDir = mkdtempSync(path.join(os.tmpdir(), "aiti-ppt-"));
        const htmlPath = path.join(workDir, "deck.html");
        const outPath = path.join(workDir, "deck.pptx");
        writeFileSync(htmlPath, html);
        const args = [htmlPath, "-o", outPath, "--json"];
        if (mode === "image") args.push("--image");
        if (typeof body?.selector === "string" && body.selector.trim()) args.push("--selector", body.selector.trim());
        if (body?.width != null) args.push("--width", String(body.width));
        if (body?.height != null) args.push("--height", String(body.height));
        if (typeof body?.lang === "string" && body.lang.trim()) args.push("--lang", body.lang.trim());
        if (body?.template && typeof body.template.base64 === "string" && body.template.base64) {
          const buf = Buffer.from(body.template.base64, "base64");
          if (!buf.length || buf.length > 30 * 1024 * 1024) return json({ ok: false, error: "template must be a non-empty .pptx under 30MB" }, 400);
          const tplPath = path.join(workDir, "template.pptx");
          writeFileSync(tplPath, buf);
          args.push("--template", tplPath);
          if (typeof body.baseLayout === "string" && body.baseLayout.trim()) args.push("--base-layout", body.baseLayout.trim());
        }

        let run: ExportRun;
        try {
          run = await runScript(skill.dir, "export.mjs", args);
        } catch (e) {
          return json({ ok: false, error: "failed to start export: " + ((e as Error)?.message || e) }, 500);
        }
        const summary = parseSummary(run.stdout);
        if (run.code !== 0) {
          return json({ ok: false, error: (run.stderr || run.stdout || `export exited ${run.code}`).slice(-4000), summary }, 500);
        }
        const id = path.basename(workDir);
        const name = `deck-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}.pptx`;
        artifacts.set(id, { file: outPath, name, createdAt: Date.now() });
        // Keep a project copy next to the deck so the AI (and the user) can open it later.
        let savedPath: string | null = null;
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (isPptHtml(deckPath) && existsSync(path.dirname(deckPath))) {
          savedPath = deckPath.replace(/\.ppt\.html$/i, ".pptx");
          try { copyFileSync(outPath, savedPath); } catch { savedPath = null; }
        }
        return json({ ok: true, id, name, size: statSync(outPath).size, summary, skill: skill.source, savedPath });
      }

      // POST /source { deckPath, name?, base64 } -> keep the original PPTX next to the imported deck
      if (p[0] === "source" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; name?: unknown; base64?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const buf = typeof body?.base64 === "string" ? Buffer.from(body.base64, "base64") : Buffer.alloc(0);
        if (!buf.length) return json({ ok: false, error: "base64 PPTX is required" }, 400);
        if (buf.length > 40 * 1024 * 1024) return json({ ok: false, error: "PPTX must be under 40MB" }, 400);
        const target = deckPath.replace(/\.ppt\.html$/i, ".source.pptx");
        writeFileSync(target, buf);
        return json({ ok: true, path: target });
      }

      // POST /import { base64, name? } -> PPTX -> editable HTML deck
      if (p[0] === "import" && p.length === 1 && req.method === "POST") {
        const lenHeader = Number(req.headers.get("content-length") || 0);
        if (lenHeader > 60 * 1024 * 1024) return json({ ok: false, error: "request too large (60MB limit)" }, 413);
        const body = (await req.json().catch(() => null)) as null | { base64?: unknown; name?: unknown };
        const base64 = typeof body?.base64 === "string" ? body.base64 : "";
        const buf = base64 ? Buffer.from(base64, "base64") : Buffer.alloc(0);
        if (!buf.length) return json({ ok: false, error: "base64 PPTX is required" }, 400);
        if (buf.length > 40 * 1024 * 1024) return json({ ok: false, error: "PPTX must be under 40MB" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found (set AITI_PPT_SKILL_DIR or install skills/ppt-deck)" }, 503);
        const workDir = mkdtempSync(path.join(os.tmpdir(), "aiti-ppt-import-"));
        const pptxPath = path.join(workDir, "source.pptx");
        const htmlPath = path.join(workDir, "deck.html");
        writeFileSync(pptxPath, buf);
        let run: ExportRun;
        try {
          run = await runScript(skill.dir, "import.mjs", [pptxPath, "-o", htmlPath, "--json"]);
        } catch (e) {
          return json({ ok: false, error: "failed to start import: " + ((e as Error)?.message || e) }, 500);
        }
        const summary = parseSummary(run.stdout);
        if (run.code !== 0) {
          return json({ ok: false, error: (run.stderr || run.stdout || `import exited ${run.code}`).slice(-4000) }, 500);
        }
        return json({ ok: true, html: readFileSync(htmlPath, "utf8"), name: typeof body?.name === "string" ? body.name : "deck.pptx", summary });
      }

      // GET /download/<id>
      if (p[0] === "download" && p.length === 2 && req.method === "GET") {
        const id = String(p[1]);
        if (!ID_RE.test(id)) return json({ ok: false, error: "bad id" }, 400);
        const artifact = artifacts.get(id);
        if (!artifact || !existsSync(artifact.file)) return json({ ok: false, error: "artifact expired or missing; export again" }, 404);
        const buf = readFileSync(artifact.file);
        return new Response(new Uint8Array(buf), {
          headers: {
            "content-type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "content-disposition": `attachment; filename="${artifact.name}"`,
            "cache-control": "no-store",
          },
        });
      }

      // ---- deck project: one visible *.ppt.html file per project (no hidden directories) ----

      // POST /deck { html, cwd, name? } -> create <cwd>/<name>.ppt.html and return its path
      if (p[0] === "deck" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { html?: unknown; cwd?: unknown; name?: unknown };
        const html = typeof body?.html === "string" ? body.html : "";
        const cwd = typeof body?.cwd === "string" ? body.cwd : "";
        if (!html.trim() || !cwd || !path.isAbsolute(cwd)) return json({ ok: false, error: "html and an absolute cwd are required" }, 400);
        try { if (!statSync(cwd).isDirectory()) return json({ ok: false, error: "cwd is not a directory" }, 400); } catch { return json({ ok: false, error: "cwd does not exist" }, 400); }
        const raw = typeof body?.name === "string" ? body.name : "";
        // Accept "deck", "deck.html" or "deck.ppt.html" and always land on *.ppt.html.
        const bare = raw.replace(/\.ppt\.html$/i, "").replace(/\.html?$/i, "");
        const stem = bare.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || `deck-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
        let file = path.join(cwd, stem + ".ppt.html");
        if (existsSync(file)) file = path.join(cwd, `${stem}-${Date.now()}.ppt.html`);
        writeFileSync(file, html);
        return json({ ok: true, path: file });
      }

      // POST /deck/read { path } -> read a project file (path in the body, never in the URL)
      if (p[0] === "deck" && p[1] === "read" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        return json({ ok: true, path: file, html: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs });
      }

      // PUT /deck { path, html } -> save a project file
      if (p[0] === "deck" && p.length === 1 && req.method === "PUT") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown; html?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        const html = typeof body?.html === "string" ? body.html : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!html.trim()) return json({ ok: false, error: "html is required" }, 400);
        writeFileSync(file, html);
        return json({ ok: true, path: file, mtime: statSync(file).mtimeMs });
      }

      // POST /deck/watch-token { path } -> opaque token for the SSE URL
      if (p[0] === "deck" && p[1] === "watch-token" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { path?: unknown };
        const file = typeof body?.path === "string" ? body.path : "";
        if (!isPptHtml(file)) return json({ ok: false, error: "path must be an absolute *.ppt.html file" }, 400);
        if (!existsSync(file)) return json({ ok: false, error: "not found" }, 404);
        const token = randomUUID();
        watchTokens.set(token, { path: file, createdAt: Date.now() });
        for (const [k, v] of watchTokens) if (Date.now() - v.createdAt > WATCH_TOKEN_TTL_MS) watchTokens.delete(k);
        return json({ ok: true, token });
      }

      // GET /deck/events?token=... -> SSE: push the deck whenever the file changes (fs.watch)
      if (p[0] === "deck" && p[1] === "events" && p.length === 2 && req.method === "GET") {
        const entry = watchTokens.get(String(ctx.searchParams.get("token") || ""));
        if (!entry || !existsSync(entry.path)) return json({ ok: false, error: "watch token expired" }, 404);
        return fileWatchResponse(entry.path);
      }

      // ---- narration media + rendering helpers ----

      // POST /tts { text, voice? } -> audio bytes (aiti-ai-speek.tts; edge first, local fallback)
      if (p[0] === "tts" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { text?: unknown; voice?: unknown };
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        if (!text) return json({ ok: false, error: "text is required" }, 400);
        const tts = ctx.services?.get?.("aiti-ai-speek.tts") as any;
        if (!tts) return json({ ok: false, error: "aiti-ai-speek.tts is not available" }, 503);
        const voice = typeof body?.voice === "string" ? body.voice : undefined;
        let cached: { buffer: Buffer; ext: string; contentType: string } | null = null;
        try {
          if (typeof tts.synthesizeEdge === "function") {
            const r = await tts.synthesizeEdge({ text, voice });
            if (r?.ok && r.key) cached = await tts.readCached(r.key);
          }
          if (!cached && typeof tts.synthesize === "function") {
            const r = await tts.synthesize({ texts: [text], voice });
            const key = r?.items?.[0]?.key || r?.keys?.[0];
            if (key) cached = await tts.readCached(key);
          }
        } catch (e) {
          return json({ ok: false, error: "TTS failed: " + ((e as Error)?.message || e) }, 502);
        }
        if (!cached) return json({ ok: false, error: "TTS produced no audio (check aiti-ai-speek settings)" }, 502);
        return new Response(new Uint8Array(cached.buffer), { headers: { "content-type": cached.contentType || "audio/mpeg", "cache-control": "no-store" } });
      }

      // POST /assets { deckPath, name, mime, base64 } -> save narration audio next to the deck
      if (p[0] === "audio" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; name?: unknown; mime?: unknown; base64?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const buf = typeof body?.base64 === "string" ? Buffer.from(body.base64, "base64") : Buffer.alloc(0);
        if (!buf.length) return json({ ok: false, error: "base64 audio is required" }, 400);
        if (buf.length > 25 * 1024 * 1024) return json({ ok: false, error: "audio must be under 25MB" }, 400);
        const mime = typeof body?.mime === "string" ? body.mime : "";
        const byMime = Object.entries(AUDIO_MIME).find(([, m]) => m === mime)?.[0];
        const ext = (path.extname(String(body?.name || "")) || byMime || ".mp3").toLowerCase();
        if (!AUDIO_MIME[ext]) return json({ ok: false, error: `unsupported audio type ${ext}` }, 400);
        const stem = path.basename(deckPath).replace(/\.ppt\.html$/i, "");
        const dir = path.join(path.dirname(deckPath), stem + ".ppt.assets");
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `narration-${Date.now()}${ext}`);
        writeFileSync(file, buf);
        return json({ ok: true, rel: path.relative(path.dirname(deckPath), file) });
      }

      // POST /assets/read { deckPath, rel } -> audio bytes for playback
      if (p[0] === "audio" && p[1] === "read" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; rel?: unknown };
        const file = audioFileOf(String(body?.deckPath || ""), String(body?.rel || ""));
        if (!file || !existsSync(file)) return json({ ok: false, error: "audio not found" }, 404);
        const ext = path.extname(file).toLowerCase();
        return new Response(new Uint8Array(readFileSync(file)), { headers: { "content-type": AUDIO_MIME[ext] || "application/octet-stream", "cache-control": "no-store" } });
      }

      // POST /asr { deckPath, rel, language? } -> { text } (aiti-ai-input.asr)
      if (p[0] === "asr" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; rel?: unknown; language?: unknown };
        const file = audioFileOf(String(body?.deckPath || ""), String(body?.rel || ""));
        if (!file || !existsSync(file)) return json({ ok: false, error: "audio not found" }, 404);
        const asr = ctx.services?.get?.("aiti-ai-input.asr") as any;
        if (!asr || typeof asr.transcribe !== "function") return json({ ok: false, error: "aiti-ai-input.asr is not available" }, 503);
        const bytes = readFileSync(file);
        const r = await asr.transcribe({ audio: new Uint8Array(bytes), filename: path.basename(file), mime: AUDIO_MIME[path.extname(file).toLowerCase()] || "audio/mpeg", ...(typeof body?.language === "string" ? { language: body.language } : {}) });
        if (!r || !r.ok) return json({ ok: false, error: (r && r.error) || "ASR failed", provider: r?.provider }, 502);
        return json({ ok: true, text: r.text, provider: r.provider, label: r.label });
      }

      // POST /video { deckPath } -> render MP4 through Video Studio
      if (p[0] === "video" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const videoPath = deckPath.replace(/\.ppt\.html$/i, ".mp4");
        const vsApi = apiBase(req) + "/api/extensions/aiti-video-studio";
        const run = await runScript(skill.dir, "video.mjs", [deckPath, "--out", videoPath, "--vs-api", vsApi, "--json"], 1_200_000);
        const summary = parseSummary(run.stdout);
        if (run.code !== 0) return json({ ok: false, error: (run.stderr || run.stdout).slice(-4000), summary }, 500);
        return json({ ok: true, video: videoPath, summary });
      }

      // POST /publish { deckPath, target, deploy?, repo? } -> static site (+ optional push/deploy)
      if (p[0] === "publish" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPath?: unknown; target?: unknown; deploy?: unknown; repo?: unknown };
        const deckPath = typeof body?.deckPath === "string" ? body.deckPath : "";
        if (!isPptHtml(deckPath) || !existsSync(deckPath)) return json({ ok: false, error: "valid deckPath is required" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const target = body?.target === "github-pages" || body?.target === "edgeone" ? body.target : "local";
        const outDir = path.join(path.dirname(deckPath), `publish-${path.basename(deckPath).replace(/\.ppt\.html$/i, "")}`);
        const argv = [deckPath, "--out", outDir, "--target", target];
        if (body?.deploy) {
          if (target === "github-pages") {
            let repo = typeof body?.repo === "string" ? body.repo : "";
            if (!repo) {
              try { repo = execFileSync("git", ["-C", path.dirname(deckPath), "remote", "get-url", "origin"], { encoding: "utf8" }).trim(); } catch { /* no remote */ }
            }
            if (!repo) return json({ ok: false, error: "no git remote origin; pass repo explicitly" }, 400);
            argv.push("--push", "--repo", repo);
          } else if (target === "edgeone") argv.push("--deploy");
        }
        const run = await runScript(skill.dir, "publish.mjs", argv, 300_000);
        if (run.code !== 0) return json({ ok: false, error: (run.stderr || run.stdout).slice(-4000) }, 500);
        return json({ ok: true, dir: outDir, target, deployed: !!body?.deploy, log: run.stdout.slice(-4000) });
      }

      // ---- workspace / deck library (mirrors Video Studio's workspace list) ----

      const wsFile = path.join(String((ctx as any).stateDir || (ctx as any).configDir || os.tmpdir()), "workspaces.json");
      const readWs = (): string[] => {
        try { const a = JSON.parse(readFileSync(wsFile, "utf8")); return Array.isArray(a) ? a.filter((x) => typeof x === "string") : []; } catch { return []; }
      };
      const writeWs = (a: string[]) => {
        try { mkdirSync(path.dirname(wsFile), { recursive: true }); writeFileSync(wsFile, JSON.stringify([...new Set(a)].slice(0, 20), null, 2)); } catch { /* best effort */ }
      };

      // POST /workspaces/list { current? } -> remembered workspaces (current first)
      if (p[0] === "workspaces" && p[1] === "list" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { current?: unknown };
        const current = typeof body?.current === "string" && path.isAbsolute(body.current) ? body.current : "";
        const dirs = [...new Set([...(current ? [current] : []), ...readWs()])].filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } });
        return json({ ok: true, dirs });
      }

      // POST /workspaces { dir } -> remember a workspace
      if (p[0] === "workspaces" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { dir?: unknown };
        const dir = typeof body?.dir === "string" ? body.dir : "";
        if (!dir || !path.isAbsolute(dir)) return json({ ok: false, error: "absolute dir required" }, 400);
        try { if (!statSync(dir).isDirectory()) return json({ ok: false, error: "not a directory" }, 400); } catch { return json({ ok: false, error: "dir does not exist" }, 400); }
        const next = [dir, ...readWs().filter((d) => d !== dir)];
        writeWs(next);
        return json({ ok: true, dirs: next });
      }

      // POST /workspaces/remove { dir }
      if (p[0] === "workspaces" && p[1] === "remove" && p.length === 2 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { dir?: unknown };
        const dir = typeof body?.dir === "string" ? body.dir : "";
        const next = readWs().filter((d) => d !== dir);
        writeWs(next);
        return json({ ok: true, dirs: next });
      }

      // POST /library { dir } -> *.ppt.html files under a workspace
      if (p[0] === "library" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { dir?: unknown };
        const dir = typeof body?.dir === "string" ? body.dir : "";
        if (!dir || !path.isAbsolute(dir)) return json({ ok: false, error: "absolute dir required" }, 400);
        try { if (!statSync(dir).isDirectory()) return json({ ok: false, error: "not a directory" }, 400); } catch { return json({ ok: false, error: "dir does not exist" }, 400); }
        return json({ ok: true, dir, decks: listDecks(dir) });
      }

      // GET /capabilities -> what this machine can actually do right now
      if (p[0] === "capabilities" && p.length === 1 && req.method === "GET") {
        const which = (bin: string) => { try { execFileSync("which", [bin], { stdio: ["ignore", "ignore", "ignore"] }); return true; } catch { return false; } };
        let videoStudio = false;
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 1500);
          const r = await fetch(apiBase(req) + "/api/extensions/aiti-video-studio/health", { signal: ctrl.signal });
          clearTimeout(timer);
          videoStudio = r.ok;
        } catch { /* not running / not installed */ }
        const skill = resolveSkillDir();
        return json({
          ok: true,
          toolkit: !!skill,
          tts: !!ctx.services?.get?.("aiti-ai-speek.tts"),
          asr: !!ctx.services?.get?.("aiti-ai-input.asr"),
          chrome: which("google-chrome") || which("chromium") || existsSync(path.join(os.homedir(), ".cache", "puppeteer")),
          ffmpeg: which("ffmpeg"),
          videoStudio,
          edgeone: which("edgeone"),
          gh: which("gh"),
        });
      }

      // POST /export-batch { deckPaths } -> export every deck to <deck>.pptx
      if (p[0] === "export-batch" && p.length === 1 && req.method === "POST") {
        const body = (await req.json().catch(() => null)) as null | { deckPaths?: unknown };
        const deckPaths = Array.isArray(body?.deckPaths) ? body.deckPaths.map(String).filter((d) => isPptHtml(d)) : [];
        if (!deckPaths.length) return json({ ok: false, error: "deckPaths required" }, 400);
        const skill = resolveSkillDir();
        if (!skill) return json({ ok: false, error: "ppt-deck toolkit not found" }, 503);
        const results = [];
        for (const deckPath of deckPaths.slice(0, 50)) {
          if (!existsSync(deckPath)) { results.push({ path: deckPath, ok: false, error: "not found" }); continue; }
          const outPath = deckPath.replace(/\.ppt\.html$/i, ".pptx");
          const run = await runScript(skill.dir, "export.mjs", [deckPath, "-o", outPath, "--json"], 240_000);
          results.push({ path: deckPath, ok: run.code === 0, output: outPath, summary: parseSummary(run.stdout), error: run.code === 0 ? undefined : (run.stderr || run.stdout).slice(-800) });
        }
        return json({ ok: results.every((r) => r.ok), results });
      }

      return json({ ok: false, error: "not found" }, 404);
    },
  },
};
