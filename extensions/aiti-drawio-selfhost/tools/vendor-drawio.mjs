#!/usr/bin/env node
/**
 * Materialize the pinned draw.io static runtime subset into vendor/drawio/.
 *
 * Source: official jgraph/drawio GitHub tag archive (pinned version + SHA-256 in
 * vendor/drawio.lock.json). Only the browser runtime subset is copied - no Java,
 * no Docker, no Tomcat, no desktop Electron app, no cloud integration scripts.
 *
 * Re-run is a no-op when vendor/drawio/.version matches the lock. The archive is
 * cached in vendor/.cache/ so repeat/offline runs do not download again; set
 * DRAWIO_ARCHIVE to an existing archive path to bypass the network entirely.
 *
 * Usage: node tools/vendor-drawio.mjs [--force]
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, cpSync, statSync, readdirSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "vendor");
const OUT = join(VENDOR, "drawio");
const CACHE = join(VENDOR, ".cache");
const LOCK = JSON.parse(readFileSync(join(VENDOR, "drawio.lock.json"), "utf8"));
const STAMP = join(OUT, ".version");
const FORCE = process.argv.includes("--force");
const EXPECTED_STAMP = `${LOCK.version} ${LOCK.sha256}`;

function sha256File(file) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolvePromise(hash.digest("hex")))
      .on("error", reject);
  });
}

function dirBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

function isMaterialized() {
  if (FORCE) return false;
  try {
    if (!existsSync(STAMP) || readFileSync(STAMP, "utf8").trim() !== EXPECTED_STAMP) return false;
    return LOCK.required.every((rel) => existsSync(join(OUT, rel)));
  } catch {
    return false;
  }
}

async function ensureArchive() {
  mkdirSync(CACHE, { recursive: true });
  const archive = join(CACHE, LOCK.archive);
  const envArchive = process.env.DRAWIO_ARCHIVE;
  if (envArchive && existsSync(envArchive)) {
    const sha = await sha256File(envArchive);
    if (sha !== LOCK.sha256) {
      throw new Error(`DRAWIO_ARCHIVE sha256 mismatch: got ${sha}, expected ${LOCK.sha256}`);
    }
    console.log(`[drawio-vendor] using DRAWIO_ARCHIVE=${envArchive} (sha256 ok)`);
    return envArchive;
  }
  if (existsSync(archive)) {
    const sha = await sha256File(archive);
    if (sha === LOCK.sha256) {
      console.log(`[drawio-vendor] archive cache hit: ${LOCK.archive}`);
      return archive;
    }
    console.log(`[drawio-vendor] cached archive sha256 mismatch (${sha.slice(0, 12)}...) - re-downloading`);
    rmSync(archive, { force: true });
  }
  if (FORCE && existsSync(OUT)) rmSync(OUT, { recursive: true, force: true });
  console.log(`[drawio-vendor] downloading draw.io ${LOCK.tag} (${LOCK.source}) ...`);
  const res = await fetch(LOCK.source, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  const tmp = archive + ".part-" + process.pid;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  const sha = await sha256File(tmp);
  if (sha !== LOCK.sha256) {
    rmSync(tmp, { force: true });
    throw new Error(
      `archive sha256 mismatch: got ${sha}, expected ${LOCK.sha256}. ` +
      `The upstream archive changed or the lock file is stale; verify the tag/commit before updating vendor/drawio.lock.json.`
    );
  }
  renameSync(tmp, archive);
  console.log(`[drawio-vendor] downloaded ${LOCK.archive} (sha256 ok)`);
  return archive;
}

async function main() {
  if (isMaterialized()) {
    console.log(`[drawio-vendor] vendor/drawio already at ${LOCK.version} (${EXPECTED_STAMP.slice(0, 24)}...) - skipping`);
    return;
  }
  const archive = await ensureArchive();
  const top = `drawio-${LOCK.version}`;
  const extractDir = join(VENDOR, `.tmp-extract-${process.pid}`);
  const stage = join(VENDOR, `.tmp-stage-${process.pid}`);
  const old = join(VENDOR, `.tmp-old-${process.pid}`);
  rmSync(extractDir, { recursive: true, force: true });
  rmSync(stage, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  mkdirSync(stage, { recursive: true });
  try {
    console.log("[drawio-vendor] extracting runtime subset ...");
    execFileSync("tar", ["-xzf", archive, "-C", extractDir, `${top}/src/main/webapp`, `${top}/LICENSE`], { stdio: "inherit" });
    const webapp = join(extractDir, top, "src", "main", "webapp");
    if (!existsSync(webapp)) throw new Error(`archive layout mismatch: ${webapp} missing`);

    const copyOne = (rel) => {
      const from = join(webapp, rel);
      if (!existsSync(from)) throw new Error(`expected file missing in archive: ${rel}`);
      const to = join(stage, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to);
    };
    for (const rel of LOCK.files) copyOne(rel);
    for (const rel of LOCK.dirs) {
      const from = join(webapp, rel);
      if (!existsSync(from)) throw new Error(`expected directory missing in archive: ${rel}`);
      const to = join(stage, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { recursive: true });
    }
    for (const rel of LOCK.resources) copyOne(`resources/${rel}`);

    const licenseSrc = join(extractDir, top, "LICENSE");
    if (!existsSync(licenseSrc)) throw new Error("expected draw.io LICENSE missing in archive");
    cpSync(licenseSrc, join(stage, "LICENSE"));

    for (const rel of LOCK.required) {
      if (!existsSync(join(stage, rel))) throw new Error(`materialized subset is missing required file: ${rel}`);
    }
    writeFileSync(join(stage, ".version"), EXPECTED_STAMP + "\n");

    if (existsSync(OUT)) renameSync(OUT, old);
    renameSync(stage, OUT);
    rmSync(old, { recursive: true, force: true });
    const mb = (dirBytes(OUT) / 1048576).toFixed(1);
    console.log(`[drawio-vendor] vendor/drawio ready: draw.io ${LOCK.version} (${mb} MB, Apache-2.0)`);
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[drawio-vendor] FAILED: " + String((err && err.message) || err));
  process.exit(1);
});
