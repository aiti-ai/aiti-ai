#!/usr/bin/env node
/**
 * smoke.mjs - end-to-end self test for the ppt-deck toolkit.
 *
 * Runs the same entry points a user would:
 *   validate -> editable export -> image export
 * and asserts the outputs are non-empty and structurally sane.
 *
 * Usage: node scripts/smoke.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEMO = path.join(ROOT, "demo", "slides.html");
const dir = mkdtempSync(path.join(os.tmpdir(), "ppt-deck-smoke-"));

function run(script, args) {
  const stdout = execFileSync(process.execPath, [path.join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(stdout);
}

let failed = false;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
  if (!cond) failed = true;
}

try {
  const v = run("validate.mjs", [DEMO, "--json"]);
  check("validate: demo passes", v.ok && v.slides === 4, `${v.slides} slides, ${v.errors} errors, ${v.warnings} warnings`);

  const editable = run("export.mjs", [DEMO, "--json", "-o", path.join(dir, "editable.pptx")]);
  check("export editable: slide count", editable.slides === 4, String(editable.slides));
  check("export editable: native text", editable.textRuns > 0, `${editable.textRuns} text runs`);
  check("export editable: table preserved", editable.tables >= 1, `${editable.tables} table(s)`);

  // Round trip: PPTX -> HTML (existing @jvmr/pptx-to-html renderer) -> PPTX again.
  const importedHtml = path.join(dir, "imported.html");
  const imported = run("import.mjs", [path.join(dir, "editable.pptx"), "--json", "-o", importedHtml]);
  check("import PPTX: slide count", imported.slides === 4, String(imported.slides));
  check("import PPTX: text present", imported.characters > 50, `${imported.characters} chars`);
  const roundTrip = run("export.mjs", [importedHtml, "--json", "-o", path.join(dir, "round-trip.pptx")]);
  check("round trip: slide count", roundTrip.slides === 4, String(roundTrip.slides));
  check("round trip: text preserved", roundTrip.textRuns > 0, `${roundTrip.textRuns} text runs`);

  const image = run("export.mjs", [DEMO, "--image", "--json", "-o", path.join(dir, "image.pptx")]);
  check("export image: slide count", image.slides === 4, String(image.slides));
  check("export image: full-slide pictures", image.pictures === 4, `${image.pictures} picture(s)`);
} catch (e) {
  console.error(e.stdout || e.message);
  failed = true;
} finally {
  if (failed) console.error(`artifacts kept for inspection: ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
