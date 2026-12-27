import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArchiveManifest } from "./session-archive.ts";

/** Minimal container: MAGIC + manifest + footer (no data blocks needed for manifest reads). */
function packManifest(manifest) {
  const mb = Buffer.from(JSON.stringify(manifest));
  const footer = Buffer.alloc(8);
  footer.writeUInt32LE(mb.length, 0);
  footer.writeUInt32LE(0x43524157, 4);
  return Buffer.concat([Buffer.from("PWARC1\n"), mb, footer]);
}

test("readArchiveManifest drops entries with escaping paths or malformed fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-manifest-"));
  try {
    const p = join(dir, "x.pwarc");
    const good = { sessionId: "s1", path: "/home/u/.pi/agent/sessions/x.jsonl", offset: 0, size: 3, brotliSize: 5, mtimeMs: 1, sha256: "a".repeat(64) };
    writeFileSync(p, packManifest({
      version: 1,
      createdAt: "x",
      files: [
        good,
        { ...good, sessionId: "evil-rel", path: "../../etc/passwd" },
        { ...good, sessionId: "evil-nonabs", path: "relative/file.jsonl" },
        { ...good, sessionId: "evil-hash", sha256: "../x" },
        { ...good, sessionId: "evil-offset", offset: -1 },
      ],
    }));
    const m = readArchiveManifest(p);
    assert.ok(m);
    assert.deepEqual(m.files.map((f) => f.sessionId), ["s1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
