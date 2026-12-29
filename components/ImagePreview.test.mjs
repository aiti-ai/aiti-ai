import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ImagePreview.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

test("composer attachments open in the shared preview with a separate remove button", async () => {
  const inputSource = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(inputSource, /import \{ ImagePreview \} from "\.\/ImagePreview(\.tsx)?"/);
  assert.match(
    inputSource,
    /<ImagePreview src=\{`data:\${img.mimeType};base64,\${img.data}`} style=\{\{ borderRadius: 6 \}\}>[\s\S]*?<img[\s\S]*?src=\{img\.previewUrl\}[\s\S]*?<\/ImagePreview>\s*<button\s*type="button"\s*onClick=\{\(\) => removeImage\(i\)\}/,
  );
});

test("uses a native modal dialog and restores focus to its trigger", () => {
  assert.match(source, /useRef<HTMLDialogElement>\(null\)/);
  assert.match(source, /dialog\.showModal\(\)/);
  assert.match(source, /closeButtonRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(source, /const trigger = triggerRef\.current[\s\S]*?trigger\?\.isConnected[\s\S]*?trigger\.focus\(\{ preventScroll: true \}\)/);
  assert.doesNotMatch(source, /createPortal/);
});

test("Escape closes image preview without reaching global shortcuts", () => {
  assert.match(
    source,
    /const closePreview = \(\) => \{[\s\S]*?dialogRef\.current\?\.open[\s\S]*?dialogRef\.current\.close\(\)[\s\S]*?setOpen\(false\)/,
  );
  assert.match(
    source,
    /event\.key !== "Escape"[\s\S]*?event\.preventDefault\(\)[\s\S]*?event\.stopPropagation\(\)[\s\S]*?closePreview\(\)/,
  );
  assert.match(
    source,
    /onCancel=\{\(event\) => \{[\s\S]*?event\.preventDefault\(\)[\s\S]*?event\.stopPropagation\(\)[\s\S]*?closePreview\(\)/,
  );
});

test("closes only when the backdrop itself is clicked", () => {
  assert.match(source, /event\.target === event\.currentTarget[\s\S]*?closePreview\(\)/);
});

test("keeps the preview and Pi-style close button inside mobile safe areas", () => {
  assert.match(
    cssSource,
    /\.image-preview-dialog \{[\s\S]*?env\(safe-area-inset-top\)[\s\S]*?env\(safe-area-inset-right\)[\s\S]*?env\(safe-area-inset-bottom\)[\s\S]*?env\(safe-area-inset-left\)/,
  );
  // The dialog carries all four safe-area insets; the close button sits at a
  // fixed 12px inside that already-inset dialog (right: env() floated the
  // button ~38px off the edge on tablets — see globals.css comment).
  assert.match(
    cssSource,
    /\.image-preview-close \{[\s\S]*?top: max\(12px, env\(safe-area-inset-top\)\)[\s\S]*?right: 12px;[\s\S]*?border-radius: 6px[\s\S]*?background: var\(--bg-panel\)/,
  );
  assert.match(cssSource, /@media \(pointer: coarse\) \{[\s\S]*?\.image-preview-close \{[\s\S]*?width: 44px;[\s\S]*?height: 44px;/);
  assert.match(source, /<path d="M6 6l12 12M18 6 6 18" \/>/);
});

test("clicking delegates to the file-editor extension viewer, falling back to the upstream lightbox", () => {
  // Entry bridge: the file-editor extension's unified viewer (floating dialog; a lazily-loaded extension
  // is materialized first); the image tab mechanism has been removed
  assert.match(source, /import \{ openImageInEditorViewer, type ImageGalleryPayload \} from "\.\/editor-image-preview(?:\.ts)?"/);
  // The conversation's image sequence rides along (read on click from the gallery context),
  // so the viewer can step prev/next and label the current message.
  assert.match(
    source,
    /const openPreview = \(\) => \{[\s\S]*?galleryOf\?\.\(\) \?\? \[\][\s\S]*?resolveGalleryIndex\(items, \{ entryId: galleryEntryId, src \}\)[\s\S]*?openImageInEditorViewer\(src, \{ alt, gallery \}\)[\s\S]*?if \(!handled\) setOpen\(true\);[\s\S]*?\};/,
  );
  assert.match(source, /galleryEntryId\?: string/);
  assert.match(source, /const galleryOf = useImageGallery\(\)/);
  assert.match(source, /onClick=\{openPreview\}/);
  // The fallback path (upstream native lightbox dialog) must be kept intact
  assert.match(source, /dialog\.showModal\(\)/);
});

test("chat window provides the gallery and message views tag their images", async () => {
  const chatWindowSource = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  const messageViewSource = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");
  // Flattened once per transcript change; a stable getter keeps image buttons from re-rendering.
  assert.match(chatWindowSource, /collectMessageImages\(messages, entryIds\)/);
  assert.match(chatWindowSource, /<ImageGalleryProvider getImages=\{getGalleryImages\}>/);
  assert.match(chatWindowSource, /<\/ImageGalleryProvider>/);
  assert.match(chatWindowSource, /const getGalleryImages = useCallback\(\(\) => galleryRef\.current, \[\]\)/);
  // User messages and custom messages know their entry id (tool results fall back to src).
  assert.match(messageViewSource, /<ImagePreview key=\{i\} src=\{src\} galleryEntryId=\{entryId\}>/g);
  assert.match(messageViewSource, /function CustomMessageView\(\{ message, cwd, (?:sessionId, )?onOpenFile, entryId \}/);
  // "Locate in chat": the crosshair event scrolls + flashes the message (pulling older pages).
  assert.match(chatWindowSource, /LOCATE_MESSAGE_EVENT/);
  assert.match(chatWindowSource, /setPendingLocate\(detail\)/);
  assert.match(chatWindowSource, /scrollToMessage\(image \?\? target\)/);
  assert.match(chatWindowSource, /\.animate\(\[/);
  assert.match(chatWindowSource, /loadOlderPage\(session\?\.id \?\? sessionIdRef\.current \?\? ""/);
  // A folded "process details" group opens so the image becomes visible before scrolling.
  assert.match(chatWindowSource, /const locateIdx = pendingLocate \? locateTargetIndex\(pendingLocate\) : -1;/);
  assert.match(chatWindowSource, /if \(locateIdx >= groupStartIdx && locateIdx <= finalAssistantIdx\) revealProcess = true;/);
  // Tool-result images anchor to the assistant card of their call.
  assert.match(chatWindowSource, /if \(messages\[targetIdx\]\?\.role === "toolResult"\)/);
  assert.match(chatWindowSource, /anchorEntryId = entryIds\[i\]/);
});
