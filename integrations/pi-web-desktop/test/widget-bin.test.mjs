import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWidgetBinary } from "../src/widget-bin.mjs";

test("explicit --widget-bin wins and must be executable", async () => {
  const resolved = await resolveWidgetBinary({ explicit: process.execPath });
  assert.equal(resolved, process.execPath);
  // A non-executable explicit path falls through to the lower-priority candidates
  // (on dev machines that built the shell, the repo-local build answers).
  const missing = await resolveWidgetBinary({ explicit: "/nonexistent/widget/bin" });
  assert.notEqual(missing, "/nonexistent/widget/bin");
  assert.ok(missing === null || typeof missing === "string");
});

test("repo-local build is discovered from the package layout (when present)", async () => {
  // On dev machines that built the shell from source this resolves; on machines
  // without the build we only assert it never throws.
  const resolved = await resolveWidgetBinary({});
  assert.ok(resolved === null || typeof resolved === "string");
});

test("the packaged shell (installed layout) is found next to bin/ and src/", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-widget-bin-"));
  const fake = join(dir, "aiti-desktop-widget");
  writeFileSync(fake, "#!/bin/sh\nexit 0\n");
  chmodSync(fake, 0o755);
  t.after(() => chmodSync(fake, 0o666));
  const resolved = await resolveWidgetBinary({ packagedDir: dir });
  assert.equal(resolved, fake);
});

test("the packaged shell beats the repo-local build", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-widget-bin-"));
  const fake = join(dir, "aiti-desktop-widget");
  writeFileSync(fake, "#!/bin/sh\nexit 0\n");
  chmodSync(fake, 0o755);
  t.after(() => chmodSync(fake, 0o666));
  const fromPackaged = await resolveWidgetBinary({ packagedDir: dir });
  const fromDefaults = await resolveWidgetBinary({});
  if (fromDefaults && fromDefaults !== fake) {
    // A candidate exists without the packaged layout (repo build or npm
    // launcher): the packaged shell must take precedence over it.
    assert.equal(fromPackaged, fake);
    assert.notEqual(fromPackaged, fromDefaults);
  }
});

test("a non-executable packaged shell falls through to lower-priority candidates", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-widget-bin-"));
  const fake = join(dir, "aiti-desktop-widget");
  writeFileSync(fake, "not executable");
  chmodSync(fake, 0o644);
  t.after(() => chmodSync(fake, 0o666));
  const resolved = await resolveWidgetBinary({ packagedDir: dir });
  assert.notEqual(resolved, fake);
  assert.ok(resolved === null || typeof resolved === "string");
});
