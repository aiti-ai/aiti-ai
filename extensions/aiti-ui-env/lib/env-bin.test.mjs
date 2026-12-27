import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const env = await createJiti(import.meta.url).import("./env.ts");

test("resolveBin scans PATH in-process (a crafted name is data, not shell text)", {
  // Windows delegates to where.exe (PATHEXT-aware), so an extensionless fixture is not found.
  skip: process.platform === "win32" && "POSIX PATH lookup only",
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ui-env-bin-"));
  const prev = process.env.PATH;
  try {
    const name = "aiti-test-bin";
    const exe = join(dir, name);
    writeFileSync(exe, "#!/bin/sh\nexit 0\n");
    chmodSync(exe, 0o755);
    process.env.PATH = dir;
    assert.equal(await env.resolveBin(name), exe);
    // Under the old `sh -c "command -v ${bin}"` this name would have run a second command.
    assert.equal(await env.resolveBin("aiti-test-bin; echo pwned"), null);
  } finally {
    process.env.PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
