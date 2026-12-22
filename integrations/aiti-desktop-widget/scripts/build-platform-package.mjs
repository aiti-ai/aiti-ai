#!/usr/bin/env node
// build-platform-package.mjs — assemble one @aiti-ai/aiti-desktop-widget-<platform>-<arch>
// npm package around a compiled shell binary (the esbuild/bun distribution model:
// the main package's optionalDependencies + os/cpu filters install exactly the
// platform's binary; the release-download path stays as a fallback).
//
// Usage:
//   node scripts/build-platform-package.mjs \
//     --asset dist/aiti-desktop-widget-win32-x64.exe \
//     --platform win32 --arch x64 --version 0.4.1 --out dist/npm/win32-x64
//
// Output: <out>/ ready for `npm publish` from that directory.

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function need(name) {
  const value = arg(name);
  if (!value) {
    console.error(`build-platform-package: --${name} is required`);
    process.exit(1);
  }
  return value;
}

const asset = resolve(need("asset"));
const platform = need("platform");
const arch = need("arch");
const version = need("version");
const out = resolve(need("out"));

const key = `${platform}-${arch}`;
const name = `@aiti-ai/aiti-desktop-widget-${key}`;
const exe = platform === "win32" ? "aiti-desktop-widget.exe" : "aiti-desktop-widget";

if (!existsSync(asset) || !statSync(asset).isFile()) {
  console.error(`build-platform-package: asset not found: ${asset}`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
for (const entry of readdirSync(out)) rmSync(join(out, entry), { recursive: true, force: true });
cpSync(asset, join(out, exe));
writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name,
      version,
      description: `aiti-desktop-widget native binary for ${key} (frameless desktop widget shell)`,
      os: [platform],
      cpu: [arch],
      files: [exe],
      license: "MIT",
      repository: {
        type: "git",
        url: "git+https://github.com/aiti-ai/aiti-ai.git",
        directory: "integrations/aiti-desktop-widget",
      },
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  join(out, "README.md"),
  `# ${name}\n\nNative aiti-desktop-widget binary for ${key} (installed automatically as an\noptional dependency of [@aiti-ai/aiti-desktop-widget](https://www.npmjs.com/package/@aiti-ai/aiti-desktop-widget) — do not depend on this package directly).\n\nBinary name: \`${exe}\`. Version tracks the shell release.\n`,
);
console.log(`build-platform-package: ${name}@${version} -> ${out} (${basename(asset)}, ${statSync(join(out, exe)).size} bytes)`);
