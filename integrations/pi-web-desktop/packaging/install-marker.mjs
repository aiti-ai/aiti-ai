// A per-package install marker so the launcher can identify how it was
// installed without guessing from paths. Every packaging target writes
// install.json into the payload root (next to the launcher's package.json);
// src/desktop-identity.mjs reads it first and only falls back to path
// heuristics for older installs.
//
// Keep the forms in step with DesktopInstallMode in lib/desktop-update.ts.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const INSTALL_FORMS = ["deb", "rpm", "appimage", "nsis", "dmg", "archive"];

export function writeInstallMarker(dir, { form, platform, arch }) {
  if (!INSTALL_FORMS.includes(form)) throw new Error(`unknown install form "${form}" (known: ${INSTALL_FORMS.join(", ")})`);
  writeFileSync(join(dir, "install.json"), `${JSON.stringify({ schema: 1, form, platform, arch }, null, 2)}\n`);
}
