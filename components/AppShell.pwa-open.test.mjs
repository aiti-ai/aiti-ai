import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Contract pin for the PWA File Handling launchQueue wiring in AppShell:
// upload through the existing /api/files/upload endpoint (basePath-aware),
// hidden inbox under the active cwd, then open via handleOpenFileRef.
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

const start = source.indexOf("const activeCwdRef = useRef<string | null>(activeCwd)");
assert.ok(start >= 0, "PWA launchQueue effect block not found");
const end = source.indexOf("// The explorer moved, renamed or deleted an entry", start);
const block = source.slice(start, end === -1 ? source.length : end);

test("AppShell installs the PWA launchQueue consumer and routes into the open-file helper", () => {
  assert.match(source, /import \{ handlePwaLaunchFiles, installPwaLaunchQueue, type PwaOpenNotice \} from "@\/lib\/pwa-open-file";/);
  assert.match(block, /installPwaLaunchQueue\(\(files\) => handlePwaLaunchFiles\(files,/);
  assert.match(block, /openServerFile: \(serverPath, fileName\) => handleOpenFileRef\.current\(serverPath, fileName\)/);
});

test("PWA upload uses apiUrl, FormData directory/files/paths and the hidden attachments inbox", () => {
  assert.match(block, /apiUrl\("\/api\/files\/upload\?conflict=overwrite&ensure=1"\)/);
  assert.match(block, /form\.append\("directory", directory\)/);
  assert.match(block, /form\.append\("files", file, file\.name\)/);
  assert.match(block, /form\.append\("paths", uploadPath\)/);
  assert.match(block, /apiUrl\("\/api\/default-cwd"\)/);
  assert.match(block, /piWebToastService\.show\(tr\("pwaFile\./);
});

test("PWA launchQueue path does not use native alert/confirm or raw URL paths", () => {
  assert.doesNotMatch(block, /\b(alert|confirm|prompt)\s*\(/);
  assert.doesNotMatch(block, /fetch\("\/api\//);
});
