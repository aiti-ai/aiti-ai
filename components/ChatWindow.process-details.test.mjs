import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

test("groups the leading segment when the history page starts mid-turn", () => {
  // A turn longer than the initial page loses its anchor, and the old loop
  // flattened every message before the first anchor instead of grouping them.
  assert.match(source, /const hasAnchor = isAnchor\(idx\)/);
  assert.match(source, /if \(!hasAnchor && \(idx !== 0(?: \|\| idx === sideHistory\.boundaryIndex)?\)/);
  assert.match(source, /const userIdx = hasAnchor \? idx : -1/);
  assert.match(source, /const groupStartIdx = hasAnchor \? idx : 0/);
  assert.match(source, /if \(hasAnchor\) rendered\.push\(renderMessage\(userIdx\)\)/);
});

test("expands process details when a completed turn has no final answer", () => {
  assert.match(source, /const \[expanded, setExpanded\] = useState\(defaultExpanded\)/);
  // An error or truncation notice alone is no answer: the turn's earlier text
  // sits in Process details and must stay visible (#906).
  assert.match(source, /const answered = collapsesProcessDetails\(finalAnswerMessage\);/);
  assert.match(
    source,
    /<ProcessDetailsGroup[\s\S]*?defaultExpanded=\{!answered\}/,
  );
});

test("resets process details when the turn gains or loses its final answer", () => {
  // useState only reads defaultExpanded on mount; keying on answer availability
  // makes an answered turn start collapsed even if it first rendered unanswered.
  assert.match(
    source,
    /<ProcessDetailsGroup key=\{answered \? "answered" : "unanswered"\}[\s\S]*?defaultExpanded=\{!answered\}/,
  );
});

test("passes a grouped turn's MessageViews the same copies on every render (#1005)", () => {
  // Fresh copies per render re-ran every visible answer's markdown on each
  // chat update, e.g. on every key typed into an extension's custom panel.
  assert.doesNotMatch(source, /withAssistantBlocks\(/);
  assert.match(source, /const finalAnswerViewCache = useMemo\(\(\) => new WeakMap<AssistantMessage, FinalAnswerViews>\(\), \[\]\)/);
  assert.match(source, /const finalViews = getFinalAnswerViews\(finalAnswerViewCache, messages\[finalAssistantIdx\] as AssistantMessage\)/);
  assert.match(source, /processIdx === finalAssistantIdx \? finalViews\.process : processMessage/);
  assert.match(source, /keepWrittenFiles\(finalViews, extractTurnWrittenFiles\(/);
});

test("skips custom messages without display and counts them nowhere (#1043)", () => {
  // pi's TUI never renders them; one card per idle session restart flooded the chat.
    // 合并注：上游 side-chat 分界（SideChatDivider）插在 hidden-custom 判断之前。
  assert.match(source, /const msg = options\.messageOverride \?\? messages\[idx\];\s*if \(msg\.role === "custom" && msg\.customType === SIDE_BOUNDARY_MESSAGE_TYPE\) \{\s*return \(\s*<SideChatDivider[\s\S]*?onToggle=\{toggleSideContext\}\s*\/>\s*\);\s*\}\s*if \(isHiddenMessage\(msg\)\) return null;/);
  assert.match(
    source,
    /if \(processMessage\.role === "custom"\) \{[^}]*?if \(isHiddenCustomMessage\(processMessage\)\) continue;/,
  );
});

test("keeps an open Process details header in reach while reading (#2121)", () => {
  // Open, the header sticks at the top of the transcript; the negative top undoes
  // the transcript's pt-4 so no strip of the steps shows above it.
  assert.match(source, /data-process-header=""/);
  // 合并适配（上游 #2248/#2113 收敛）：sticky 顶部改走 --spacing 变量、zIndex 3，
  // 折回原位交给共享的 useFoldInPlace 钩子（MessageView 的卡片同样使用它）。
  assert.match(source, /position: "sticky", top: "calc\(var\(--spacing\) \* -4\)", zIndex: 3, background: "var\(--bg\)"/);
  assert.match(source, /const \{ ref: headerRef, holdPlace \} = useFoldInPlace<HTMLDivElement>\(expanded\);/);
  assert.match(source, /if \(expanded\) holdPlace\(\);/);
  // A search hit inside the group lands below the stuck header, not under it.
  assert.match(source, /scrollToMessage\(element, 16 \+ \(processHeader\?\.offsetHeight \?\? 0\)\)/);
});
