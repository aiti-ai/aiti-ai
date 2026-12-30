import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const readSourceSync = (url) => readFileSync(url, "utf8").replace(/\r\n/g, "\n");
import test from "node:test";
import { Script } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { adjacentQueueTarget, buildExtContextSnapshot, ChatInput, filterModelOptions, isRunEndStrayClick, mergeSubmission, mergeText, ModelErrorBanner, ModelScopeWarningBanner, modelSupportsImageInput, queuedEntryImages, RUN_END_CLICK_GUARD_MS } = await jiti.import("./ChatInput.tsx");
const { isBareMcpCommand } = await jiti.import("@/lib/mcp-command.ts");
// Upstream #1921 moved file-pick plumbing into lib/composer-images.ts; the merged
// ChatInput's handleFilePick delegates to it, so the pick test drives this module.
const { attachPickedFiles, canRestoreUserMessage, getUserMessageDraftImages, getUserMessageText, readImageFile } = await jiti.import("../lib/composer-images.ts");
const { autoGrowTextarea, replaceLinksWithMarkdown, replaceTextareaRange, scrollTextareaCaretIntoView } = await jiti.import("../lib/composer-textarea.ts");
const { BUILTIN_SLASH_COMMANDS, canRunBuiltinSlashCommandWhileStreaming, isExactSlashCommand, offersBuiltinSlashCommandWhileStreaming, submitsSlashCommandOnEnter } = await jiti.import("../lib/composer-slash-commands.ts");
const { cycleListIndex, getUpwardMenuMaxHeight, showCompletionMenu } = await jiti.import("../lib/composer-menus.ts");
const { composerKeyAction } = await jiti.import("../lib/composer-keys.ts");
const { pasteIntoComposer } = await jiti.import("../lib/composer-paste.ts");
const { effectiveEnterSendMode } = await jiti.import("../hooks/useEnterSendMode.ts");
const { canClearBuiltinCommandInput } = await jiti.import("../lib/composer-send.ts");
const { ModelSelector, chooseModelOption } = await jiti.import("./ModelSelector.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");


test("a pasted link whose text is its address stays as it is", () => {
  const link = (label, href, occurrence = 0) => ({ label, href, occurrence });
  // null leaves the paste to the browser.
  assert.equal(replaceLinksWithMarkdown("See https://example.com", [link("https://example.com", "https://example.com/")]), null);
  assert.equal(replaceLinksWithMarkdown("me@example.com", [link("me@example.com", "mailto:me@example.com")]), null);
  assert.equal(
    replaceLinksWithMarkdown("https://example.com/a and the docs", [link("https://example.com/a", "https://example.com/a"), link("docs", "https://example.com/docs")]),
    "https://example.com/a and the [docs](https://example.com/docs)",
  );
  // Text that names another address than the link's keeps both.
  assert.equal(
    replaceLinksWithMarkdown("https://example.com/a", [link("https://example.com/a", "https://example.com/b")]),
    "[https://example.com/a](https://example.com/b)",
  );
});

test("pasted non-image files take the chat attach path, images stay prompt images", () => {
  const img = { name: "shot.png", type: "image/png" };
  const pdf = { name: "doc.pdf", type: "application/pdf" };
  const txt = { name: "notes.txt", type: "text/plain" };
  const item = (file) => (typeof file.getAsFile === "function" ? file : { kind: "file", type: file.type, getAsFile: () => file });

  function paste(files, { compact = false, withAttach = true } = {}) {
    const images = [];
    const attached = [];
    const nativeEvent = { defaultPrevented: false };
    pasteIntoComposer({
      clipboardData: { items: files.map((file) => item(file)), getData: () => "" },
      currentTarget: { selectionStart: 0, selectionEnd: 0, isConnected: true },
      nativeEvent,
      preventDefault() { nativeEvent.defaultPrevented = true; },
    }, {
      compact,
      processImageFiles: (list) => images.push(...list),
      ...(withAttach ? { onAttachFiles: (list) => attached.push(...list) } : {}),
      pendingPasteRef: { current: null },
      valueRef: { current: "" }, setValue() {}, setHistoryMenuOpen() {}, updateAtQuery() {}, updateHashQuery() {},
    });
    return { images, attached, prevented: nativeEvent.defaultPrevented };
  }

  assert.deepEqual(paste([pdf]), { images: [], attached: [pdf], prevented: true });
  assert.deepEqual(paste([img]), { images: [img], attached: [], prevented: true });
  assert.deepEqual(paste([img, pdf, txt]), { images: [img], attached: [pdf, txt], prevented: true });
  assert.deepEqual(paste([pdf], { withAttach: false }), { images: [], attached: [], prevented: false });
  assert.deepEqual(paste([img, pdf], { compact: true }), { images: [], attached: [], prevented: false });
  const nullFile = { kind: "file", type: "application/pdf", getAsFile: () => null };
  assert.deepEqual(paste([nullFile]), { images: [], attached: [], prevented: false });
});

function keyState(overrides) {
  const old = {
    now: 1000, lastCompositionEndAtRef: { current: 0 },
    isMobile: false, isStreaming: true, enterSendMode: "unset", extensionUiOpen: false, extensionUiWaiting: false,
    onSteer() {}, onFollowUp() {}, onAbort: undefined,
    onScrollTranscript() {}, draftScrolls: false,
    historyMenuOpen: false, inputHistory: ["previous"], historyActiveIndex: 0,
    slashMenuOpen: false, slashQuery: null, displayedSlashCommands: [{}], slashActiveIndex: 0,
    argumentCompletions: [], argumentCompletionIndex: 0,
    atMenuOpen: false, atQuery: null, atMatches: [{}], atActiveIndex: 0,
    hashMenuOpen: false, hashQuery: null, hashMatches: [], hashActiveIndex: 0,
    value: "",
    ...overrides,
  };
  return {
    now: old.now,
    lastCompositionEndAt: old.lastCompositionEndAtRef.current,
    isMobile: old.isMobile, enterSendMode: effectiveEnterSendMode(old.enterSendMode, old.isMobile), isStreaming: old.isStreaming,
    extensionUiOpen: old.extensionUiOpen, extensionUiWaiting: old.extensionUiWaiting,
    canSteer: Boolean(old.onSteer), canFollowUp: Boolean(old.onFollowUp), canAbort: Boolean(old.onAbort),
    canScrollTranscript: Boolean(old.onScrollTranscript), draftScrolls: () => old.draftScrolls,
    argumentCompletionOwnsEscape: () => false,
    stopConfirmDouble: old.stopConfirmDouble,
    stopConfirmArmed: old.stopConfirmArmed,
    argumentCompletions: { open: true, index: old.argumentCompletionIndex, items: old.argumentCompletions },
    history: { open: old.historyMenuOpen, index: old.historyActiveIndex, items: old.inputHistory },
    slash: { open: old.slashMenuOpen && old.slashQuery !== null, selected: old.displayedSlashCommands[old.slashActiveIndex] },
    at: { open: old.atMenuOpen && old.atQuery !== null, index: old.atActiveIndex, items: old.atMatches },
    hash: { open: old.hashMenuOpen && old.hashQuery !== null, index: old.hashActiveIndex, items: old.hashMatches },
    value: old.value,
  };
}

/** The name each case expects for what the key did. */
function keyActionLabel(action) {
  switch (action.type) {
    case "queue": return action.mode;
    case "send": case "sendSlash": return "send";
    case "prevent": return "prevented";
    case "applySlash": return "slash";
    case "applyAt": return "file";
    case "applyHistory": return "history";
    case "applyHash": return "hash";
    default: return action.type;
  }
}

test("preserves pasted HTML links as Markdown without changing plain text layout", () => {
  const link = (label, href, occurrence = 0) => ({ label, href, occurrence });

  assert.equal(
    replaceLinksWithMarkdown(
      "Jobs:\nEngineer\nEngineer\nDone",
      [link("Engineer", "https://example.com/1"), link("Engineer", "https://example.com/2", 1)],
    ),
    "Jobs:\n[Engineer](https://example.com/1)\n[Engineer](https://example.com/2)\nDone",
  );
  assert.equal(
    replaceLinksWithMarkdown("Read [this]", [link("[this]", "https://example.com/a_(b)")]),
    "Read [\\[this\\]](https://example.com/a_\\(b\\))",
  );
  assert.equal(
    replaceLinksWithMarkdown("Engineer and Engineer", [link("Engineer", "https://example.com/job", 1)]),
    "Engineer and [Engineer](https://example.com/job)",
  );
  assert.equal(replaceLinksWithMarkdown("plain text", [link("missing", "https://example.com")]), null);
});

test("queuedEntryImages: a promoted follow-up steers with the attachments the queue holds, not text alone", () => {
  const png = { type: "image", data: "AAAABBBB", mimeType: "image/png" };
  const live = [
    { id: "s1", kind: "steer", text: "earlier steer", queuedAt: 1 },
    { id: "f1", kind: "followUp", text: "with a picture", images: [png], queuedAt: 2 },
    { id: "f2", kind: "followUp", text: "text only", queuedAt: 3 },
  ];
  assert.deepEqual(queuedEntryImages(live, "followUp", "with a picture"), [
    { data: "AAAABBBB", mimeType: "image/png", previewUrl: "data:image/png;base64,AAAABBBB" },
  ]);
  // Text-only entries and a kind mismatch stay text-only (no images to carry).
  assert.equal(queuedEntryImages(live, "followUp", "text only"), undefined);
  assert.equal(queuedEntryImages(live, "steer", "with a picture"), undefined);
  // No export (backend without queueExport) or a drained entry: unchanged promote.
  assert.equal(queuedEntryImages(undefined, "followUp", "with a picture"), undefined);
  assert.equal(queuedEntryImages(live, "followUp", "gone"), undefined);
  // A malformed payload never produces an empty steer image.
  assert.equal(queuedEntryImages([{ id: "f3", kind: "followUp", text: "broken", queuedAt: 4, images: [{ type: "image", data: "", mimeType: "image/png" }] }], "followUp", "broken"), undefined);
});

test("streaming Enter queues a follow-up; Alt+Enter is the exact inverse (steer now); empty-input Enter promotes to steer (fork semantics)", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readSourceSync(new URL("./ChatInput.tsx", import.meta.url)), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handleKeyDown") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findHandler);
  }
  // Execute the component's actual callback without mounting the rest of the UI.
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  const cases = [
    ["typed Enter queues as follow-up", { }, {}, "followup"],
    ["typed Alt+Enter is the inverse: steers immediately", { altKey: true }, {}, "steer"],
    ["typed Alt+Enter falls back to follow-up when steer is unavailable", { altKey: true }, { onSteer: undefined }, "followup"],
    ["empty-input Alt+Enter promotes the queue to steer (no queueable text to invert)", { altKey: true }, { value: "" }, "steer"],
    ["empty-input Enter promotes the queue to steer", { }, { value: "" }, "steer"],
    ["no follow-up capability falls back to steer", { }, { onFollowUp: undefined }, "steer"],
    // Upstream 0.17's mobile matrix rows (mobile Alt/Ctrl/Cmd+Enter …) encode the
    // upstream mobile Enter semantics the fork deliberately replaced (ada119b4:
    // mobile bare Enter sends) — they contradict the fork matrix above and are
    // covered by the mobile-send pin instead.
    ["Shift+Enter inserts a newline", { shiftKey: true }, {}, "native"],
    // Fork pins: plain (no Alt) variants of the IME/grace guards and menu priorities,
    // plus both-capabilities-missing falling through to a normal send.
    ["[fork] plain composition ref blocks sending", {}, { isComposingRef: { current: true } }, "native"],
    ["[fork] plain native composition blocks sending", { nativeEvent: { isComposing: true } }, {}, "native"],
    ["[fork] plain IME keyCode blocks sending", { nativeEvent: { keyCode: 229 } }, {}, "native"],
    ["[fork] plain composition grace blocks sending", {}, { lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["[fork] Alt+Enter with both capabilities missing falls through to normal send", { altKey: true }, { onSteer: undefined, onFollowUp: undefined }, "send"],
    ["[fork] plain slash completion takes priority", {}, { slashMenuOpen: true, slashQuery: "help" }, "slash"],
    ["[fork] plain file completion takes priority", {}, { atMenuOpen: true, atQuery: {} }, "file"],
    ["[fork] plain history selection takes priority", {}, { historyMenuOpen: true }, "history"],
    ["Alt+Shift+Enter keeps native behavior", { altKey: true, shiftKey: true }, {}, "native"],
    ["composition ref blocks sending", { altKey: true }, { isComposingRef: { current: true } }, "native"],
    ["native composition blocks sending", { altKey: true, nativeEvent: { isComposing: true } }, {}, "native"],
    ["IME keyCode blocks sending", { altKey: true, nativeEvent: { keyCode: 229 } }, {}, "native"],
    ["composition grace blocks sending", { altKey: true }, { lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["Enter falls back to follow-up", {}, { onSteer: undefined }, "followup"],
    ["Alt+Enter falls back to steer", { altKey: true }, { onFollowUp: undefined }, "steer"],
    ["slash completion takes priority", { altKey: true }, { slashMenuOpen: true, slashQuery: "help" }, "slash"],
    ["available built-in commands take priority", { altKey: true }, { slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin", availableWhileStreaming: true }] }, "send"],
    ["pi's built-in /mcp submits at once, also while streaming", {}, { slashMenuOpen: true, slashQuery: "mcp", value: "/mcp", displayedSlashCommands: [{ name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } }] }, "send"],
    ["another extension's /mcp completes first", {}, { slashMenuOpen: true, slashQuery: "mcp", value: "/mcp", displayedSlashCommands: [{ name: "mcp", source: "extension", sourceInfo: { path: "/ext/mcp.ts" } }] }, "slash"],
    ["file completion takes priority", { altKey: true }, { atMenuOpen: true, atQuery: {} }, "file"],
    ["history selection takes priority", { altKey: true }, { historyMenuOpen: true }, "history"],
    ["Ctrl+Enter mode: Enter inserts a newline", {}, { enterSendMode: "ctrlEnter", isStreaming: false }, "native"],
    ["Ctrl+Enter mode: Ctrl+Enter sends", { ctrlKey: true }, { enterSendMode: "ctrlEnter", isStreaming: false }, "send"],
    // [fork] upstream sends Cmd+Enter to steer in ctrlEnter mode; the fork's queue
    // inversion is Alt-only (ada119b4) — Cmd+Enter stays the send shortcut, which
    // while streaming queues a follow-up.
    ["Ctrl+Enter mode: Cmd+Enter queues a follow-up (fork: inversion is Alt-only)", { metaKey: true }, { enterSendMode: "ctrlEnter" }, "followup"],
    ["Ctrl+Enter mode: composition grace blocks the newline", {}, { enterSendMode: "ctrlEnter", lastCompositionEndAtRef: { current: 950 } }, "prevented"],
    ["Ctrl+Enter mode: Enter picks a file", {}, { enterSendMode: "ctrlEnter", atMenuOpen: true, atQuery: {} }, "file"],
    ["Ctrl+Enter mode: Enter picks from history", {}, { enterSendMode: "ctrlEnter", historyMenuOpen: true }, "history"],
    ["Ctrl+Enter mode: Enter completes an exact slash command instead of sending it", {}, { enterSendMode: "ctrlEnter", isStreaming: false, slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin" }] }, "slash"],
    ["Ctrl+Enter mode: Ctrl+Enter sends an exact slash command", { ctrlKey: true }, { enterSendMode: "ctrlEnter", isStreaming: false, slashMenuOpen: true, slashQuery: "copy", value: "/copy", displayedSlashCommands: [{ name: "copy", source: "builtin" }] }, "send"],
    // An extension's dialog hides the menus (#1678): Enter must not pick from one the user cannot see.
    ["an open extension dialog hides slash completion", {}, { isStreaming: false, extensionUiOpen: true, slashMenuOpen: true, slashQuery: "help" }, "send"],
    ["an open extension dialog hides file completion", {}, { isStreaming: false, extensionUiOpen: true, atMenuOpen: true, atQuery: {} }, "send"],
    ["an open extension dialog hides history selection", {}, { isStreaming: false, extensionUiOpen: true, historyMenuOpen: true }, "send"],
  ];
  for (const [name, keys, state, expected] of cases) {
    let action = "native";
    const sandbox = {
      Date: { now: () => 1000 },
      COMPOSITION_END_ENTER_GRACE_MS: 100,
      isMobile: false, isStreaming: true, enterSendMode: "enter",
      isInterruptKey: (event) => event.key === "Escape",
      stopConfirmArmed: false, stopConfirmDouble: false,
      pressStopKey() {}, cancelStopConfirm() {},
      isComposingRef: { current: false }, lastCompositionEndAtRef: { current: 0 },
      recalledRef: { current: false }, historyNavIndexRef: { current: 0 },
      valueRef: { current: "typed text" }, isExactSlashCommand: () => false,
      historyNavTextRef: { current: null },
      extensionUiOpen: false,
      // The palette takeover gates the menus' Enter priority the same way the
      // extension dialog does; these keydown cases run without it.
      aiInputPalette: false,
      historyMenuOpen: false, inputHistory: ["previous"], historyActiveIndex: 0,
      slashMenuOpen: false, slashQuery: null, displayedSlashCommands: [{}], slashActiveIndex: 0,
      argumentCompletions: [], argumentCompletionIndex: 0, applyArgumentCompletion() {},
      textareaRef: { current: null },
      atMenuOpen: false, atQuery: null, atMatches: [{}], atActiveIndex: 0,
      hashMenuOpen: false, hashQuery: null, hashMatches: [], hashActiveIndex: 0, applyHashCompletion() { action = "hash"; },
      onSteer() {}, onFollowUp() {},
      sendQueued(mode) { action = mode; }, handleSend() { action = "send"; },
      applySlashCommand() { action = "slash"; },
      submitsSlashCommandOnEnter, value: "", setSlashMenuOpen() {},
      isExactSlashCommand, value: "typed text", setSlashMenuOpen() {},
      applyAtCompletion() { action = "file"; },
      applyHistoryInput() { action = "history"; },
      // Upstream v0.21.0's menu-state consolidation landed in the fork keydown too:
      // the close/set helpers come from the useTokenMenu hook wiring (line ~3033).
      setHistoryActiveIndex() {}, setHistoryMenuOpen() {},
      setSlashActiveIndex() {}, getNextSlashIndex: () => 0, closeSlashMenu() {},
      setAtActiveIndex() {}, cycleListIndex, closeAtMenu() {},
      navigateRecalled() {}, setValue() {}, setAtQuery() {}, applyHistoryNav() {},
      handleRecallOne() {},
      ...state,
    };
    // valueRef mirrors the rendered draft inside the component (valueRef.current = value
    // on every render): a case that edits `value` must move the live ref with it.
    if (Object.prototype.hasOwnProperty.call(state, "value")) sandbox.valueRef = { current: state.value };
    const handler = script.runInNewContext(sandbox);
    handler({
      key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault() { action = "prevented"; },
      ...keys,
    });
    assert.equal(action, expected, name);
  }
});

test("PageUp and PageDown scroll the transcript from the composer, as pi's fullscreen TUI does (#2351)", () => {
  const cases = [
    ["while a reply streams", {}, {}, "scrollTranscript"],
    ["with a draft", {}, { isStreaming: false, value: "draft" }, "scrollTranscript"],
    ["on a phone's hardware keyboard", {}, { isMobile: true }, "scrollTranscript"],
    ["beside an extension's dialog, which hides the menus", {}, { extensionUiOpen: true, atMenuOpen: true, atQuery: {} }, "scrollTranscript"],
    ["no transcript yet", {}, { onScrollTranscript: undefined }, "native"],
    ["a draft that scrolls itself", {}, { draftScrolls: true, value: "long" }, "native"],
    ["Shift selects by page", { shiftKey: true }, {}, "native"],
    ["Ctrl switches browser tabs", { ctrlKey: true }, {}, "native"],
    ["an IME composition keeps its candidate pages", { isComposing: true }, {}, "native"],
    ["the slash menu", {}, { slashMenuOpen: true, slashQuery: "c" }, "native"],
    ["the file menu", {}, { atMenuOpen: true, atQuery: {} }, "native"],
    ["the session menu", {}, { hashMenuOpen: true, hashQuery: {} }, "native"],
    ["the history menu", {}, { historyMenuOpen: true }, "native"],
    ["argument completions", {}, { argumentCompletions: [{}] }, "native"],
  ];
  for (const [name, keys, state, expected] of cases) {
    for (const [key, direction] of [["PageUp", "up"], ["PageDown", "down"]]) {
      const action = composerKeyAction({
        key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isInterrupt: false, isComposing: false, ...keys,
      }, keyState(state));
      assert.deepEqual(action, expected === "native" ? { type: "native" } : { type: "scrollTranscript", direction }, `${key}: ${name}`);
    }
  }
});

test("file mention insertion uses one native undoable edit", () => {
  const originalDocument = globalThis.document;
  const calls = [];
  const textarea = {
    value: '@"my/"',
    selectionStart: 5,
    selectionEnd: 5,
    focus() { calls.push(["focus"]); },
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
      calls.push(["selection", start, end]);
    },
  };
  globalThis.document = {
    execCommand(command, _showUi, text = "") {
      calls.push(["command", command, text]);
      if (command === "delete") {
        textarea.value = textarea.value.slice(0, --textarea.selectionStart) + textarea.value.slice(textarea.selectionEnd);
        textarea.selectionEnd = textarea.selectionStart;
      } else if (command === "insertText") {
        textarea.value = textarea.value.slice(0, textarea.selectionStart) + text + textarea.value.slice(textarea.selectionEnd);
        textarea.selectionStart += text.length;
        textarea.selectionEnd = textarea.selectionStart;
      } else if (command === "forwardDelete") {
        textarea.value = textarea.value.slice(0, textarea.selectionStart) + textarea.value.slice(textarea.selectionStart + 1);
      }
      return true;
    },
  };

  try {
    replaceTextareaRange(textarea, 0, 6, '@"my dir/"', 9);
    assert.equal(textarea.value, '@"my dir/"');
    assert.deepEqual(calls, [
      ["focus"],
      ...Array.from({ length: 5 }, () => ["command", "delete", ""]),
      ["command", "insertText", '@"my dir/"'],
      ["command", "forwardDelete", ""],
      ["selection", 9, 9],
    ]);

    calls.length = 0;
    Object.assign(textarea, { value: "hello selected", selectionStart: 6, selectionEnd: 14 });
    replaceTextareaRange(textarea, 6, 14, "@file ");
    assert.equal(textarea.value, "hello @file ");
    assert.deepEqual(calls, [
      ["focus"],
      ["selection", 6, 14],
      ["command", "insertText", "@file "],
    ]);

    const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
    assert.match(source, /insertText\(text: string\)[\s\S]*?replaceTextareaRange\(ta, start, end, sep \+ text\)/);
    assert.match(source, /const applyAtCompletion[\s\S]*?replaceTextareaRange\(ta, atQuery\.start, replaceEnd, insert\.text, insert\.cursorOffset\)/);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("file mention insertion falls back to a plain edit when execCommand refuses", () => {
  const originalDocument = globalThis.document;
  const events = [];
  const textarea = {
    value: "AAA @re BBB",
    selectionStart: 7,
    selectionEnd: 7,
    focus() {},
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    setRangeText(text, start, end, mode) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      if (mode === "end") this.selectionStart = this.selectionEnd = start + text.length;
    },
    dispatchEvent(event) { events.push([event.type, event.bubbles]); return true; },
  };
  globalThis.document = { execCommand: () => false };

  try {
    replaceTextareaRange(textarea, 4, 7, "@readme.md ");
    assert.equal(textarea.value, "AAA @readme.md  BBB");
    assert.equal(textarea.selectionStart, 15);
    assert.deepEqual(events, [["input", true]]);

    events.length = 0;
    Object.assign(textarea, { value: "hello selected", selectionStart: 6, selectionEnd: 14 });
    replaceTextareaRange(textarea, 6, 14, "@file ");
    assert.equal(textarea.value, "hello @file ");
    assert.deepEqual(events, [["input", true]]);
  } finally {
    globalThis.document = originalDocument;
  }
});

test("a plain-text paste the browser dropped is inserted from the event's own text (#1513)", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readSourceSync(new URL("./ChatInput.tsx", import.meta.url)), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handlePaste") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findHandler);
  }
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);

  // inputFollows: the browser's own insertion fired input (handleInput clears the ref).
  function paste({ text, html = "", links = [], inputFollows = false, connected = true }) {
    const timers = [];
    const inserted = [];
    const pendingPasteRef = { current: null };
    const handler = script.runInNewContext({
      compact: false, processImageFiles() {}, pendingPasteRef,
      setTimeout(callback, delay) { timers.push([callback, delay]); },
      replaceTextareaRange(ta, start, end, value) { inserted.push([start, end, value]); },
      replaceLinksWithMarkdown,
      DOMParser: class {
        parseFromString() {
          return {
            body: {},
            querySelectorAll: () => links.map(([label, href]) => ({ textContent: label, getAttribute: () => href })),
            createRange: () => ({ setStart() {}, setEndBefore() {}, toString: () => "" }),
          };
        }
      },
      valueRef: { current: "" }, setValue() {}, setHistoryMenuOpen() {}, updateAtQuery() {}, updateHashQuery() {}, requestAnimationFrame() {},
    });
    const nativeEvent = { defaultPrevented: false };
    handler({
      clipboardData: { items: [], getData: (type) => (type === "text/plain" ? text : type === "text/html" ? html : "") },
      currentTarget: { value: "a draft", selectionStart: 2, selectionEnd: 5, isConnected: connected },
      nativeEvent,
      preventDefault() { nativeEvent.defaultPrevented = true; },
    });
    if (inputFollows) pendingPasteRef.current = null;
    for (const [callback, delay] of timers) {
      assert.equal(delay, 0);
      callback();
    }
    return { inserted, prevented: nativeEvent.defaultPrevented, pending: pendingPasteRef.current };
  }

  // The native paste stays in charge: never prevented, nothing inserted twice.
  assert.deepEqual(paste({ text: "dictated", inputFollows: true }), { inserted: [], prevented: false, pending: null });
  // Dropped by the browser: the delivered text replaces the selection at paste time.
  assert.deepEqual(paste({ text: "dictated" }), { inserted: [[2, 5, "dictated"]], prevented: false, pending: null });
  // Rich text without links pastes natively too, and is recovered the same way.
  assert.deepEqual(paste({ text: "rich", html: "<b>rich</b>" }).inserted, [[2, 5, "rich"]]);
  // The link path takes the paste over itself: nothing to recover.
  assert.deepEqual(paste({ text: "rich", html: "<a>rich</a>", links: [["rich", "https://example.com"]] }), { inserted: [], prevented: true, pending: null });
  assert.deepEqual(paste({ text: "", html: "" }).inserted, []);
  assert.deepEqual(paste({ text: "gone", connected: false }).inserted, []);
});

test("slash and session menus hide a miss without waiting for whitespace", () => {
  assert.equal(showCompletionMenu("usr/local/bin", 0), false);
  assert.equal(showCompletionMenu("2090", 0), false);
  assert.equal(showCompletionMenu("agent harness", 0, true), true);
  assert.equal(showCompletionMenu("agent harness", 0), false);
  assert.equal(showCompletionMenu("agent", 1), true);
  assert.equal(showCompletionMenu("", 0), true);
});

test("an empty menu can be dismissed but leaves the caret keys alone; IME owns its arrows", () => {
  const slash = keyState({ value: "/usr/bin", slashMenuOpen: true, slashQuery: "usr/bin", displayedSlashCommands: [] });
  const hash = keyState({ value: "see #2090", hashMenuOpen: true, hashQuery: { start: 4, query: "2090" } });
  const commands = keyState({ value: "/", slashMenuOpen: true, slashQuery: "", displayedSlashCommands: BUILTIN_SLASH_COMMANDS });
  for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
    assert.equal(composerKeyAction({ key }, slash).type, "native");
    assert.equal(composerKeyAction({ key }, hash).type, "native");
    assert.equal(composerKeyAction({ key }, commands).type, "moveSlash");
    assert.equal(composerKeyAction({ key, isComposing: true }, commands).type, "native");
  }
  assert.equal(composerKeyAction({ key: "Escape" }, slash).type, "closeSlash");
  assert.equal(composerKeyAction({ key: "Escape", isInterrupt: true }, { ...hash, isStreaming: true, canAbort: true }).type, "closeHash");
  assert.equal(composerKeyAction({ key: "Escape" }, hash).type, "closeHash");
});

test("the double-press stop confirm: a first press asks, the second stops (Settings > Chat)", () => {
  const base = { isStreaming: true, onAbort() {} };
  // Confirm on, window closed: the first press opens the window instead of stopping.
  assert.equal(composerKeyAction(
    { key: "Escape", isInterrupt: true },
    keyState({ ...base, stopConfirmDouble: true, stopConfirmArmed: false }),
  ).type, "abortConfirm");
  // Confirm on, window open: the second press stops for real.
  assert.equal(composerKeyAction(
    { key: "Escape", isInterrupt: true },
    keyState({ ...base, stopConfirmDouble: true, stopConfirmArmed: true }),
  ).type, "abort");
  // Confirm off (the fields absent, as in every older caller): the first press stops.
  assert.equal(composerKeyAction({ key: "Escape", isInterrupt: true }, keyState(base)).type, "abort");
  // The confirm never steals a press a menu owns: an open history still closes on Esc.
  assert.equal(composerKeyAction(
    { key: "Escape", isInterrupt: true },
    keyState({ ...base, stopConfirmDouble: true, stopConfirmArmed: true, historyMenuOpen: true }),
  ).type, "closeHistory");
});

test("file mention arrows wrap around the match list", () => {
  const source = ts.createSourceFile("ChatInput.tsx", readSourceSync(new URL("./ChatInput.tsx", import.meta.url)), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findHandler(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "handleKeyDown") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findHandler);
  }
  const script = new Script(ts.transpileModule(findHandler(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);

  function move(key, atActiveIndex, length) {
    let next = null;
    const handler = script.runInNewContext({
      Date: { now: () => 1000 },
      COMPOSITION_END_ENTER_GRACE_MS: 100,
      isMobile: false, isStreaming: false, enterSendMode: "enter",
      isComposingRef: { current: false }, lastCompositionEndAtRef: { current: 0 },
      isInterruptKey: (event) => event.key === "Escape",
      stopConfirmArmed: false, stopConfirmDouble: false, pressStopKey() {}, cancelStopConfirm() {},
      extensionUiOpen: false,
      historyMenuOpen: false, inputHistory: [], historyActiveIndex: 0,
      slashMenuOpen: false, slashQuery: null, displayedSlashCommands: [], slashActiveIndex: 0,
      argumentCompletions: [], argumentCompletionIndex: 0, applyArgumentCompletion() {},
      textareaRef: { current: null },
      atMenuOpen: true, atQuery: {}, atMatches: Array.from({ length }, () => ({})), atActiveIndex,
      hashMenuOpen: false, hashQuery: null, hashMatches: [], hashActiveIndex: 0, applyHashCompletion() {}, setHashMenuOpen() {}, setHashActiveIndex() {},
      onSteer() {}, onFollowUp() {},
      sendQueued() {}, handleSend() {},
      applySlashCommand() {},
      isExactSlashCommand() { return false; }, value: "@file",
      setSlashMenuOpen() {}, setAtMenuOpen() {},
      applyAtCompletion() {},
      applyHistoryInput() {},
      cycleListIndex,
      setAtActiveIndex(update) {
        next = typeof update === "function" ? update(atActiveIndex) : update;
      },
    });
    handler({
      key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false, keyCode: 0 },
      preventDefault() {},
    });
    return next;
  }

  assert.equal(move("ArrowDown", 0, 3), 1);
  assert.equal(move("ArrowDown", 2, 3), 0);
  assert.equal(move("ArrowUp", 0, 3), 2);
  assert.equal(move("ArrowUp", 1, 3), 0);
  assert.equal(move("ArrowDown", 0, 1), 0);
  assert.equal(move("ArrowDown", 0, 0), 0);
});

test("cycleListIndex wraps in both directions", () => {
  assert.equal(cycleListIndex(0, 3, 1), 1);
  assert.equal(cycleListIndex(2, 3, 1), 0);
  assert.equal(cycleListIndex(0, 3, -1), 2);
  assert.equal(cycleListIndex(1, 3, -1), 0);
  assert.equal(cycleListIndex(0, 1, 1), 0);
  assert.equal(cycleListIndex(4, 0, 1), 0);
  assert.equal(cycleListIndex(-1, 4, 1), 0);
});

test("follow-up button renders with the fork hover-tooltip wrapper", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, onFollowUp() {}, isStreaming: true,
    })),
  );

  // Our follow-up button uses StreamingActionButton (bg/border/fg wrapper + hover popup hint);
  // the shortcut semantics are "Enter queues, pressing again upgrades to steer" rather than the
  // upstream Alt+Enter, hence no keyboard-shortcut title.
  assert.doesNotMatch(html, /aria-keyshortcuts/);
  assert.match(html, /follow-up/i);
});

test("while an extension's question waits beside a run, the composer says so and its queue buttons wait", () => {
  const render = (awaitsAnswer) => renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, isStreaming: true, extensionUiWaiting: true, awaitsAnswer,
    })),
  );
  const queueButtons = (html) => [...html.matchAll(/<button [^>]*aria-label="(?:Steer|Follow-up)"[^>]*>/g)].map((match) => match[0]);

  const waiting = render(true);
  assert.match(waiting, /placeholder="Waiting for your answer above…"/);
  assert.equal(queueButtons(waiting).length, 2);
  for (const button of queueButtons(waiting)) {
    assert.match(button, /\bdisabled=""/);
  }

  // A panel a command opened is there too, but asks nothing. (In this fork SSR has no
  // draft text, so an empty running composer disables the queue buttons either way; the
  // holdsMessages wiring itself is pinned in the source below.)
  const running = render(false);
  assert.match(running, /placeholder="Steer now \/ queue follow-up\.\.\."/);
  assert.equal(queueButtons(running).length, 2);
  const chatInput = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  assert.match(chatInput, /hint=\{holdsMessages \? t\("chat\.waitingForAnswer"\)/);
  assert.match(chatInput, /disabled=\{holdsMessages \|\| \(!canQueueStreamingMessage && !canSteerFromQueue\)\}/);
  assert.match(chatInput, /disabled=\{holdsMessages \|\| !canQueueStreamingMessage\}/);
});

test("scrolls a long queue inside its own box, under the count and Recall (#1428)", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, onRecallQueue() {}, isStreaming: true,
      queuedMessages: { steering: Array.from({ length: 19 }, (_, i) => `steer-${i}`), followUp: ["follow-up-0"] },
    })),
  );
  const rows = html.match(/<div style="max-height:min\(180px[^"]*overflow-y:auto[^"]*">(.*)$/s);
  assert.ok(rows, "queued rows sit in a capped scroll box");
  // 合并适配：fork 的 Recall 按钮 title 是完整描述文案（i18n chat.recallTitle）。
  assert.match(html.slice(0, rows.index), /Queued · 20<\/span>.*<button/s);
  assert.deepEqual([...rows[1].matchAll(/<div title="([^"]+)"/g)].map((match) => match[1]),
    [...Array.from({ length: 19 }, (_, i) => `steer-${i}`), "follow-up-0"]);
});

test("recalling one queued entry puts its images back into the composer", async () => {
  let attached = [{ data: "OLD", mimeType: "image/png", previewUrl: "data:image/png;base64,OLD" }];
  const attachedImagesRef = { current: attached };
  const recalledRef = { current: null };
  const doRecallOne = chatInputCallback("doRecallOne", {
    onRecallOne: async () => ({ text: "看图", images: [{ data: "QUJD", mimeType: "image/jpeg" }] }),
    recalledRef,
    setRecalledVisible() {},
    textareaRef: { current: null },
    value: "",
    setValue() {},
    setAtQuery() {},
    requestAnimationFrame() {},
    getQueuePanelController: () => undefined,
    draftImagesToAttachedImages: (images) => (images ?? []).map((im) => ({ ...im, previewUrl: `data:${im.mimeType};base64,${im.data}` })),
    MAX_ATTACHED_IMAGES: 10,
    revokeImagePreview() {},
    attachedImagesRef,
    setAttachedImages(fn) { attached = fn(attached); attachedImagesRef.current = attached; },
  });
  assert.equal(await doRecallOne("followUp", 0), "看图");
  // Appended to whatever the box already held, like the recall-all path.
  // (JSON round-trip: the sandbox's objects live in another realm.)
  assert.deepEqual(JSON.parse(JSON.stringify(attached.map(({ data, mimeType }) => ({ data, mimeType })))), [
    { data: "OLD", mimeType: "image/png" },
    { data: "QUJD", mimeType: "image/jpeg" },
  ]);
  assert.equal(recalledRef.current.text, "看图");
  assert.equal(recalledRef.current.images, undefined, "images now live in the composer, not the requeue fallback");
});

test("the composer stays editable while compacting and says messages queue", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, isCompacting: true,
    })),
  );

  assert.doesNotMatch(html, /<textarea[^>]*\bdisabled\b/);
  assert.match(html, /placeholder="Compacting… messages queue until it finishes"/);
});

// Upstream v0.21.0 chat bidi, absorbed into the merged composer: the draft
// textarea takes its text's direction.
test("the draft takes its text's direction", () => {
  // `dir="auto"`: a Persian or Arabic draft aligns and punctuates from the right,
  // an English one as before.
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {},
    })),
  );

  assert.match(html, /<textarea[^>]*\bdir="auto"/);
});

test("the composer textarea hides horizontal overflow so Safari does not draw a horizontal scrollbar over the placeholder", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {},
    })),
  );

  const textareaTag = html.match(/<textarea\b[^>]*>/)?.[0] ?? "";
  assert.match(textareaTag, /overflow-x:hidden/);
  assert.match(textareaTag, /overflow-y:hidden/);
  assert.doesNotMatch(textareaTag, /overflow:auto/);
});

test("ignores a pointer click that reaches Stop's slot just as the run ends", () => {
  assert.equal(isRunEndStrayClick(1, 0), true);
  assert.equal(isRunEndStrayClick(2, RUN_END_CLICK_GUARD_MS - 1), true);
  assert.equal(isRunEndStrayClick(1, RUN_END_CLICK_GUARD_MS), false);
  assert.equal(isRunEndStrayClick(1, Number.POSITIVE_INFINITY), false, "no run has ended yet");
  assert.equal(isRunEndStrayClick(0, 0), false, "Enter/Space on a focused button is never a stray click");
  assert.ok(RUN_END_CLICK_GUARD_MS <= 700, "a deliberate click after a run must not wait noticeably");

  // Stop and Compact share the spot left of the sound toggle, so a double click on Stop
  // put its second click on Compact once the run ended (#1131).
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  assert.match(source, /useLayoutEffect\(\(\) => \{\s*if \(!isStreaming\) return;\s*return \(\) => \{ runEndedAtRef\.current = performance\.now\(\); \};\s*\}, \[isStreaming\]\);/);
  // 合并适配：Compact 按钮为三态单行（compacting→中止 / queued→取消 / idle→压缩），
  // isCompacting 分支在 handler 内部（语义同上游：isCompacting 时点击=中止压缩）。
  assert.match(source, /onClick=\{\(e\) => \{\s*if \(isCompacting\) onAbortCompaction\?\.\(\);/);
  assert.match(source, /if \(!isStrayClick\(e\)\) onCompact\(\);/);
  assert.match(source, /onClick=\{\(e\) => \{ if \(!isStreaming && !isStrayClick\(e\)\) setToolDropdownOpen\(\(v\) => !v\); \}\}/);
  assert.match(source, /onClick=\{onAbort\}/, "Stop itself is never delayed");
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelErrorBanner, {
        error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(
    renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ModelErrorBanner, { error: null })),
    ),
    "",
  );
});

test("renders enabledModels scope warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelScopeWarningBanner, {
        warnings: ['No models match pattern "ghost-gateway/*"'],
      }),
    ),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(
    renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ModelScopeWarningBanner, { warnings: [] })),
    ),
    "",
  );
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        modelError: "Invalid models.json schema",
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("renders the read-only tool preset as the active selection", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onToolPresetChange() {},
        isStreaming: false,
        toolPreset: "read-only",
      }),
    ),
  );

  assert.match(html, /title="Change tool preset: read-only"/);
  assert.match(html, />read-only<\/span>/);
});

test("renders the empty tool preset as Chat only", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onToolPresetChange() {},
        isStreaming: false,
        toolPreset: "none",
      }),
    ),
  );

  assert.match(html, /title="Change tool preset: Chat only"/);
  assert.match(html, />Chat only<\/span>/);
});

test("renders the compact composer with the standard Send button and no session controls", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        compact: true,
      }),
    ),
  );

  assert.match(html, /<textarea/);
  assert.match(html, />Send<\/button>/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /type="file"|Attach files|Change tool preset/);
});

test("the attach button takes any file when the chat handles them, and images only otherwise (#1101)", () => {
  const render = (props) => renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {}, isStreaming: false, ...props,
    })),
  );
  const fileInput = (html) => html.match(/<input[^>]*type="file"[^>]*>/)?.[0] ?? "";

  const html = render({ onAttachFiles() {} });
  // 合并适配：本地同能力按钮的文案为 "Attach file (PDF/documents — backend sessions)"
  // （任意文件、多文件、无 accept 限制——#1101 意图一致）。
  assert.match(html, /title="Attach file \(PDF\/documents[^"]*"/);
  assert.match(fileInput(html), /multiple=""/);
  assert.match(fileInput(html), /multiple=""/);
  // No accept list and no capture: phones offer files, the photo library and the camera.
  assert.doesNotMatch(fileInput(html), /accept=|capture=/);

  assert.match(fileInput(render({})), /accept="image\/\*"/);
});

test("picked files go to the chat's attach handler, or attach as images without one (#1101)", () => {
  const photo = new File(["x"], "photo.png", { type: "image/png" });
  const report = new File(["x"], "report.pdf", { type: "application/pdf" });
  const pick = (context) => {
    const calls = { attached: [], images: [] };
    const target = { files: [photo, report], value: "C:\\fakepath\\photo.png" };
    // Merged ChatInput's handleFilePick is exactly this call (upstream #1921):
    // the pick plumbing moved to lib/composer-images.ts, the image pipeline stays fork-internal.
    const { onAttachFiles } = context(calls);
    attachPickedFiles(target, onAttachFiles, (files) => calls.images.push([...files]));
    return { ...calls, value: target.value };
  };

  assert.deepEqual(
    pick((calls) => ({ onAttachFiles: (files) => calls.attached.push([...files]) })),
    { attached: [[photo, report]], images: [], value: "" },
  );
  assert.deepEqual(pick(() => ({ onAttachFiles: undefined })), { attached: [], images: [[photo, report]], value: "" });
});

test("shows and locks the optimistic model while a switch is pending", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        model: { provider: "deepseek", modelId: "deepseek-v4-flash" },
        modelList: [{ provider: "deepseek", id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
        modelSwitching: true,
      }),
    ),
  );

  // Upstream ModelSelector: shows busy copy while switching (i18n consolidation to follow)
  assert.match(html, /title="Switching model"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, />DeepSeek V4 Flash</);
  assert.match(html, /class="animate-spin motion-reduce:animate-none"/);
});

;

test("renders the shared field model selector as a disabled gray control", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ModelSelector, {
        options: [{ provider: "openai", modelId: "gpt-5.6-sol", name: "GPT-5.6 Sol" }],
        value: null,
        onChange() {},
        onClear() {},
        emptyLabel: "Parent default",
        ariaLabel: "Model override",
        disabled: true,
        variant: "field",
      }),
    ),
  );

  assert.match(html, /aria-label="Model override"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /background:var\(--bg-panel\)/);
  assert.match(html, />Parent default</);
});

test("caps an upward menu to the visible space above its anchor", () => {
  assert.equal(getUpwardMenuMaxHeight(343, 36), 299);
  assert.equal(getUpwardMenuMaxHeight(40, 36), 0);
  // Composer sitting under a 36px top bar with only ~160px of air: a 400px
  // file list would paint through the bar and hide the leading matches.
  assert.equal(getUpwardMenuMaxHeight(200, 36), 156);
  assert.ok(getUpwardMenuMaxHeight(200, 36) < 400);
});

test("file mention menu applies the measured upward height cap", () => {
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  // Fused guard: fork's at-menu block + upstream's #1678 extension-dialog hide.
  const start = source.indexOf("{atMenuOpen && atQuery !== null && !extensionUiOpen && (() => {");
  assert.notEqual(start, -1);
  const block = source.slice(start, start + 4000);
  assert.match(block, /ref=\{atMenuRef\}/);
  assert.match(block, /min\(48vh, 400px, \$\{atMenuMaxHeight\}px\)/);
  assert.match(block, /flexDirection: "column"/);
  assert.match(block, /minHeight: 0/);
  assert.equal(block.includes("maxHeight: \"min(48vh, 400px)\""), false);
});

test("file mention menu remeasures when its layout container shifts the anchor", () => {
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  const start = source.indexOf("function subscribeUpwardMenuMaxHeight");
  assert.notEqual(start, -1);
  const block = source.slice(start, start + 1800);
  assert.match(block, /const layoutContainer = parent\?\.parentElement;/);
  assert.match(block, /anchorObserver\?\.observe\(layoutContainer\)/);
});

test("reads attached images unchanged, leaving resizing to pi", async () => {
  const originals = {
    FileReader: globalThis.FileReader,
    createImageBitmap: globalThis.createImageBitmap,
  };
  let bitmapCalls = 0;
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = "data:image/png;base64,ORIGINAL";
      this.onload();
    }
  };
  globalThis.createImageBitmap = async () => {
    bitmapCalls += 1;
    return { width: 6000, height: 4000, close() {} };
  };

  try {
    assert.deepEqual(await readImageFile({ size: 8 * 1024 * 1024, type: "image/png" }, "image/png"), {
      data: "ORIGINAL",
      mimeType: "image/png",
    });
    assert.equal(bitmapCalls, 0);
  } finally {
    globalThis.FileReader = originals.FileReader;
    globalThis.createImageBitmap = originals.createImageBitmap;
  }
});

test("recognizes exact slash commands for one-Enter submission", () => {
  const builtin = { name: "copy", description: "", source: "builtin" };
  assert.equal(isExactSlashCommand("/copy", builtin), true);
  assert.equal(isExactSlashCommand("  /copy  ", builtin), true);
  assert.equal(isExactSlashCommand("/co", builtin), false);
  assert.equal(isExactSlashCommand("/copy extra", builtin), false);
  assert.equal(isExactSlashCommand("/copy", { ...builtin, source: "extension" }), false);
});

test("clears a completed built-in only while its submitted input is unchanged", () => {
  assert.equal(canClearBuiltinCommandInput("/copy", 0, "/copy"), true);
  assert.equal(canClearBuiltinCommandInput("new follow-up", 0, "/copy"), false);
  assert.equal(canClearBuiltinCommandInput("/copy", 1, "/copy"), false);
});

test("locks built-in command submission until it settles", async () => {
  const sourceText = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  const source = ts.createSourceFile("ChatInput.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "runBuiltinCommand") {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findCallback);
  }
  const callback = new Script(ts.transpileModule(findCallback(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext({
    attachedImages: [],
    attachedImagesRef: { current: [] },
    builtinCommandPendingRef: { current: false },
    builtinCommandFocusRef: { current: null },
    textareaRef: { current: null },
    document: { activeElement: {} },
    canClearBuiltinCommandInput,
    clearInput() {},
    onBuiltinCommand: async () => new Promise((resolve) => { callback.resolve = resolve; }),
    setBuiltinCommandPending(value) { callback.pendingStates.push(value); },
    valueRef: { current: "/reload" },
    draftKeyRef: { current: "session-a" },
    holdStoredDraft(key) {
      callback.holds.push(key);
      return () => callback.holds.push(`released ${key}`);
    },
  });
  callback.pendingStates = [];
  callback.holds = [];

  const first = callback("/reload");
  assert.deepEqual(callback.pendingStates, [true]);
  assert.equal(await callback("/reload"), true);
  assert.deepEqual(callback.pendingStates, [true]);
  assert.deepEqual(callback.holds, ["session-a"], "a second press takes no second hold");
  callback.resolve({ handled: true });
  assert.equal(await first, true);
  assert.deepEqual(callback.pendingStates, [true, false]);
  assert.deepEqual(callback.holds, ["session-a", "released session-a"]);
  assert.match(sourceText, /<fieldset\s+disabled=\{builtinCommandPending\}\s+aria-busy=\{builtinCommandPending\}/);
});

test("keeps only read-only built-ins available while a run is active", () => {
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/copy"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/session"), true);
  // /side forks the session at file level, so a side question during a long
  // parent run is the primary use case (ADR 0007).
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/side"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/side why did the test fail?"), true);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/compact"), false);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/auto-compact"), false);
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/reload"), false);
});

test("a bare /mcp reaches the built-in handler while a run is active", () => {
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp"), true);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/copy"), true);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/compact"), false);
  // Subcommands act on the session's connections and are queued like any message.
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp login docs"), false);
  assert.equal(offersBuiltinSlashCommandWhileStreaming("/mcp:1"), false);
  // The built-in list itself is unchanged: /mcp is not one of the composer's built-ins.
  assert.equal(canRunBuiltinSlashCommandWhileStreaming("/mcp"), false);
});

test("Enter on pi's built-in /mcp submits it at once; other extension commands still complete first", () => {
  const builtinMcp = { name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp", source: "builtin", scope: "temporary", origin: "top-level" } };
  const otherMcp = { ...builtinMcp, sourceInfo: { ...builtinMcp.sourceInfo, path: "/ext/mcp.ts" } };
  const copy = { name: "copy", description: "", source: "builtin", availableWhileStreaming: true };
  const compact = { name: "compact", description: "", source: "builtin" };

  assert.equal(submitsSlashCommandOnEnter("/mcp", builtinMcp, false), true);
  assert.equal(submitsSlashCommandOnEnter("/mcp", builtinMcp, true), true);
  assert.equal(submitsSlashCommandOnEnter("/mc", builtinMcp, false), false);
  assert.equal(submitsSlashCommandOnEnter("/mcp", otherMcp, false), false);
  assert.equal(submitsSlashCommandOnEnter("/deploy", { ...otherMcp, name: "deploy" }, false), false);
  // The composer's built-ins keep their rule: typed in full, and while streaming only those allowed then.
  assert.equal(submitsSlashCommandOnEnter("/copy", copy, true), true);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, false), true);
  assert.equal(submitsSlashCommandOnEnter("/compact", compact, true), false);
  assert.equal(submitsSlashCommandOnEnter("/co", copy, false), false);

  const sourceText = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  assert.match(sourceText, /if \(sendShortcut && submitsSlashCommandOnEnter\(value, selectedCommand, isStreaming\)\) \{/);
});

function chatInputCallback(name, context) {
  const sourceText = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  const source = ts.createSourceFile("ChatInput.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findCallback);
  }
  return new Script(ts.transpileModule(findCallback(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext({
    // [fork] the composer bus gate runs first; these checks drive the send paths
    // after it, so it lets every submission through.
    runComposerGate: async (text) => ({ text, cancel: false }),
    holdsMessages: false,
    valueRef: { current: typeof context?.value === "string" ? context.value : "" },
    attachedImagesRef: { current: Array.isArray(context?.attachedImages) ? context.attachedImages : [] },
    submitGateRef: { current: false },
    ...context,
  });
}

test("while a run streams, a bare /mcp opens Settings or is queued as before", async () => {
  const run = async (value, handled, { mode = "steer", images = [] } = {}) => {
    const calls = { builtin: [], prompts: [], steered: [], steered: [], cleared: 0 };
    const sendQueued = chatInputCallback("sendQueued", {
      value,
      recalledRef: { current: null },
      setRecalledVisible() {},
      applyChatHooks: (text) => text, runComposerSubmit: (msg) => ({ text: msg, images: [] }),
      attachedFiles: [], setAttachedFiles() {},
      attachedImages: images,
      onAudioUnlock() {},
      clearInput() { calls.cleared += 1; },
      onBuiltinCommand: async () => ({ handled }),
      canRunBuiltinSlashCommandWhileStreaming,
      isBareMcpCommand,
      runBuiltinCommand: async (message) => { calls.builtin.push(message); return handled; },
      onPromptWithStreamingBehavior: (message, behavior, attached) => calls.prompts.push([message, behavior, attached?.length ?? 0]),
      onSteer: (message) => calls.steered.push(message),
      onFollowUp: (message) => calls.steered.push(message),
    });
    sendQueued(mode);
    await new Promise((resolve) => setImmediate(resolve));
    return calls;
  };

  // Owned: Settings opened, nothing queued, the handler clears the input itself.
  assert.deepEqual(await run("/mcp", true), { builtin: ["/mcp"], prompts: [], steered: [], cleared: 0 });
  // Another extension's /mcp: queued exactly as before.
  assert.deepEqual(await run("/mcp", false), { builtin: ["/mcp"], prompts: [["/mcp", "steer", 0]], steered: [], cleared: 1 });
  assert.deepEqual(await run("/mcp", false, { mode: "followup" }), { builtin: ["/mcp"], prompts: [["/mcp", "followUp", 0]], steered: [], cleared: 1 });
  // Subcommands and a /mcp with images never reach the handler.
  assert.deepEqual(await run("/mcp login docs", true), { builtin: [], prompts: [["/mcp login docs", "steer", 0]], steered: [], cleared: 1 });
  assert.deepEqual(await run("/mcp", true, { images: [{}] }), { builtin: [], prompts: [["/mcp", "steer", 1]], steered: [], cleared: 1 });
  // The composer's own built-ins are unchanged.
  assert.deepEqual(await run("/copy", true), { builtin: ["/copy"], prompts: [], steered: [], cleared: 0 });
});

test("while an extension's question waits beside a run, no message is queued and the draft stays", async () => {
  // Typed as the answer, it reached the agent as another message.
  const run = async (value, { mode = "steer", images = [], handled = false } = {}) => {
    const calls = [];
    const sendQueued = chatInputCallback("sendQueued", {
      holdsMessages: true,
      value,
      recalledRef: { current: null },
      setRecalledVisible() {},
      applyChatHooks: (text) => text,
      runComposerSubmit: (msg) => ({ text: msg, images: [] }),
      attachedFiles: [], setAttachedFiles() {},
      attachedImages: images,
      onAudioUnlock() {},
      clearInput: () => calls.push("cleared"),
      onBuiltinCommand: async () => ({ handled }),
      canRunBuiltinSlashCommandWhileStreaming,
      isBareMcpCommand,
      runBuiltinCommand: async (message) => { calls.push(`ran ${message}`); return handled; },
      handleSend: async () => calls.push("sent"),
      onPromptWithStreamingBehavior: () => calls.push("queued"),
      onSteer: () => calls.push("queued"),
      onFollowUp: () => calls.push("queued"),
    });
    sendQueued(mode);
    await new Promise((resolve) => setImmediate(resolve));
    return calls;
  };
  assert.deepEqual(await run("staging first please"), []);
  assert.deepEqual(await run("staging first please", { mode: "followup" }), []);
  assert.deepEqual(await run("like this", { images: [{}] }), []);
  assert.deepEqual(await run("/skill:docx draft it"), []);
  assert.deepEqual(await run("/mcp"), ["ran /mcp"]);
  // A shell command and the composer's own commands are no message to the agent.
  assert.deepEqual(await run("!git log -1"), ["sent"]);
  assert.deepEqual(await run("/copy", { handled: true }), ["ran /copy"]);
});

test("handleSend lets a handled /mcp through while streaming and sends an unowned one when idle", async () => {
  const run = async (value, { isStreaming, handled }) => {
    const calls = { builtin: [], sent: [] };
    const handleSend = chatInputCallback("handleSend", {
      value,
      recalledRef: { current: null }, setRecalledVisible() {},
      applyChatHooks: (submitted) => (submitted && typeof submitted === "object" ? submitted.text : submitted),
      chatHooksRef: { current: [] },
      runComposerSubmit: (msg) => ({ text: msg, images: [] }),
      onQueueFollowUp() {}, onQueueSteerSend() {},
      attachedImages: [], attachedFiles: [], setAttachedFiles() {},
      onAudioUnlock() {},
      isStreaming,
      offersBuiltinSlashCommandWhileStreaming,
      runBuiltinCommand: async (message) => { calls.builtin.push(message); return handled; },
      clearInput() {},
      onSend: (message) => calls.sent.push(message),
    });
    await handleSend();
    return calls;
  };
  assert.deepEqual(await run("/mcp", { isStreaming: true, handled: true }), { builtin: ["/mcp"], sent: [] });
  assert.deepEqual(await run("/mcp", { isStreaming: false, handled: true }), { builtin: ["/mcp"], sent: [] });
  assert.deepEqual(await run("/mcp", { isStreaming: false, handled: false }), { builtin: ["/mcp"], sent: ["/mcp"] });
  // Streaming without steer handlers keeps any other message in the composer, as before.
  assert.deepEqual(await run("/mcp login", { isStreaming: true, handled: false }), { builtin: [], sent: [] });
});

test("a repeated Enter while the pre-send gate waits queues one follow-up, not 2-3", async () => {
  const gate = Promise.withResolvers();
  const calls = { queued: [], cleared: 0 };
  const valueRef = { current: "continue the audit" };
  const sendQueued = chatInputCallback("sendQueued", {
    valueRef,
    attachedImagesRef: { current: [] },
    submitGateRef: { current: false },
    recalledRef: { current: null },
    setRecalledVisible() {},
    onBuiltinCommand: undefined,
    applyChatHooks: (text) => text,
    attachedFiles: [], setAttachedFiles() {},
    attachedImages: [],
    onAudioUnlock() {},
    runComposerGate: () => gate.promise,
    clearInput() { calls.cleared += 1; valueRef.current = ""; },
    runBuiltinCommand: async () => false,
    onFollowUp: (message) => calls.queued.push(message),
    onSteer: (message) => calls.queued.push(message),
  });
  sendQueued("followup");
  sendQueued("followup"); // system busy: same draft still on screen, key pressed again
  sendQueued("followup");
  gate.resolve({ text: "continue the audit", cancel: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.queued, ["continue the audit"]);
  assert.equal(calls.cleared, 1);
});

test("a stale render closure cannot queue an already-consumed draft again", async () => {
  const calls = [];
  const sendQueued = chatInputCallback("sendQueued", {
    // React has not committed the clear yet: the closure still holds the sent text,
    // while the live draft was cleared synchronously by the first send.
    value: "queued once",
    valueRef: { current: "" },
    attachedImagesRef: { current: [] },
    submitGateRef: { current: false },
    recalledRef: { current: null },
    setRecalledVisible() {},
    onBuiltinCommand: undefined,
    applyChatHooks: (text) => text,
    attachedFiles: [], setAttachedFiles() {},
    attachedImages: [],
    onAudioUnlock() {},
    clearInput() { calls.push("cleared"); },
    runBuiltinCommand: async () => false,
    onFollowUp: (message) => calls.push(message),
    onSteer: (message) => calls.push(message),
  });
  sendQueued("followup");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test("a repeated Enter while handleSend's gate waits sends once", async () => {
  const gate = Promise.withResolvers();
  const calls = { sent: [] };
  const valueRef = { current: "one prompt" };
  const handleSend = chatInputCallback("handleSend", {
    valueRef,
    attachedImagesRef: { current: [] },
    submitGateRef: { current: false },
    recalledRef: { current: null }, setRecalledVisible() {},
    chatHooksRef: { current: [] },
    applyChatHooks: (submitted) => (submitted && typeof submitted === "object" ? submitted.text : submitted),
    runComposerSubmit: (msg) => ({ text: msg, images: [] }),
    attachedImages: [], attachedFiles: [], setAttachedFiles() {},
    onAudioUnlock() {},
    isStreaming: false,
    offersBuiltinSlashCommandWhileStreaming,
    runBuiltinCommand: async () => false,
    runComposerGate: () => gate.promise,
    clearInput() { valueRef.current = ""; },
    onSend: (message) => calls.sent.push(message),
  });
  const first = handleSend();
  const second = handleSend();
  gate.resolve({ text: "one prompt", cancel: false });
  await Promise.all([first, second]);
  assert.deepEqual(calls.sent, ["one prompt"]);
});

test("handleSend ignores a stale closure once its draft was consumed", async () => {
  const calls = [];
  const handleSend = chatInputCallback("handleSend", {
    value: "already sent",
    valueRef: { current: "" },
    attachedImagesRef: { current: [] },
    submitGateRef: { current: false },
    recalledRef: { current: null }, setRecalledVisible() {},
    chatHooksRef: { current: [] },
    applyChatHooks: (submitted) => (submitted && typeof submitted === "object" ? submitted.text : submitted),
    runComposerSubmit: (msg) => ({ text: msg, images: [] }),
    attachedImages: [], attachedFiles: [], setAttachedFiles() {},
    onAudioUnlock() {},
    isStreaming: false,
    offersBuiltinSlashCommandWhileStreaming,
    runBuiltinCommand: async () => false,
    clearInput() {},
    onSend: (message) => calls.push(message),
  });
  await handleSend();
  assert.deepEqual(calls, []);
});

test("restores text and base64 images when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "Review this image @src/example.ts " },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
    ],
  };

  assert.equal(getUserMessageText(message), "Review this image @src/example.ts ");
  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/png" },
  ]);
});

test("restores legacy flat image entries when editing a user message", () => {
  const message = {
    role: "user",
    content: [
      { type: "image", data: "AQID", mimeType: "image/jpeg" },
    ],
  };

  assert.deepEqual(getUserMessageDraftImages(message), [
    { data: "AQID", mimeType: "image/jpeg" },
  ]);
});

test("does not restore a historical message over a pending image attachment", () => {
  assert.equal(canRestoreUserMessage("", 0, 0), true);
  assert.equal(canRestoreUserMessage("", 1, 0), false);
  assert.equal(canRestoreUserMessage("", 0, 1), false);
  assert.equal(canRestoreUserMessage("draft", 0, 0), false);
});

test("restores a cleared submission using the queued React state", () => {
  let value = "failed submission";
  const updates = [
    () => "",
    (current) => mergeText("failed submission", current),
  ];

  for (const update of updates) value = update(value);

  assert.equal(value, "failed submission");
  assert.equal(
    mergeText("failed submission", "new draft"),
    "failed submission\n\nnew draft",
  );
  assert.equal(
    mergeText("failed submission", "failed submission"),
    "failed submission\n\nfailed submission",
  );
});

test("keeps a failed first submission recoverable across a composer remount", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeSubmission(
    "failed submission",
    [image],
    "",
    [],
  );

  assert.deepEqual(restored, {
    value: "failed submission",
    images: [image],
  });
  assert.deepEqual(
    mergeSubmission("failed submission", [image], "new draft", []),
    {
      value: "failed submission\n\nnew draft",
      images: [image],
    },
  );
});

test("preserves duplicate image attachments when restoring a submission", () => {
  const image = { data: "AQID", mimeType: "image/png" };
  const restored = mergeSubmission("", [image, image], "", [image]);

  assert.deepEqual(restored.images, [image, image, image]);
});

// ── ↑/↓ queue navigation targets (flattened [steering…, followUp…], same order as the panel display) ──

test("queue nav: empty-input Up picks the last followUp entry", () => {
  // followUp first: take the last followUp entry
  assert.deepEqual(
    adjacentQueueTarget("followUp", 0, 0, 0, -1), null,
  );
  assert.deepEqual(
    adjacentQueueTarget("followUp", 2, 0, 3, -1),
    { kind: "followUp", index: 1 },
  );
});

test("queue nav: flattened order is steering first then followUp", () => {
  // steering=[S0], followUp=[F0,F1,F2] → flat [S0,F0,F1,F2]
  // from F0 (flat 1) Up → S0; from S0 (flat 0) Down → F0
  assert.deepEqual(
    adjacentQueueTarget("followUp", 0, 1, 3, -1),
    { kind: "steer", index: 0 },
  );
  assert.deepEqual(
    adjacentQueueTarget("steer", 0, 1, 3, 1),
    { kind: "followUp", index: 0 },
  );
});

test("queue nav: boundaries keep the current edit in place", () => {
  // at the top (first entry ↑) / bottom (last entry ↓) → null (no move)
  assert.deepEqual(adjacentQueueTarget("steer", 0, 2, 1, -1), null);
  assert.deepEqual(adjacentQueueTarget("followUp", 2, 1, 3, 1), null);
  assert.deepEqual(adjacentQueueTarget("followUp", 0, 0, 0, 1), null);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});

test("a compact error can be dismissed when the composer is given a handler", () => {
  const render = (props) => renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: "Nothing to compact (session too small)",
        ...props,
      }),
    ),
  );

  assert.match(render({ onDismissCompactError() {} }), /aria-label="Dismiss compaction error"/);
  assert.doesNotMatch(render({}), /Dismiss compaction error/);
});

test("modelSupportsImageInput warns only when modality info is known and lacks image", () => {
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "ollama", input: ["text"] },
    { id: "vision", name: "Vision", provider: "anthropic", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom", input: undefined },
  ];

  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, modelList), false);
  assert.equal(modelSupportsImageInput({ provider: "anthropic", modelId: "vision" }, modelList), true);
  // Unknown modality info never blocks the user.
  assert.equal(modelSupportsImageInput({ provider: "custom", modelId: "unknown" }, modelList), true);
  // Model missing from the list is treated as unknown.
  assert.equal(modelSupportsImageInput({ provider: "x", modelId: "missing" }, modelList), true);
  assert.equal(modelSupportsImageInput(null, modelList), true);
  assert.equal(modelSupportsImageInput({ provider: "ollama", modelId: "text-only" }, undefined), true);
});

test("renders image warnings for known text-only defaults without an explicit model selection", { skip: "depends on lib/draft-store.ts — this fork moved it out to the draft-keeper extension (composer contract P2); until contract injection is restored there is no way to drive the draft image-attach path. The intent is pinned jointly by the [fork] render-condition test below and the modelSupportsImageInput pure-function test above" }, () => {
  const draftKey = "new:/tmp/image-warning-default";
  const modelList = [
    { id: "text-only", name: "Text Only", provider: "custom", input: ["text"] },
    { id: "vision", name: "Vision", provider: "custom", input: ["text", "image"] },
    { id: "unknown", name: "Unknown", provider: "custom" },
  ];
  setDraft(draftKey, {
    value: "Describe this image",
    images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
  });

  try {
    for (const [modelId, warningExpected] of [["text-only", true], ["vision", false], ["unknown", false], [null, false]]) {
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(ChatInput, {
            onSend() {},
            onAbort() {},
            isStreaming: false,
            isAutoModelSelection: true,
            model: modelId ? { provider: "custom", modelId } : null,
            modelList,
            draftKey,
          }),
        ),
      );

      assert.match(html, /<img/);
      assert.equal(html.includes("Images may not be sent"), warningExpected, `default model: ${modelId}`);
      if (warningExpected) {
        assert.match(html, /The selected model \(Text Only\) does not support image input/);
        assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
      }
    }
  } finally {
    clearDraft(draftKey);
  }
});

test("[fork] image-warning render-condition pin: attachedImages>0 and the model is confirmed to lack image support and not manually dismissed (equivalent coverage after the draft pipeline was moved out)", () => {
  // The upstream case drives end-to-end rendering via draft-store; in this fork the image source
  // is contract injection from the draft-keeper extension (attachedImages props), so this pins
  // the render decision itself to guard against render-logic regressions until the contract is
  // restored.
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  assert.match(source, /const showImageUnsupportedWarning = \(\n[\s\S]{0,160}?attachedImages\.length > 0[\s\S]{0,160}?!modelSupportsImageInput\(model, modelList\)[\s\S]{0,160}?!imageWarningDismissed/);
  // Reset when images are re-attached in the same session after a manual dismiss (don't swallow later warnings)
  assert.match(source, /if \(attachedImages\.length === 0\) setImageWarningDismissed\(false\);/);
});

// ── context-meter extension seam (see its extension plan doc, §4) ──

test("context-meter extension seam: buildExtContextSnapshot maps contextUsage and passes null through", () => {
  const urgency = { level: "warn", color: "rgba(234,179,8,0.95)", bg: "rgba(234,179,8,0.1)", border: "rgba(234,179,8,0.4)" };
  assert.deepEqual(
    buildExtContextSnapshot({ percent: 72.4, contextWindow: 200000, tokens: 144800 }, urgency),
    { percent: 72.4, contextWindow: 200000, tokens: 144800, urgency },
  );
  // null/undefined pass through as null (extension gray state); missing fields fall back to null without throwing
  assert.equal(buildExtContextSnapshot(null, urgency), null);
  assert.equal(buildExtContextSnapshot(undefined, urgency), null);
  assert.deepEqual(
    buildExtContextSnapshot({ percent: null, contextWindow: 200000, tokens: null }, urgency),
    { percent: null, contextWindow: 200000, tokens: null, urgency },
  );
});

test("context-meter extension seam: composerTools extra carries data-only context/compact; callbacks go through the composer service (slot-extra callback decoupling, 2026-09-16)", () => {
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  // The mobile model-info lead slot has exactly 2 render points (expanded input row + InfoSheet
  // model row), sharing the same memo extra
  assert.equal((source.match(/name="modelInfoLead"/g) || []).length, 2, "modelInfoLead should have exactly 2 render points");
  assert.equal((source.match(/extra=\{modelInfoLeadExtra\}/g) || []).length, 2, "both modelInfoLead points should share modelInfoLeadExtra (spelling drift has converged)");
  // The desktop compact-button lead slot has exactly 1 render point (moved here from the composerTools row end in v0.1.2)
  assert.equal((source.match(/name="compactLead"/g) || []).length, 1, "compactLead should have exactly 1 render point");
  // Callbacks are service-backed: the composer service registration + openSessionInfo (close the sheet first, then open the panel) must be in the service set
  assert.match(source, /registerExtClientService\(HOST_COMPOSER_SERVICE\.provider, HOST_COMPOSER_SERVICE\.name/);
  assert.match(source, /openSessionInfo: \(\) => \{ setInfoSheetOpen\(false\); onSessionStatsPanelOpen\?\.\(\); \}/);
  // composerTools (desktop) extra carries the three seam fields
  const composerIdx = source.indexOf('name="composerTools"');
  assert.ok(composerIdx > 0, "the composerTools slot exists");
  const extraStart = source.indexOf("extra={{", composerIdx);
  const extraEnd = source.indexOf("}} />", extraStart);
  const extraBlock = source.slice(extraStart, extraEnd);
  for (const key of ["context: extSeamContext", "compact: extSeamCompact"]) {
    assert.ok(extraBlock.includes(key), `composerTools extra is missing ${key}`);
  }
  assert.ok(!extraBlock.includes("openSessionInfo"), "composerTools extra must no longer contain openSessionInfo (moved to the service)");
  assert.ok(!extraBlock.includes("queueActions"), "composerTools extra must no longer contain queueActions (moved to the service)");
});

// ── Mobile new-session composer is never collapsed (2026-09 user decision: the welcome page has enough space, no need to collapse the input) ──
test("mobile new-session collapse fully disabled: foldDisabled derivation + initialization falls back to full + handle/gesture/cycle all guarded", () => {
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  // derivation: mobile with no session id (welcome page) → collapsing disabled; the render layer consistently uses effectiveBottomMode (always full)
  assert.match(source, /const foldDisabled = isMobile && sessionId == null;/);
  assert.match(source, /const effectiveBottomMode: BottomMode = foldDisabled \? "full" : bottomMode;/);
  // initialization: ignore persisted minimal/queueHidden; the welcome page mounts as full
  assert.match(source, /if \(isMobile && sessionId == null\) return "full";/);
  // all three entries (cycle/gesture/handle) are guarded so minimal is unreachable while foldDisabled
  assert.match(source, /const cycleBottomMode = useCallback\(\(dir: 1 \| -1 = 1, wrap = true\) => \{\n    if \(foldDisabled\) return;/);
  assert.match(source, /if \(foldDisabled\) \{\n      \/\/ Mobile new-session \(welcome page\): collapsing fully disabled, swipe gestures not registered/);
  assert.match(source, /isMobile && !foldDisabled && \(effectiveBottomMode !== "full"/);
  // All three bottomMode checks in the render layer go through effectiveBottomMode (minimal branch / queue panel / quote bar / desktop collapse bar)
  assert.doesNotMatch(source, /\{[a-zA-Z ]*bottomMode === "full" && <ExtSlot name="queuePanel"/);
  assert.match(source, /effectiveBottomMode === "minimal" \? \(/);
  assert.ok((source.match(/effectiveBottomMode/g) || []).length >= 7, "render and derivation should all go through effectiveBottomMode");
});

// ── Mobile collapse hint (2026-09 user decision: after collapsing, show a toast guiding a swipe-up to pull out + low-frequency handle pulsing) ──
test("mobile minimal collapse guidance: entering shows a swipe-up-to-pull-out toast (clickable to expand) + floating handle low-frequency pulse", () => {
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  // Every entry into minimal (on mobile) triggers the toast, auto-dismissed after 4s; cleanup cancels the timer
  assert.match(source, /if \(!isMobile \|\| effectiveBottomMode !== "minimal" \|\| prev === "minimal"\) return;/);
  assert.match(source, /setCollapseHintVisible\(true\);/);
  assert.match(source, /window\.setTimeout\(\(\) => setCollapseHintVisible\(false\), 4000\);/);
  // toast copy i18n key + click to expand
  assert.match(source, /chat\.collapsedPullUpHint/);
  assert.match(source, /onClick=\{\(\) => cycleBottomMode\(\)\}\n\s+title=\{t\("chat\.restoreBottom"\)\}/);
  // The pulse class only goes on the minimal floating handle itself (the toast doesn't pulse), with a reduced-motion fallback
  assert.match(source, /<div className="chat-collapse-handle-breathe">/);
  const css = readSourceSync(new URL("../app/globals.css", import.meta.url));
  assert.match(css, /@keyframes collapse-handle-breathe/);
  assert.match(css, /chat-collapse-handle-breathe \{\n\s+animation: collapse-handle-breathe 2\.4s ease-in-out infinite;/);
  assert.match(css, /\.chat-collapse-handle-breathe \{\n\s+animation: none !important;/);
});

// ── Mobile bottom-row overflow prevention (2026-09-14 user feedback: too many buttons to fit) ──
test("mobile bottom row pinned to both ends: the model fills the middle space (flex 1 1 0) and the right-side buttons are unaffected by model name length", () => {
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  // The model wrapper is the only flexible item: it takes all the middle space; name length only affects its own ellipsis truncation
  assert.match(source, /flex: "1 1 0", minWidth: 0, display: "flex"/);
  assert.doesNotMatch(source, /maxWidth: 150/, "the 150px cap would hand the middle space back to flexible gaps (the model no longer fills it)");
  assert.doesNotMatch(source, /isMobile && mobileExpanded && !compact && <span aria-hidden="true" style=\{\{ flex: 1 \}\} \/>/, "the flexible-gap span is retired (competing with the model flex would split the space in half)");
  // Ultra-narrow-screen fallback: the whole group can shrink; both mobile ModelSelectors hide the leading icon
  assert.match(source, /minWidth: 0, flexShrink: 1, flexGrow: \(isMobile && mobileExpanded\)/);
  const hideIconCount = (source.match(/\bhideIcon\b/g) || []).length;
  assert.ok(hideIconCount >= 2, `both mobile ModelSelectors need hideIcon (found ${hideIconCount})`);
});

test("only the chat composer offers saving a default model or reasoning level", () => {
  const chatInputSource = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  const thinkingMenuSource = readSourceSync(new URL("./ThinkingLevelMenu.tsx", import.meta.url));
  const agentsConfigSource = readSourceSync(new URL("./AgentsConfig.tsx", import.meta.url));
  // Every composer instance (desktop dropdown, mobile expanded row, mobile info sheet) offers the
  // default star: leaving it off a mobile instance silently drops the feature on small screens.
  const selectorCount = (chatInputSource.match(/<ModelSelector\b/g) || []).length;
  assert.equal(selectorCount, 3);
  assert.equal((chatInputSource.match(/\bdefaultValue=\{defaultModel\}/g) || []).length, selectorCount);
  assert.equal((chatInputSource.match(/\bonSetDefault=\{onSetDefaultModel\}/g) || []).length, selectorCount);
  // "auto" means "use the default", so it never gets a star of its own.
  // (The reasoning dropdown lives in ThinkingLevelMenu, shared with the draft pad.)
  assert.match(thinkingMenuSource, /star=\{onSetDefaultThinkingLevel && lvl !== "auto"/);
  // A subagent profile's model is not the default for new chats.
  assert.doesNotMatch(agentsConfigSource, /onSetDefault/);
});

test("selector rows keep the default star and the floating save button in one gutter", async () => {
  const { SelectorRow } = await jiti.import("./SelectorRow.tsx");
  const star = (isDefault) => ({ isDefault, saveLabel: "Save as default", defaultLabel: "Default", onSave: () => {} });
  const row = (props) => renderToStaticMarkup(React.createElement(SelectorRow, {
    active: false,
    onSelect: () => {},
    ...props,
  }, "Alpha"));

  const savable = row({ star: star(false) });
  assert.match(savable, /role="option"/);
  assert.match(savable, /aria-label="Save as default"/);
  // Hidden until hover or focus, but kept out of the row's text by the gutter.
  assert.match(savable, /opacity:0/);
  assert.match(savable, /tabindex="-1"/);
  assert.match(savable, /padding:7px 36px 7px 12px/);
  assert.doesNotMatch(savable, /aria-label="Default"/);

  // The default row shows a static marker in the same spot and no button.
  const saved = row({ star: star(true) });
  assert.match(saved, /role="img" aria-label="Default"/);
  assert.match(saved, /fill="currentColor"/);
  assert.doesNotMatch(saved, /Save as default/);

  const plain = row({});
  assert.doesNotMatch(plain, /Save as default|aria-label="Default"/);
  assert.match(plain, /padding:7px 12px/);
  // Rows without a star still line up with starred ones in the same menu.
  assert.match(row({ gutter: true }), /padding:7px 36px 7px 12px/);

  const active = row({ active: true });
  assert.match(active, /aria-selected="true"/);
  assert.doesNotMatch(active, /border-left/);
});

test("the live model selector can reapply its current model without changing draft-field selection behavior", () => {
  const source = ts.createSourceFile("ModelSelector.tsx", readSourceSync(new URL("./ModelSelector.tsx", import.meta.url)), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findChoose(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "choose") return node.initializer;
    return ts.forEachChild(node, findChoose);
  }
  const script = new Script(ts.transpileModule(findChoose(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
  const option = { provider: "fixture", modelId: "same-id", name: "Fixture" };
  for (const [active, automatic, live, expected] of [
    [true, false, true, "reselect"],
    [true, false, false, null],
    [true, true, true, "change"],
    [false, false, true, "change"],
  ]) {
    const calls = [];
    const focusCalls = [];
    const choose = script.runInNewContext({
      value: active ? option : null, isAutoSelection: automatic,
      setOpen: (value) => calls.push(["open", value]),
      setFilter: (value) => calls.push(["filter", value]),
      refreshing: false, rememberRecentModel: () => {}, // fork: refresh guard + recents write
      chooseModelOption, // upstream v0.21.0: the pick table itself moved into ModelSelector.tsx
      // Closing hands focus back (enter/click pick must not drop it on <body>) — see
      // restoreFocusAfterClose in ModelSelector.tsx
      restoreFocusAfterClose: () => focusCalls.push("restore"),
      onChange: (provider, id) => calls.push(["change", provider, id]),
      onReselect: live ? (provider, id) => calls.push(["reselect", provider, id]) : undefined,
    });
    choose(option);
    assert.deepEqual(calls, [["open", false], ["filter", ""], ...(expected ? [[expected, option.provider, option.modelId]] : [])]);
    assert.deepEqual(focusCalls, ["restore"]); // picking a model always hands focus back
  }
  assert.match(readSourceSync(new URL("./ChatInput.tsx", import.meta.url)), /onReselect=\{onModelChange\}/);
})

test("filters model options by name, id, provider and provider/id", () => {
  const options = [
    { provider: "ollama", modelId: "qwen3:latest", name: "Qwen 3" },
    { provider: "anthropic", modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" },
    { provider: "relay-a", modelId: "gpt-5.4", name: "GPT-5.4" },
  ];

  assert.deepEqual(filterModelOptions(options, "QWEN"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "claude-sonnet"), [options[1]]);
  assert.deepEqual(filterModelOptions(options, "OpenAI"), [options[2]]);
  assert.deepEqual(filterModelOptions(options, " anthropic/claude "), [options[1]]);
  assert.deepEqual(filterModelOptions(options, "Relay-A/GPT"), [options[3]]);
  assert.deepEqual(filterModelOptions(options, "gpt-5.4"), [options[2], options[3]]);
  assert.equal(filterModelOptions(options, "missing").length, 0);
  assert.equal(filterModelOptions(options, "  "), options);
})

test("grows the composer to its text and hides the scrollbar until the text is taller than the box", () => {
  const fake = (value, scrollHeight, clientHeight) => ({
    value,
    style: { height: "", overflowY: "" },
    scrollTop: 0,
    get scrollHeight() { return scrollHeight; },
    clientHeight,
  });

  const tall = fake("lots", 320, 24);
  autoGrowTextarea(tall);
  assert.equal(tall.style.height, "200px", "the box caps at 200 px");
  assert.equal(tall.style.overflowY, "auto", "capped text scrolls");
});

test("a capped composer keeps its scroll while it regrows, so a caret at the end stays visible", () => {
  // As a browser does: an "auto" height fits the whole text, which clamps
  // scrollTop to 0.
  const fake = (value, scrollHeight, clientHeight) => {
    let height = "";
    const ta = {
      value,
      style: {
        overflowY: "",
        get height() { return height; },
        set height(next) { height = next; if (next === "auto") ta.scrollTop = 0; },
      },
      scrollTop: 40,
      get scrollHeight() { return scrollHeight; },
      clientHeight,
    };
    return ta;
  };

  const tall = fake("lots of lines", 320, 24);
  autoGrowTextarea(tall);
  assert.equal(tall.style.height, "200px");
  assert.equal(tall.scrollTop, 40, "the auto-height reset does not leave the box scrolled back to the top");
});

// Upstream #1949, absorbed into the merged composer: the cap is the box's resolved
// max-height (COMPOSER_MAX_HEIGHT on desktop, the v4 shrink chain's 200 px on a phone).
test("the composer's cap is the box's resolved max-height: 30% of a tall viewport, 200 px at least", () => {
  // As pi's TUI editor grows to 30% of the terminal's rows. A stand-in with no
  // window (or a max-height that is not a length) falls back to 200 px.
  const fake = (scrollHeight, maxHeight) => ({
    value: "a long draft",
    style: { height: "", overflowY: "" },
    scrollTop: 0,
    get scrollHeight() { return scrollHeight; },
    clientHeight: 24,
    ownerDocument: maxHeight === undefined ? undefined : { defaultView: { getComputedStyle: () => ({ maxHeight }) } },
  });

  const tallWindow = fake(800, "294px");
  autoGrowTextarea(tallWindow);
  assert.equal(tallWindow.style.height, "294px", "a 981 px viewport lets the box grow to 294 px");

  const shortText = fake(120, "294px");
  autoGrowTextarea(shortText);
  assert.equal(shortText.style.height, "120px", "text under the cap still fits its own height");

  const noWindow = fake(800);
  autoGrowTextarea(noWindow);
  assert.equal(noWindow.style.height, "200px");

  const unresolved = fake(800, "none");
  autoGrowTextarea(unresolved);
  assert.equal(unresolved.style.height, "200px");
});

// Upstream v0.21.0 (with the #1949 cap): a re-wrapped draft (the run's buttons
// narrowing the composer, a font change) brings no browser caret scroll, so the
// restored old offset can leave an end caret below the fold.
test("a re-wrapped draft keeps a caret at the end visible instead of replaying the old offset", () => {
  const ta = {
    value: "many\nlines",
    selectionEnd: "many\nlines".length,
    scrollTop: 158,
    style: { height: "", overflowY: "" },
    get scrollHeight() { return 1075; },
    clientHeight: 200,
  };
  autoGrowTextarea(ta);
  assert.equal(ta.scrollTop, 1075, "an end caret follows the text to its bottom");
});


test("a caret inside the text keeps the scroll it had while the box regrows", () => {
  const ta = {
    value: "many\nlines",
    selectionEnd: 3,
    scrollTop: 158,
    style: { height: "", overflowY: "" },
    get scrollHeight() { return 1075; },
    clientHeight: 200,
  };
  autoGrowTextarea(ta);
  assert.equal(ta.scrollTop, 158, "a mid-text caret cannot be positioned, so the old offset stays");
});

test("a programmatic caret at the end scrolls an overflowing box to its bottom, a mid-text caret does not", () => {
  const fake = (value, selectionEnd, scrollHeight) => ({
    value,
    selectionEnd,
    scrollTop: 0,
    get scrollHeight() { return scrollHeight; },
  });

  const atEnd = fake("many\nlines", 10, 320);
  scrollTextareaCaretIntoView(atEnd);
  assert.equal(atEnd.scrollTop, 320, "a caret at the very end scrolls to the bottom");

  const mid = fake("many\nlines", 3, 320);
  scrollTextareaCaretIntoView(mid);
  assert.equal(mid.scrollTop, 0, "a mid-text caret leaves the scroll alone");
});

test("the composer control row sits above the dormant-session veil (a cold click must not wake the agent)", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(ChatInput, {
      onSend() {}, onAbort() {},
    })),
  );
  const row = html.match(/<div class="chat-input-controls" style="([^"]*)"/);
  assert.ok(row, "the control row renders");
  // The cold veil is z-index 40 over the composer: the row must win so its
  // buttons (archive, panels, sound, model, ...) get the click themselves.
  assert.match(row[1], /position:relative/);
  assert.match(row[1], /z-index:45/);
});

test("the composerTools overflow fold keeps a per-item DOM contract (folded-set popup mirror, no polling)", () => {
  const source = readSourceSync(new URL("./ChatInput.tsx", import.meta.url));
  // Stable markers on the inline slot wrapper and the popup list — debug and
  // tooling surface for the fold, and the popup's mirror anchor.
  assert.match(source, /data-ext-tools-wrap="1"/);
  assert.match(source, /data-ext-tools-popup="1"/);
  const foldBlock = source.slice(
    source.indexOf("composerTools slot narrow-window overflow"),
    source.indexOf("// Upstream #1131"),
  );
  assert.ok(foldBlock.includes("new ResizeObserver"), "the fold check is ResizeObserver-driven");
  // No polling loops inside the fold block: hides and reveals run from
  // observer callbacks only.
  assert.doesNotMatch(foldBlock, /setInterval|setTimeout/);
  // The popup mirrors the folded set (not raw display styles), so
  // extension-owned hidden nodes (a queue-keeper <input type=file>) never
  // resurface in the popup as a native "Choose File" control.
  assert.match(foldBlock, /folded\.has\(twin\)/);
  // Revealing the last folded item credits the more button's own width back
  // to the row, otherwise a set that fits unfolded sticks one item short.
  assert.match(foldBlock, /folded\.size === 1 \? 34 : 0/);
});
