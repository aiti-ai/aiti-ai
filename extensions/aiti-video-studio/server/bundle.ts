/**
 * bundle — portable project zip export/import.
 *
 * A bundle contains scene.json + scripts/ + assets/ + blocks/. It deliberately
 * excludes runs/, auth/ (credentials) and project.json (trust is never portable).
 * Zip-slip and symlink protections are enforced on both side paths.
 */
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { createProjectAt } from "./store.ts";
import { listSharedFiles, resolveSharedRoot } from "./shared-root.ts";
import { validateScene } from "./scene.ts";

const require_ = createRequire(import.meta.url);
const yazl = require_("yazl");
const yauzl = require_("yauzl");

export const BUNDLE_MAX_BYTES = 500 * 1024 * 1024;
const INCLUDE_DIRS = ["scripts", "assets", "blocks"];
const SKIP_DIRS = new Set(["runs", "auth", ".video", "frames", "shots", "node_modules"]);

function walk(root: string, rel = ""): Array<{ rel: string; abs: string; size: number }> {
  const out: Array<{ rel: string; abs: string; size: number }> = [];
  const base = rel ? join(root, rel) : root;
  if (!existsSync(base)) return out;
  for (const name of readdirSync(base)) {
    if (SKIP_DIRS.has(name)) continue;
    const absolute = join(base, name);
    const relPath = rel ? `${rel}/${name}` : name;
    const st = lstatSync(absolute);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...walk(root, relPath));
    else if (st.isFile()) out.push({ rel: relPath, abs: absolute, size: st.size });
  }
  return out;
}

function addPath(zip: any, abs: string, rel: string): void {
  if (!existsSync(abs)) return;
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const name of readdirSync(abs)) addPath(zip, join(abs, name), `${rel}/${name}`);
    return;
  }
  if (st.isFile()) zip.addFile(abs, rel);
}

/** Build a portable project zip in cacheDir and return its absolute path. */
export async function writeProjectBundle(projectDir: string, cacheDir: string, baseName: string): Promise<string> {
  const outDir = join(cacheDir, "bundles");
  mkdirSync(outDir, { recursive: true });
  const safe = String(baseName || "project").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80) || "project";
  const out = join(outDir, `${safe}-${Date.now()}.zip`);
  const zip = new yazl.ZipFile();
  addPath(zip, join(projectDir, "scene.json"), "scene.json");
  for (const dir of INCLUDE_DIRS) addPath(zip, join(projectDir, dir), dir);
  // Shared-root sources are merged in (project files win) so the bundle is self-contained.
  if (resolveSharedRoot(projectDir)) {
    for (const dir of INCLUDE_DIRS) {
      for (const file of listSharedFiles(projectDir, dir)) {
        if (existsSync(join(projectDir, file.path))) continue;
        zip.addFile(file.abs, file.path);
      }
    }
  }
  zip.end();
  await new Promise<void>((resolvePromise, reject) => {
    zip.outputStream.pipe(createWriteStream(out)).on("close", () => resolvePromise()).on("error", reject);
  });
  return out;
}

function safeEntryName(raw: string): string | null {
  const name = String(raw).replace(/\\/g, "/");
  if (!name || name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").some((p) => p === ".." || p === "")) return null;
  if (name.split("/").some((p) => SKIP_DIRS.has(p))) return null;
  if (name !== "scene.json" && !INCLUDE_DIRS.some((d) => name.startsWith(d + "/"))) return null;
  return name;
}

/** Extract a bundle into a newly created project directory. */
export async function importProjectBundle(root: string, zipPath: string, name?: string): Promise<{ id: string; dir: string }> {
  const base = String(name || "imported-project").trim() || "imported-project";
  const { id, dir } = createProjectAt(root, base);
  let entries = 0, bytes = 0;
  let hasScene = false;
  try {
    await new Promise<void>((resolvePromise, reject) => {
      yauzl.open(zipPath, { lazyEntries: true }, (err: Error | null, zip: any) => {
        if (err || !zip) { reject(err || new Error("cannot open zip")); return; }
        zip.on("error", reject);
        zip.on("entry", (entry: any) => {
          const name = safeEntryName(String(entry.fileName || ""));
          if (!name) { zip.readEntry(); return; }
          if (/\/$/.test(name)) {
            mkdirSync(join(dir, name), { recursive: true });
            zip.readEntry();
            return;
          }
          const target = resolve(dir, name);
          if (target !== dir && !target.startsWith(dir + sep)) { reject(new Error(`zip entry escapes project: ${name}`)); return; }
          entries++;
          if (entries > 5000) { reject(new Error("bundle has too many entries")); return; }
          bytes += Number(entry.uncompressedSize) || 0;
          if (bytes > BUNDLE_MAX_BYTES) { reject(new Error("bundle exceeds size limit")); return; }
          if (name === "scene.json") hasScene = true;
          mkdirSync(dirname(target), { recursive: true });
          zip.openReadStream(entry, (readErr: Error | null, stream: any) => {
            if (readErr || !stream) { reject(readErr || new Error("cannot read zip entry")); return; }
            stream.pipe(createWriteStream(target)).on("close", () => zip.readEntry()).on("error", reject);
          });
        });
        zip.on("end", () => resolvePromise());
        zip.readEntry();
      });
    });
    if (!hasScene) throw new Error("bundle missing scene.json");
    const scene = JSON.parse(String(readFileSync(join(dir, "scene.json"), "utf8")));
    const v = validateScene(scene);
    if (!v.ok) throw new Error(`bundle scene invalid: ${v.errors.slice(0, 4).join("; ")}`);
    writeFileSync(join(dir, "project.json"), JSON.stringify({ version: 1, trustScripts: false, scriptsHash: null, trustedAt: null }, null, 2), "utf8");
    return { id, dir };
  } catch (e) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    throw e;
  }
}
