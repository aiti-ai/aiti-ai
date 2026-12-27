/**
 * Pinned SHA-256 digests for the portable 7za binaries downloaded at runtime.
 *
 * The binaries are fetched from the upstream 7zip-bin repository and its mirrors;
 * every downloaded buffer (and any cached copy) must match the digest for its
 * platform before it is executed. Update this table together with
 * tools/mirror-7za.mjs when intentionally upgrading the binaries.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const PORTABLE_7Z_SHA256: Record<string, string> = {
  "linux-x64": "afc9448bd0cc2eeda131cce313ef4994f9656417e0a15c8465fcda9ca859b280",
  "linux-ia32": "8400fe1f78c7033ddf16f55b82c3a520a91c424a29d5163c45c6e085c5834373",
  "linux-arm": "3a68d5c794bb8534040f3f93480a7fe8194bf5ed8e0d3e2ac0de4dea9677a64c",
  "linux-arm64": "d363b0055afb4f7f336152dd5d00f1cc992d6e86a56e4a1ec84b2ac26dee27ff",
  "win32-x64": "b0cfdeaf429f5cc53f85123dd8f5a5feb92c19d31aa34df257edf9a26be05f95",
  "win32-ia32": "31fd52f8996986623cf52c3b4d0f7ac74a9dec63fc16c902cef673eed550c435",
  "darwin-x64": "434075f6ff5ea9250571033ca06b95d464efcad87a528dd0b224816c86b1a444",
  "darwin-arm64": "6f4dd78a82cf574f49118d99be620fd3edcfa9e48971d8523816b7ed20419c47",
};

export function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function verifyPortable7zBuffer(platformKey: string, buf: Buffer): boolean {
  const expected = PORTABLE_7Z_SHA256[platformKey];
  return !!expected && sha256Hex(buf) === expected;
}

export function verifyPortable7zFile(platformKey: string, path: string): boolean {
  try {
    return verifyPortable7zBuffer(platformKey, readFileSync(path));
  } catch {
    return false;
  }
}
