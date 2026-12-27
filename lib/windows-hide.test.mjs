import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { scanWindowsHideGaps } from "../scripts/audit-windows-hide.mjs";

// Windows regression guard: a console-less pi-web parent (GUI launcher,
// service, scheduled task) makes every child_process spawn without
// `windowsHide: true` pop a visible console window for the user. Every real
// spawn site in runtime code must hide its console; see
// scripts/audit-windows-hide.mjs for the scanner and its allowlist.
test("every child_process spawn site sets windowsHide", () => {
  const { gaps, noOpts } = scanWindowsHideGaps(fileURLToPath(new URL("..", import.meta.url)));
  assert.deepEqual(
    gaps,
    [],
    `spawn/exec calls missing windowsHide (they flash a console window when pi-web runs console-less):\n  ${gaps.join("\n  ")}`,
  );
  // Variable-options call sites are review-only noise; surface them in the
  // failure message without failing on them.
  if (noOpts.length) console.log(`variable-options call sites to review:\n  ${noOpts.join("\n  ")}`);
});
