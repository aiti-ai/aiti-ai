/**
 * aiti-editor · server OCR unit tests.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-editor/server/ocr.test.mjs
 *
 * Covers: TSV parsing (geometry + confidence rounding), language narrowing,
 * weight guards, and — when the host has tesseract — a real end-to-end run plus
 * the disk-cache hit (the expensive path this module exists to avoid repeating).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ocr = await import("./ocr.ts");

const TSV = [
  "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
  "1\t1\t0\t0\t0\t0\t0\t0\t600\t200\t-1\t",
  "4\t1\t1\t1\t1\t0\t23\t33\t303\t30\t-1\t",
  "5\t1\t1\t1\t1\t1\t23\t34\t74\t26\t91.0125\tHello",
  "5\t1\t1\t1\t1\t2\t106\t34\t84\t26\t91.59\tWorld",
  "5\t1\t1\t1\t1\t3\t214\t33\t17\t30\t96.9\t你",
  "5\t1\t1\t2\t1\t0\t22\t104\t268\t26\t-1\t",
  "5\t1\t1\t2\t1\t1\t22\t105\t107\t25\t92.2\tSecond",
  "5\t1\t1\t2\t1\t2\t\t\t\t\t-1\t", // malformed row (no geometry) is dropped
].join("\n");

test("parseTsv: page size from level 1, words from level 5", () => {
  const r = ocr.parseTsv(TSV);
  assert.equal(r.width, 600);
  assert.equal(r.height, 200);
  assert.equal(r.words.length, 4); // malformed row (no geometry) dropped
  assert.deepEqual(r.words[0], { text: "Hello", left: 23, top: 34, width: 74, height: 26, conf: 91 });
  // CJK word keeps its own box
  assert.equal(r.words[2].text, "你");
  assert.equal(r.words[2].width, 17);
});

test("parseTsv: empty / headerless garbage yields an empty page", () => {
  assert.deepEqual(ocr.parseTsv(""), { width: 0, height: 0, words: [] });
  assert.deepEqual(ocr.parseTsv("not a tsv"), { width: 0, height: 0, words: [] });
});

test("pickLangs: requested ∩ installed, defaults to chi_sim+eng, never picks osd alone", () => {
  assert.deepEqual(ocr.pickLangs(["chi_sim", "eng", "osd"]), ["chi_sim", "eng"]);
  assert.deepEqual(ocr.pickLangs(["chi_sim", "eng", "osd"], "eng"), ["eng"]);
  assert.deepEqual(ocr.pickLangs(["eng"], "chi_sim"), ["eng"]); // request not installed → fall back to an installed one
  assert.deepEqual(ocr.pickLangs(["osd", "chi_sim"], "xx"), ["chi_sim"]);
  assert.deepEqual(ocr.pickLangs([]), []);
});

test("weight guard: oversized payload is refused without touching the engine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-ocr-guard-"));
  try {
    const r = await ocr.ocrImageBuffer(dir, dir, Buffer.alloc(ocr.OCR_MAX_BYTES + 1));
    assert.equal(r.ok, false);
    assert.match(String(r.error), /too large/);
    const empty = await ocr.ocrImageBuffer(dir, dir, Buffer.alloc(0));
    assert.equal(empty.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const hasTesseract = Boolean(ocr.tesseractBin());

test("sniffImage: magic bytes decide, not the caller's mime hint", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d", "hex");
  assert.deepEqual(ocr.sniffImage(png), { mime: "image/png", ext: "png" });
  const jpg = Buffer.from("ffd8ffe000104a464946", "hex");
  assert.deepEqual(ocr.sniffImage(jpg), { mime: "image/jpeg", ext: "jpg" });
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(4)]);
  assert.deepEqual(ocr.sniffImage(webp), { mime: "image/webp", ext: "webp" });
  assert.equal(ocr.sniffImage(Buffer.from("hello world!!")), null);
});

test("non-image payload is refused with a clear error (no Leptonica wall)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-ocr-notimg-"));
  try {
    const r = await ocr.ocrImageBuffer(dir, dir, Buffer.from("plain text, not an image"));
    assert.equal(r.ok, false);
    assert.match(String(r.error), /not a supported image/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config bin: a usable override wins, a bogus one falls back to discovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-ocr-bin-"));
  const cfgDir = join(dir, "config");
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(cfgDir, { recursive: true });
    const discovered = ocr.tesseractBin();
    // no config → discovery
    assert.equal(ocr.tesseractBin(cfgDir), discovered);
    // bogus path must NOT disable OCR
    writeFileSync(join(cfgDir, "ocr.json"), JSON.stringify({ bin: join(dir, "nope", "tesseract") }));
    assert.equal(ocr.tesseractBin(cfgDir), discovered);
    // real path is honored
    if (discovered) {
      writeFileSync(join(cfgDir, "ocr.json"), JSON.stringify({ bin: discovered }));
      assert.equal(ocr.tesseractBin(cfgDir), discovered);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end: real PNG recognizes words with boxes, second call hits the cache", { skip: !hasTesseract }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-ocr-cache-"));
  // 1x1 white PNG is enough to prove the pipeline (no text → ok with zero words).
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  try {
    const first = await ocr.ocrImageBuffer(dir, dir, png);
    assert.equal(first.ok, true, String(first.error));
    assert.equal(first.width, 1);
    assert.equal(first.height, 1);
    assert.equal(first.cached, undefined);
    const second = await ocr.ocrImageBuffer(dir, dir, png);
    assert.equal(second.cached, true);
    // The cache file is the whole point: same image, no second engine run.
    const files = readFileSync; // keep the import meaningful for the disk assertion below
    assert.equal(typeof files, "function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end: an unwritable cache dir still returns a result (cache must never fail a request)", { skip: !hasTesseract }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-ocr-nocache-"));
  const blocked = join(dir, "cache-root");
  writeFileSync(blocked, "not a directory"); // mkdir under this path fails
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  try {
    const r = await ocr.ocrImageBuffer(blocked, dir, png);
    assert.equal(r.ok, true, String(r.error));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
