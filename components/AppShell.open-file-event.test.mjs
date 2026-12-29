import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Contract pin: the desktop shell's injected dispatcher dispatches
// `pi-web:open-file` (and writes the same payload to sessionStorage for slow
// hydration). AppShell must listen, dedupe requestIds, consume the pending
// entry and route into handleOpenFile with the basename; the path must never
// be put into the URL.
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

const effectStart = source.indexOf("const handleOpenFileRef = useRef(handleOpenFile)");
assert.ok(effectStart >= 0, "open-file effect block not found");
const effectEnd = source.indexOf("// The explorer moved, renamed or deleted an entry", effectStart);
const effect = source.slice(effectStart, effectEnd === -1 ? source.length : effectEnd);

test("AppShell registers the desktop open-file listener and pending-entry fallback", () => {
  assert.match(source, /import \{ DESKTOP_OPEN_FILE_EVENT, DESKTOP_OPEN_FILE_PENDING_KEY, parseDesktopOpenFileDetail \} from "@\/lib\/desktop-open-file";/);
  assert.match(effect, /window\.addEventListener\(DESKTOP_OPEN_FILE_EVENT, onOpenFile\)/);
  assert.match(effect, /window\.removeEventListener\(DESKTOP_OPEN_FILE_EVENT, onOpenFile\)/);
  assert.match(effect, /window\.sessionStorage\.removeItem\(DESKTOP_OPEN_FILE_PENDING_KEY\)/);
  assert.match(effect, /window\.sessionStorage\.getItem\(DESKTOP_OPEN_FILE_PENDING_KEY\)/);
  assert.match(effect, /seen\.has\(detail\.requestId\)/);
  assert.match(effect, /handleOpenFileRef\.current\(detail\.path, getFileName\(detail\.path\)\)/);
});

test("the open-file route does not write the path into the URL", () => {
  assert.doesNotMatch(effect, /searchParams|location\.hash|history\./);
});
