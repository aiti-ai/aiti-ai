/**
 * Streaming zip writer for attachment downloads — no external dependencies.
 *
 * zipFilesStream(paths) yields the archive chunk by chunk (local header →
 * deflated chunks → data descriptor per entry, central directory + EOCD at
 * the end), so arbitrarily large logs download without ever being fully
 * buffered. Uses zip flag bit 3 (data descriptor): sizes/CRC are written
 * after each entry's data. Deflate entries via node:zlib; CRC32 is a
 * table-based incremental implementation.
 */
import { createReadStream, createDeflateRaw } from "node:fs";
import { Readable } from "node:stream";
import { basename } from "node:path";
import { createDeflateRaw } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

/** Incremental CRC32 (zip standard). update() feeds chunks; digest() finalizes. */
export class Crc32 {
  private c = 0xffffffff;
  update(buf: Buffer): void {
    let c = this.c;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    this.c = c;
  }
  digest(): number {
    return (this.c ^ 0xffffffff) >>> 0;
  }
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** Yield-to-consumer adapter: zlib deflate readable side consumed by the caller. */
async function* deflated(path: string, crc: Crc32, counter: { size: number }): AsyncGenerator<Buffer> {
  const def = createDeflateRaw();
  const source = createReadStream(path);
  // A data listener alongside pipe() is fine: both consumers receive every
  // chunk — crc sees the uncompressed bytes, deflate gets its input; pipe owns
  // the file→deflate backpressure.
  source.on("data", (c: Buffer) => { crc.update(c); counter.size += c.length; });
  const pump = new Promise<void>((resolve, reject) => {
    source.on("error", reject);
    source.on("end", () => def.end());
    def.on("error", reject);
  });
  const done = (async () => {
    for await (const chunk of def) yield chunk as Buffer;
  })();
  // drain the deflate iterator while the source finishes feeding it
  const drain = (async () => { for await (const chunk of done) yield chunk; })();
  await pump;
  await drain.bmm;
}
