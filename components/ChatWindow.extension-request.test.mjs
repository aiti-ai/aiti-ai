import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const readSource = async (url) => (await readFile(url, "utf8")).replace(/\r\n/g, "\n");
import test from "node:test";

const source = await readSource(new URL("./ChatWindow.tsx", import.meta.url));
const dialogSource = source.slice(source.indexOf("function ExtensionDialog"));
const customSource = source.slice(source.indexOf("function ExtensionCustomPanel"));

test("confines extension overlays to the content region above the composer", () => {
  assert.doesNotMatch(source, /function ExtensionRequestSheet/);
  assert.match(
    source,
    // [fork-merge] Upstream's welcome-widget change made the content container's
    // flex-1 conditional on isEmptyNew; the newer composer change also made its
    // class a conditional template (shrink-0 on the empty new-session screen).
    // Pin both current shapes: overlays must stay inside the content region,
    // before the composer (bottomComposer). The confinement chain is unchanged.
    /className=\{`relative flex min-h-0 min-w-0 overflow-hidden\$\{isEmptyNew \? "" : " flex-1"\}`\}[\s\S]*?<ExtensionDialog[\s\S]*?<ExtensionCustomPanel[\s\S]*?className=\{`relative flex min-h-0 flex-col\$\{isEmptyNew \? " shrink-0" : ""\}`\}[\s\S]*?{chatInputElement}/,
  );
  // 合并纪律（C 类）：不再接受旧 fork 形态 `relative shrink-0` —— 那次放宽曾把
  // 丢上游 #1429 收缩链的错误融合结果合法化（宽口钉让测试接住错误代码）。
  // 现在代码已是上游形态且唯一；若未来有意换形态，须同步改本钉并写明理由。
  assert.doesNotMatch(source, /bottomComposerRef\} className="relative shrink-0"/);
  assert.match(dialogSource, /position: "absolute"[\s\S]*?inset: 0/);
  assert.match(dialogSource, /pointerEvents: "none"/);
  assert.match(dialogSource, /pointerEvents: "auto"/);
  assert.match(customSource, /position: "absolute"[\s\S]*?inset: 0/);
  assert.match(customSource, /pointerEvents: "none"/);
  assert.doesNotMatch(source, /z-\[100\]|zIndex: 100/);
  assert.match(customSource, /maxHeight: "min\(760px, 100%\)"/);
});

test("adds collapse without replacing cancel", () => {
  assert.match(dialogSource, /setCollapsed\(true\)/);
  assert.match(dialogSource, /chat\.extensionCollapse/);
  assert.match(dialogSource, /chat\.cancel/);
  assert.doesNotMatch(dialogSource, /chat\.extensionSkip/);
});

test("renders extension confirmation and options as markdown", () => {
  assert.match(source, /import \{ MarkdownBody \} from "\.\/MarkdownBody(?:\.tsx?)?"/);
    // 合并适配：合并后的消息先 stripAnsi
  assert.match(dialogSource, /<MarkdownBody(?: sessionId=\{sessionId\})?>\{stripAnsi\(request\.message\)\}<\/MarkdownBody>/);
  assert.match(dialogSource, /role="button"[\s\S]*?data-extension-option[\s\S]*?<div inert>[\s\S]*?<MarkdownBody(?: sessionId=\{sessionId\})?>\{stripAnsi\(option\)\}<\/MarkdownBody>/);
  assert.match(dialogSource, /ref=\{index === 0 \? focusFirstOption : undefined\}/);
});

test("preserves title newlines like pi's TUI and keeps long titles from hiding the body", () => {
  const header = dialogSource.slice(dialogSource.indexOf('role="dialog"'), dialogSource.indexOf("{request.method === \"confirm\""));
  // Merge adaptation: the title is MarkdownBody now (keepTextLayout keeps pi's line
  // breaks and indents; .extension-dialog-title in globals.css restores pre-wrap).
  assert.match(header, /<MarkdownBody className="extension-dialog-title" keepTextLayout(?: sessionId=\{sessionId\})?>\{stripAnsi\(request\.title\)\}<\/MarkdownBody>/);
  // cap on the header never resolves and a non-shrinkable header grows to its full text
  // height, pushing the option list and the footer past the dialog's overflow edge (#890).
  // The cap has to be viewport-based and the header has to be allowed to shrink and scroll.
    // 合并适配：合并后的 title 走 stripAnsi(request.title) 渲染，flexShrink/maxHeight 移到标题 div 本体。
  assert.match(header, /flexShrink: 1, minHeight: 0,[\s\S]*?maxHeight: "50vh", overflowY: "auto"[\s\S]*?request\.title/);
  assert.doesNotMatch(header, /maxHeight: "50%"/);
});

test("resets collapse state when a new extension request arrives", () => {
  assert.match(source, /<ExtensionDialog key=\{extensionDialog.id\}/);
  assert.match(source, /<ExtensionCustomPanel[\s\S]*?key=\{extensionCustomUi.id\}/);
  // The panel is xterm-backed now: the focus it takes is the terminal frame's own (the hidden
  // input this used to assert is gone), on the same mount effect.
  assert.match(customSource, /if \(collapsed \|\| card\) return;[\s\S]*?focusPanel\(\);[\s\S]*?\}, \[card, collapsed/);
});

test("shows how many extension requests wait behind the one on screen", () => {
  const expandedHeader = dialogSource.slice(dialogSource.indexOf('role="dialog"'), dialogSource.indexOf("{request.method === \"confirm\""));
  const collapsedButton = dialogSource.slice(dialogSource.indexOf("{collapsed ? ("), dialogSource.indexOf('role="dialog"'));
  const customCollapsed = customSource.slice(customSource.indexOf("{collapsed ? ("), customSource.indexOf('role="dialog"'));
  const customExpanded = customSource.slice(customSource.indexOf('role="dialog"'));
  const waitingSource = source.slice(source.indexOf("function ExtensionWaitingCount"), source.indexOf("function ExtensionDialog("));

  assert.match(source, /<ExtensionDialog key=\{extensionDialog.id\} request=\{extensionDialog\} waitingCount=\{waitingExtensionDialogCount\}/);
  assert.match(source, /<ExtensionCustomPanel[\s\S]*?key=\{extensionCustomUi.id\}[\s\S]*?request=\{extensionCustomUi\}[\s\S]*?waitingCount=\{waitingExtensionCustomUiCount\}/);
  assert.match(waitingSource, /if \(count <= 0\) return null;[\s\S]*?t\("chat\.extensionMoreWaiting", \{ count \}\)/);
  assert.match(expandedHeader, /chat\.extensionRequest"\)\}<\/span>\s+<ExtensionWaitingCount count=\{waitingCount\} \/>\s+\{countdown\}/);
  assert.match(collapsedButton, /<ExtensionWaitingCount count=\{waitingCount\} \/>\s+\{countdown\}/);
  assert.match(customCollapsed, /<ExtensionWaitingCount count=\{waitingCount\} \/>\s+<span[^>]*>\s+\{t\("chat\.extensionExpand"\)\}/);
  assert.match(customExpanded, /chat\.extensionPanel"\)\}<\/div>\s+<div[^>]*>\s+<ExtensionWaitingCount count=\{waitingCount\} \/>/);
});

test("fits dialogs to their code blocks and lets the user maximize them (#947)", () => {
  const dialogOnly = dialogSource.slice(0, dialogSource.indexOf("function ExtensionCustomPanel"));
  // Plain pi compatibility: nothing about size travels in the request or comes from an extension.
  assert.doesNotMatch(source, /dialogSize/);

  // A dialog opens at the historical 560px and only grows through the measured fit.
  assert.match(
    dialogOnly,
    /width: full \? "100%" : `min\(\$\{fitWidth \?\? EXTENSION_DIALOG_BASE_WIDTH\}px, 100%\)`,\s+maxHeight: full \? "100%" : "min\(760px, 100%\)"/,
  );
  // Only blocks that scroll sideways count, and the fit never shrinks again while it is read.
  assert.match(dialogOnly, /querySelectorAll<HTMLElement>\("pre, \.markdown-table-wrap"\)/);
  assert.match(dialogOnly, /block\.scrollWidth - block\.clientWidth/);
  assert.match(dialogOnly, /prev !== null && prev >= needed \? prev : needed/);
  // Highlighted code swaps in after the first paint, so the fit watches the body.
  assert.match(dialogOnly, /new MutationObserver\(fit\)[\s\S]*?observe\(body, \{ childList: true, subtree: true, characterData: true \}\)/);

  // The maximize/restore button sits next to the collapse chevron and only affects this dialog.
  const header = dialogOnly.slice(dialogOnly.indexOf('role="dialog"'), dialogOnly.indexOf("{request.method === \"confirm\""));
  assert.match(header, /onClick=\{toggleFull\}[\s\S]*?t\("chat\.extensionMaximize"\)[\s\S]*?t\("chat\.extensionRestoreSize"\)[\s\S]*?<ExtensionSizeIcon expanded=\{full\} \/>[\s\S]*?onClick=\{\(\) => setCollapsed\(true\)\}/);
  // 合并适配：本地 last-session-backend 记忆（localStorage）是对话框之外的独立特性，
  // 收窄到对话框渲染段——上游意图=该段不得引入本地存储/硬编码前缀。
  assert.doesNotMatch(dialogOnly, /localStorage|pi-extension-/);
});

test("shows a custom panel's lines whole instead of scrolling when they are wider than 920px (#947)", () => {
  // The extension wraps its lines to the width it asked for, so the panel only has to be
  // as wide as the widest of them, capped to the content region.
  assert.match(customSource, /width: (?:fullscreen \? "100%" : )?card \? "min\(920px, 100%\)" : "max-content",\s+minWidth: (?:fullscreen \? 0 : )?"min\(920px, 100%\)"/);
  assert.doesNotMatch(customSource.slice(0, customSource.indexOf("\n}\n")), /toggleFull|extensionMaximize/);
});

test("a dialog that just appeared ignores a dismissal for a moment", () => {
  // A tap or a back gesture under way when the dialog opened is not an answer to it:
  // the first DIALOG_DISMISS_GRACE_MS of a request ignore Esc and the Cancel button.
  const dialogOnly = dialogSource.slice(0, dialogSource.indexOf("function ExtensionCustomPanel"));
  assert.match(dialogOnly, /const \[dismissArmed, setDismissArmed\] = useState\(false\)/);
  assert.match(dialogOnly, /setTimeout\(\(\) => setDismissArmed\(true\), DIALOG_DISMISS_GRACE_MS\)/);
  // Re-armed per request: the head of the queue changes without the component unmounting.
  assert.match(dialogOnly, /\}, \[request\.id\]\);/);
  // Esc keeps its preventDefault (an unhandled Escape stops the agent) but only answers when armed.
  assert.match(dialogOnly, /event\.preventDefault\(\);\s+event\.stopPropagation\(\);\s+if \(dismissArmed\) onRespond\(request, \{ cancelled: true \}\);/);
  assert.match(dialogOnly, /disabled=\{!dismissArmed\}/);
});
