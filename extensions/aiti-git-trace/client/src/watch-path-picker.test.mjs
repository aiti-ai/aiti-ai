/**
 * aiti-git-trace · watch-path directory picker wiring.
 *
 * The dialog itself is the shared `_shared/directory-picker.tsx`; this extension only binds
 * it and routes the picked folder to the right field. The behaviour worth pinning is the
 * routing, because both fields feed different actions:
 *   - "cwd"  → the folder becomes the resolved cwd (a resolve runs for it),
 *   - "add"  → the folder is added as a watch path by its picked value, not by whatever was
 *              typed into the input (selecting must work on an empty or stale input),
 *   - cancel → closes only; nothing is resolved, added or cleared.
 * A binding that forgot to close the dialog would leave a modal over the panel, and one
 * that re-read the input would silently add the wrong folder. These are source-text
 * assertions (this extension ships no client renderer) in the same style as the other
 * extension client suites.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panels = await readFile(new URL("./panels.tsx", import.meta.url), "utf8");
const binding = await readFile(new URL("./directory-picker.tsx", import.meta.url), "utf8");
const entry = await readFile(new URL("../../index.ts", import.meta.url), "utf8");

test("both watch-path inputs offer the picker, and one dialog serves either field", () => {
  assert.equal((panels.match(/setPickerFor\("cwd"\)/g) ?? []).length, 1);
  assert.equal((panels.match(/setPickerFor\("add"\)/g) ?? []).length, 1);
  assert.match(panels, /const \[pickerFor, setPickerFor\] = useState<null \| "cwd" \| "add">\(null\)/);
  // One mounted dialog at a time, driven by that state.
  assert.equal((panels.match(/<DirectoryPicker\b/g) ?? []).length, 1);
  assert.match(panels, /\{pickerFor \? \(\s*<DirectoryPicker/);
});

test("selecting a folder routes by which field opened the dialog", () => {
  assert.match(
    panels,
    /onSelect=\{\(p: string\) => \{[\s\S]*?const target = pickerFor;[\s\S]*?setPickerFor\(null\);[\s\S]*?if \(target === "cwd"\) \{ setCwd\(p\); void resolve\(p\); \}[\s\S]*?else \{ setAddPath\(p\); void addWatchPath\(p\); \}/,
    "cwd → resolve that folder; add → add that folder",
  );
  // The picked value is handed to addWatchPath explicitly: the input may be empty or hold
  // something else, and re-reading it would add the wrong path.
  assert.match(panels, /async function addWatchPath\(explicit\?: string\) \{\s*const p = \(explicit \?\? addPath\)\.trim\(\);/);
  assert.match(panels, /void addWatchPath\(p\)/, "the picked path is the argument, not the input's state");
});

test("cancel closes the dialog and touches nothing else", () => {
  assert.match(panels, /onCancel=\{\(\) => setPickerFor\(null\)\}/);
  const cancel = panels.slice(panels.indexOf("onCancel="), panels.indexOf("onSelect="));
  assert.doesNotMatch(cancel, /setCwd|setAddPath|resolve\(|addWatchPath/, "a cancel must not write a path");
});

test("the dialog opens at the field's value, falling back to the workspace root", () => {
  assert.match(
    panels,
    /initialPath=\{\(pickerFor === "add" \? addPath\.trim\(\) : cwd\.trim\(\)\) \|\| wsRoot \|\| cwd\.trim\(\) \|\| undefined\}/,
  );
});

test("the binding hands the shared dialog this extension's host facilities", () => {
  assert.match(binding, /import \{ apiUrl, createPortal, extSvc, t \} from "\.\/host-shim"/);
  assert.match(binding, /import \{ DirectoryPicker as SharedDirectoryPicker, type DirectoryPickerProps \} from "@aiti-ai\/ext-shared\/directory-picker"/);
  assert.match(binding, /const HOST = \{ apiUrl, t, getExtService: extSvc, createPortal \}/);
  assert.match(binding, /return <SharedDirectoryPicker \{\.\.\.props\} host=\{HOST\} \/>/);
});

test("the dialog's dictionary keys are declared", () => {
  for (const key of ["directoryPicker.selectDirectory"]) {
    const hits = (entry.match(new RegExp(`"${key.replace(/\./g, "\\.")}"`, "g")) ?? []).length;
    assert.ok(hits >= 2, `${key} needs a zh-CN and an en entry (found ${hits})`);
  }
  assert.match(panels, /title=\{t\("directoryPicker\.selectDirectory"\)\}/);
});