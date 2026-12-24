import assert from "node:assert/strict";
import test from "node:test";
import { PORTABLE_7Z_SHA256, sha256Hex, verifyPortable7zBuffer } from "./portable-7z.ts";

test("portable 7za digest table covers every supported platform", () => {
  for (const key of ["linux-x64", "linux-ia32", "linux-arm", "linux-arm64", "win32-x64", "win32-ia32", "darwin-x64", "darwin-arm64"]) {
    assert.match(PORTABLE_7Z_SHA256[key] || "", /^[0-9a-f]{64}$/);
  }
  assert.equal(verifyPortable7zBuffer("linux-x64", Buffer.from("not a 7za binary")), false);
  assert.equal(verifyPortable7zBuffer("unknown", Buffer.from("abc")), false);
  assert.equal(sha256Hex(Buffer.from("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
