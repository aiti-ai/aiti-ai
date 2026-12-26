import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFfmpeg, cachedFfmpeg, ffmpegAssetName, ffmpegSources, parseChecksums, removeCachedFfmpeg, unzipSelected, assertChecksum } from "../server/ffmpeg-bootstrap.ts";
import { setBinaryCacheRoot, resolveBin } from "../server/tools.ts";
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);

test("ffmpeg sources: primary GitHub + mirror env override", () => {
  const old = process.env.AITI_FFMPEG_MIRRORS;
  try {
    const base = ffmpegSources("ffmpeg.zip");
    assert.match(base.url, /^https:\/\/github\.com\/BtbN\/FFmpeg-Builds/);
    assert.ok(base.mirrors.length >= 2);
    process.env.AITI_FFMPEG_MIRRORS = "https://mirror.example/,https://mirror2.example";
    const custom = ffmpegSources("ffmpeg.zip");
    assert.deepEqual(custom.mirrors, [
      "https://mirror.example/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg.zip",
      "https://mirror2.example/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg.zip",
    ]);
  } finally {
    if (old === undefined) delete process.env.AITI_FFMPEG_MIRRORS;
    else process.env.AITI_FFMPEG_MIRRORS = old;
  }
});

test("ffmpeg asset is available for this Linux host", { skip: process.platform !== "linux" ? "Linux-only portable tar test" : false }, () => {
  assert.match(ffmpegAssetName() || "", /linux(64|arm64)-gpl\.tar\.xz$/);
});

test("zip extraction picks ffmpeg.exe/ffprobe.exe from nested Windows archive paths", async () => {
  const yazl = createRequire(import.meta.url)("yazl");
  const root = mkdtempSync(join(tmpdir(), "vs-ffmpeg-zip-"));
  const zipPath = join(root, "fake.zip");
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from("exe"), "ffmpeg-master/bin/ffmpeg.exe");
  zip.addBuffer(Buffer.from("probe"), "ffmpeg-master/bin/ffprobe.exe");
  zip.addBuffer(Buffer.from("readme"), "ffmpeg-master/README.txt");
  const done = new Promise((resolve, reject) => {
    zip.outputStream.pipe(require_("node:fs").createWriteStream(zipPath)).on("close", resolve).on("error", reject);
  });
  zip.end();
  await done;
  const out = join(root, "out");
  mkdirSync(out, { recursive: true });
  try {
    await unzipSelected(zipPath, out, ["ffmpeg.exe", "ffprobe.exe"]);
    assert.equal(readFileSync(join(out, "ffmpeg.exe"), "utf8"), "exe");
    assert.equal(readFileSync(join(out, "ffprobe.exe"), "utf8"), "probe");
    assert.equal(existsSync(join(out, "README.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureFfmpeg downloads, extracts and caches the suite", async () => {
  if (process.platform !== "linux") return;
  const root = mkdtempSync(join(tmpdir(), "vs-ffmpeg-bootstrap-"));
  const stage = join(root, "stage", "ffmpeg-master", "bin");
  mkdirSync(stage, { recursive: true });
  for (const name of ["ffmpeg", "ffprobe"]) {
    const p = join(stage, name);
    writeFileSync(p, `#!/bin/sh\necho "${name} fake 0.0"\n`);
    chmodSync(p, 0o755);
  }
  try {
    const suite = await ensureFfmpeg(root, {
      force: true,
      skipChecksum: true,
      onLog: () => {},
      downloadImpl: async ({ output }) => {
        execFileSync("tar", ["-cJf", output, "-C", join(root, "stage"), "."], { stdio: "ignore" });
        return { path: output };
      },
    });
    assert.equal(suite.source, "download");
    assert.ok(suite.ffmpeg.endsWith("/bin/ffmpeg"));
    assert.ok(suite.ffprobe.endsWith("/bin/ffprobe"));
    assert.ok(cachedFfmpeg(root));
    assert.match(execFileSync(suite.ffmpeg, ["-version"], { encoding: "utf8" }), /ffmpeg fake/);
    removeCachedFfmpeg(root);
    assert.equal(cachedFfmpeg(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveBin prefers the cache when PATH has no ffmpeg", async () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "vs-ffmpeg-path-"));
  mkdirSync(join(root, "bin"), { recursive: true });
  for (const name of ["ffmpeg", "ffprobe"]) {
    const p = join(root, "bin", name);
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, 0o755);
  }
  const oldPath = process.env.PATH;
  const oldEnv = process.env.AITI_FFMPEG_BIN;
  try {
    delete process.env.AITI_FFMPEG_BIN;
    process.env.PATH = "/nonexistent";
    setBinaryCacheRoot(root);
    assert.equal(await resolveBin("ffmpeg"), join(root, "bin", "ffmpeg"));
    assert.equal(await resolveBin("ffprobe"), join(root, "bin", "ffprobe"));
    // The ffmpeg cache must never leak into the edge-tts probe.
    assert.notEqual(await resolveBin("edge-tts"), join(root, "bin", "ffprobe"));
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldEnv === undefined) delete process.env.AITI_FFMPEG_BIN; else process.env.AITI_FFMPEG_BIN = oldEnv;
    setBinaryCacheRoot("");
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseChecksums matches the asset basename", () => {
  const text = "aaaa" + "0".repeat(60) + "  ffmpeg-master-latest-linux64-gpl.tar.xz\n" +
              "bbbb" + "1".repeat(60) + " *checksums.sha256\n";
  assert.equal(parseChecksums(text, "ffmpeg-master-latest-linux64-gpl.tar.xz"), "aaaa" + "0".repeat(60));
  assert.equal(parseChecksums(text, "missing.zip"), null);
});

test("strict checksum mode refuses unverified downloads (default warns)", () => {
  const old = process.env.AITI_FFMPEG_STRICT_CHECKSUMS;
  const lines = [];
  try {
    process.env.AITI_FFMPEG_STRICT_CHECKSUMS = "1";
    assert.throws(() => assertChecksum(null, "ffmpeg.tar.xz", {}, (l) => lines.push(l)), /checksum unavailable/);
    // an explicit hash always wins
    assert.equal(assertChecksum("abc123", "ffmpeg.tar.xz", {}, (l) => lines.push(l)), "abc123");
    delete process.env.AITI_FFMPEG_STRICT_CHECKSUMS;
    assert.equal(assertChecksum(null, "ffmpeg.tar.xz", {}, (l) => lines.push(l)), null);
    assert.match(lines.join("\n"), /continuing without archive verification/);
  } finally {
    if (old === undefined) delete process.env.AITI_FFMPEG_STRICT_CHECKSUMS; else process.env.AITI_FFMPEG_STRICT_CHECKSUMS = old;
  }
});
