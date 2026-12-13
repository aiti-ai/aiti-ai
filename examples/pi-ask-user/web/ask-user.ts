// ask_user's web card for Pi Web (ADR 0008). It runs in a sandboxed frame with no network,
// as one self-contained module: no imports, so the shapes in ../answers.ts are copied here.
// Erasable TypeScript only, and nothing newer than old Safari (16.2) parses. The person's
// optional note below the questions rides the done value wrapped (see parseCardReply there),
// and the UI strings follow the locale the page hands the card ("zh*" reads the Chinese table).

type QuestionOption = { label: string; description?: string; preview?: string };
type Question = { question: string; header?: string; options: QuestionOption[]; multiSelect?: boolean };
type Answer = { selected: string[]; other?: string };
type Details = { questions?: Question[]; answers?: Answer[] | null; note?: string };

type Card = {
  el: HTMLElement;
  tool: {
    toolCallId: string;
    args: { questions?: Question[] } | undefined;
    status: "running" | "done" | "error";
    result?: { content?: unknown; details?: unknown };
  };
  waiting: boolean;
  /** The page's UI locale ("en", "zh-CN", ...), picked from the host's snapshot. */
  locale?: string;
  done(value: unknown): boolean;
  cancel(): boolean;
};

// The app's --font-mono names web fonts the frame cannot load, and falls through to a
// proportional CJK font before any monospace one: the system's own monospace fonts come first.
const CSS = `
:root { --card-mono: ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", var(--font-mono); }
.ask { display: flex; flex-direction: column; gap: 10px; }
.tabs { display: flex; gap: 4px; flex-wrap: wrap; }
.tab { font: inherit; font-size: 12px; padding: 2px 10px; border-radius: 999px; border: 1px solid var(--border); background: none; color: var(--text-muted); cursor: pointer; transition: background 140ms ease, border-color 140ms ease, color 140ms ease; }
.tab:hover { color: var(--text); }
.tab[aria-selected="true"] { border-color: var(--accent); color: var(--text); background: var(--bg-selected); }
.tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.tab .tick { color: var(--success, var(--accent)); margin-left: 4px; }
.stage { display: flex; flex-direction: column; gap: 8px; animation: enter 160ms ease-out; }
@keyframes enter { from { opacity: 0; transform: translateY(3px); } }
.question { font-weight: 600; margin: 0; }
.body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.body.has-preview { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
@media (max-width: 520px) { .body.has-preview { grid-template-columns: minmax(0, 1fr); } }
.options { display: flex; flex-direction: column; gap: 6px; }
.option { display: flex; gap: 10px; align-items: flex-start; width: 100%; box-sizing: border-box; text-align: left; font: inherit; color: var(--text); padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-panel); cursor: pointer; transition: background 140ms ease, border-color 140ms ease; }
.option:hover { background: var(--bg-hover); }
.option:focus-visible, .other-input:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
.option[aria-checked="true"] { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, var(--bg-panel)); }
.mark { position: relative; flex: none; width: 16px; height: 16px; margin-top: 2px; border: 1.5px solid var(--text-dim); box-sizing: border-box; transition: border-color 140ms ease, background 140ms ease; }
.radio .mark { border-radius: 50%; }
.check .mark { border-radius: 4px; }
.mark::after { content: ""; position: absolute; transform: scale(0); transition: transform 140ms ease-out; }
.radio .mark::after { inset: 3px; border-radius: 50%; background: var(--accent-contrast, #fff); }
.check .mark::after { left: 4px; top: 1px; width: 4px; height: 8px; border: solid var(--accent-contrast, #fff); border-width: 0 2px 2px 0; transform: rotate(45deg) scale(0); }
.option[aria-checked="true"] .mark { border-color: var(--accent); background: var(--accent); }
.radio[aria-checked="true"] .mark::after { transform: scale(1); }
.check[aria-checked="true"] .mark::after { transform: rotate(45deg) scale(1); }
.text { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.label { font-weight: 500; }
.description { color: var(--text-muted); font-size: 12px; }
.key { flex: none; min-width: 18px; text-align: center; font-family: var(--card-mono); font-size: 11px; color: var(--text-dim); border: 1px solid var(--border); border-radius: 4px; margin-top: 1px; }
.other-input { font: inherit; color: var(--text); background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 4px 8px; margin-top: 4px; width: 100%; box-sizing: border-box; }
.preview { margin: 0; padding: 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); font-family: var(--card-mono); font-size: 12px; line-height: 1.45; white-space: pre; overflow: auto; max-height: 320px; color: var(--text); }
.bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.hint { color: var(--text-dim); font-size: 11px; margin-right: auto; }
.button { font: inherit; font-size: 12px; padding: 5px 14px; border-radius: 8px; border: 1px solid var(--border); background: none; color: var(--text); cursor: pointer; transition: background 140ms ease, opacity 140ms ease; }
.button:hover:not(:disabled) { background: var(--bg-hover); }
.button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast, #fff); }
.button.primary:hover:not(:disabled) { background: var(--accent-hover, var(--accent)); }
.button:disabled { opacity: 0.45; cursor: default; }
@media (hover: none) { .key, .hint { display: none; } .bar .button { flex: 1; padding: 8px 14px; } }
.summary summary { cursor: pointer; color: var(--text-muted); list-style: none; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 8px; align-items: baseline; }
.summary summary::-webkit-details-marker { display: none; }
.summary summary .state { grid-column: 1; color: var(--success, var(--accent)); font-weight: 600; }
.summary .answers { grid-column: 2; min-width: 0; }
.summary .note-badge { grid-column: 2; color: var(--accent); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.summary summary b { color: var(--text); font-weight: 500; }
.summary dl { margin: 8px 0 0; padding-left: 10px; border-left: 2px solid var(--border); animation: enter 160ms ease-out; }
.summary dt { color: var(--text-muted); font-size: 12px; }
.summary dd { margin: 0 0 6px; }
.declined { display: flex; gap: 8px; color: var(--text-muted); }
.declined .state { color: var(--text-dim); font-weight: 600; }
.asked-wrap { display: flex; flex-direction: column; gap: 4px; }
.asked { margin: 6px 0 0; padding-left: 10px; border-left: 2px solid var(--border); }
.asked dt { color: var(--text-muted); font-size: 12px; }
.asked dd { margin: 0 0 4px; color: var(--text-dim); font-size: 12px; }
.muted { color: var(--text-muted); }
.note { display: flex; flex-direction: column; gap: 3px; }
.note-label { color: var(--text-muted); font-size: 11px; }
.note-input { font: inherit; color: var(--text); background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; width: 100%; box-sizing: border-box; font-size: 12px; line-height: 1.5; resize: vertical; min-height: 46px; }
.note-input:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
@media (prefers-reduced-motion: reduce) { .ask *, .summary * { animation: none !important; transition: none !important; } }
`;

const MAX_NOTE_CHARS = 2000;

/** UI strings: zh* locales read the Chinese table, anything else the English one. */
const STRINGS = {
  en: {
    other: "Other",
    otherPlaceholder: "Type your own answer",
    submit: "Submit",
    cancel: "Cancel",
    noteLabel: "Notes (optional)",
    notePlaceholder: "Add context, adjust what the options mean, or answer beyond them…",
    notesLabel: "Notes",
    declined: "Declined",
    couldNotAsk: "The questions could not be asked.",
    noQuestions: "No questions.",
    keysSingle: "1–9 pick · Esc cancel",
    keysMulti: "1–9 pick · ←→ questions · Esc cancel",
  },
  zh: {
    other: "其他",
    otherPlaceholder: "输入你自己的回答",
    submit: "提交",
    cancel: "取消",
    noteLabel: "补充说明（可选）",
    notePlaceholder: "补充上下文、修正选项含义，或写出选项之外的回答…",
    notesLabel: "补充说明",
    declined: "已取消",
    couldNotAsk: "问题未能送达。",
    noQuestions: "没有问题。",
    keysSingle: "1–9 选择 · Esc 取消",
    keysMulti: "1–9 选择 · ←→ 切题 · Esc 取消",
  },
} as const;

// Wide on purpose: the zh table holds its own literals (`as const` above), so the
// narrow `typeof STRINGS.en` return type would reject it.
function stringsOf(locale: unknown): Record<keyof typeof STRINGS.en, string> {
  return typeof locale === "string" && locale.toLowerCase().startsWith("zh") ? STRINGS.zh : STRINGS.en;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function questionsOf(card: Card): Question[] {
  const details = card.tool.result?.details as Details | undefined;
  const questions = details?.questions ?? card.tool.args?.questions;
  return Array.isArray(questions) ? questions : [];
}

function answerText(answer: Answer | undefined): string {
  if (!answer) return "—";
  const parts = answer.selected.slice();
  if (answer.other) parts.push(`“${answer.other}”`);
  return parts.join(", ");
}

export default function askUserCard(initial: Card) {
  let card = initial;
  const questions = questionsOf(card);
  const picked = questions.map(() => [] as string[]);
  const other = questions.map(() => "");
  /** The person's optional note from the card's bottom field; rides the done value. */
  let note = "";
  let tab = 0;
  // The option whose preview shows: the focused or hovered one, else the picked one.
  let previewIndex: number | null = null;
  let focusAfterRender: number | null = null;
  // Kept across updates, which redraw the card: an expanded summary stays expanded.
  let summaryOpen = false;
  // The question last drawn, so a redraw of the same one does not ease in again.
  let shownTab = -1;

  const style = el("style");
  style.textContent = CSS;
  document.head.append(style);

  const answered = (i: number) => picked[i].length > 0 || other[i].trim() !== "";
  const complete = () => questions.every((_, i) => answered(i));
  const answers = (): Answer[] => questions.map((_, i) => {
    const text = other[i].trim();
    return text ? { selected: picked[i].slice(), other: text } : { selected: picked[i].slice() };
  });

  /** The done value: plain answers when no note, the wrapped shape the extension unwraps. */
  function submit() {
    if (!complete()) return;
    const trimmed = note.trim().slice(0, MAX_NOTE_CHARS);
    card.done(trimmed ? { answers: answers(), note: trimmed } : answers());
  }

  /** After a single-select pick: the next unanswered question, or the answer when it was the last. */
  function advance() {
    if (questions.length === 1) {
      submit();
      return;
    }
    const next = questions.findIndex((_, i) => i > tab && !answered(i));
    if (next >= 0) {
      tab = next;
      previewIndex = null;
      focusAfterRender = 0;
    }
    render();
  }

  function pick(index: number) {
    const question = questions[tab];
    const label = question.options[index].label;
    if (question.multiSelect) {
      const at = picked[tab].indexOf(label);
      if (at >= 0) picked[tab].splice(at, 1);
      else picked[tab] = question.options.map((option) => option.label).filter((l) => l === label || picked[tab].includes(l));
      focusAfterRender = index;
      render();
      return;
    }
    picked[tab] = [label];
    other[tab] = "";
    focusAfterRender = index;
    advance();
  }

  function setOther(value: string) {
    other[tab] = value;
    if (!questions[tab].multiSelect && value.trim()) picked[tab] = [];
  }

  function renderSummary() {
    const STR = stringsOf(card.locale);
    const details = card.tool.result?.details as Details | undefined;
    const given = details?.answers;
    if (card.tool.status === "error") {
      const content = card.tool.result?.content;
      const text = Array.isArray(content) ? content.map((block: { text?: string }) => block.text ?? "").join("\n") : "";
      const wrap = el("div", "asked-wrap");
      wrap.append(el("div", "muted", text || STR.couldNotAsk));
      if (questions.length > 0) wrap.append(askedList());
      card.el.replaceChildren(wrap);
      return;
    }
    // No answers: the person declined, or the request never reached them. The questions stay on
    // the card — a bare "declined" line hides what was actually asked.
    if (!given) {
      const wrap = el("div", "asked-wrap");
      const declined = el("div", "declined");
      declined.append(el("span", "state", "✕"), STR.declined);
      wrap.append(declined);
      if (questions.length > 0) wrap.append(askedList());
      card.el.replaceChildren(wrap);
      return;
    }
    const box = el("details", "summary");
    box.open = summaryOpen;
    box.ontoggle = () => { summaryOpen = box.open; };
    const line = el("summary");
    const answersLine = el("span", "answers");
    questions.forEach((question, i) => {
      if (i > 0) answersLine.append(" · ");
      answersLine.append(`${question.header ?? `Q${i + 1}`}: `, el("b", undefined, answerText(given[i])));
    });
    line.append(el("span", "state", "✓"), answersLine);
    // The note rides the collapsed line too: a recap that hid it read as "my note was lost".
    if (details?.note) {
      const preview = details.note.length > 60 ? `${details.note.slice(0, 60)}…` : details.note;
      const badge = el("span", "note-badge", `📝 ${preview}`);
      badge.title = details.note;
      line.append(badge);
    }
    const list = el("dl");
    questions.forEach((question, i) => list.append(el("dt", undefined, question.question), el("dd", undefined, answerText(given[i]))));
    if (details?.note) list.append(el("dt", undefined, STR.notesLabel), el("dd", undefined, details.note));
    box.append(line, list);
    card.el.replaceChildren(box);
  }

  /** The questions and their options, for a card that has no answers to show. */
  function askedList() {
    const list = el("dl", "asked");
    for (const question of questions) {
      // An unaskable payload (the model's arguments failed the schema) may skip options entirely:
      // list what is there instead of throwing the card away.
      const options = Array.isArray(question.options) ? question.options : [];
      const header = typeof question.header === "string" && question.header ? `${question.header} · ` : "";
      list.append(el("dt", undefined, `${header}${question.question ?? ""}`), el("dd", "muted", options.map((o) => o.label).join(" · ")));
    }
    return list;
  }

  function renderPending() {
    // Running, but the request is not (or no longer) this card's: show what is being asked.
    card.el.replaceChildren(askedList());
  }

  function render() {
    const STR = stringsOf(card.locale);
    if (card.tool.result) return renderSummary();
    if (!card.waiting) return renderPending();
    if (questions.length === 0) return card.el.replaceChildren(el("div", "muted", STR.noQuestions));

    const question = questions[tab];
    const root = el("div", "ask");

    if (questions.length > 1) {
      const tabs = el("div", "tabs");
      tabs.setAttribute("role", "tablist");
      questions.forEach((item, i) => {
        const button = el("button", "tab", item.header ?? `Q${i + 1}`);
        button.type = "button";
        button.setAttribute("role", "tab");
        button.setAttribute("aria-selected", String(i === tab));
        if (answered(i)) button.append(el("span", "tick", "✓"));
        button.onclick = () => { tab = i; previewIndex = null; focusAfterRender = 0; render(); };
        tabs.append(button);
      });
      root.append(tabs);
    }

    // The question and its options: drawn again on each render, eased in only when the question changes.
    const stage = el("div", "stage");
    if (tab === shownTab) stage.style.animation = "none";
    shownTab = tab;
    stage.append(el("p", "question", question.question));

    const options = el("div", "options");
    options.setAttribute("role", question.multiSelect ? "group" : "radiogroup");
    options.setAttribute("aria-label", question.question);
    const kind = question.multiSelect ? "check" : "radio";
    question.options.forEach((option, i) => {
      const button = el("button", `option ${kind}`);
      button.type = "button";
      button.setAttribute("role", question.multiSelect ? "checkbox" : "radio");
      button.setAttribute("aria-checked", String(picked[tab].includes(option.label)));
      button.dataset.index = String(i);
      const text = el("span", "text");
      text.append(el("span", "label", option.label));
      if (option.description) text.append(el("span", "description", option.description));
      button.append(el("span", "mark"), text, el("span", "key", String(i + 1)));
      button.onclick = () => pick(i);
      const showPreview = () => {
        if (previewIndex === i) return;
        previewIndex = i;
        updatePreview();
      };
      button.onfocus = showPreview;
      button.onmouseenter = showPreview;
      options.append(button);
    });

    // "Other": the person's own words, always offered, never one of the model's options.
    const otherRow = el("label", `option ${kind}`);
    otherRow.setAttribute("aria-checked", String(other[tab].trim() !== ""));
    const otherText = el("span", "text");
    otherText.append(el("span", "label", STR.other));
    const input = el("input", "other-input");
    input.type = "text";
    input.placeholder = STR.otherPlaceholder;
    input.maxLength = 2000;
    input.value = other[tab];
    input.dataset.index = String(question.options.length);
    input.oninput = () => {
      const before = answered(tab);
      setOther(input.value);
      otherRow.setAttribute("aria-checked", String(input.value.trim() !== ""));
      for (const button of Array.from(options.querySelectorAll<HTMLElement>("button[role]"))) {
        button.setAttribute("aria-checked", String(picked[tab].includes(question.options[Number(button.dataset.index)].label)));
      }
      if (before !== answered(tab)) updateBar();
    };
    otherText.append(input);
    otherRow.append(el("span", "mark"), otherText, el("span", "key", String(question.options.length + 1)));
    options.append(otherRow);

    const body = el("div", "body");
    body.append(options);
    const hasPreview = question.options.some((option) => option.preview);
    const preview = el("pre", "preview");
    if (hasPreview) {
      body.classList.add("has-preview");
      body.append(preview);
    }
    function updatePreview() {
      if (!hasPreview) return;
      const pickedIndex = question.options.findIndex((option) => picked[tab].includes(option.label) && option.preview);
      const index = previewIndex !== null && question.options[previewIndex]?.preview ? previewIndex
        : pickedIndex >= 0 ? pickedIndex
          : question.options.findIndex((option) => option.preview);
      preview.textContent = question.options[index]?.preview ?? "";
    }
    updatePreview();
    stage.append(body);
    root.append(stage);

    // The person's note: supplements the picks without replacing them, always offered.
    const noteWrap = el("label", "note");
    noteWrap.append(el("span", "note-label", STR.noteLabel));
    const noteArea = el("textarea", "note-input");
    noteArea.maxLength = MAX_NOTE_CHARS;
    noteArea.rows = 2;
    noteArea.placeholder = STR.notePlaceholder;
    noteArea.value = note;
    noteArea.oninput = () => { note = noteArea.value; };
    noteWrap.append(noteArea);
    root.append(noteWrap);

    const bar = el("div", "bar");
    const keys = questions.length > 1 ? STR.keysMulti : STR.keysSingle;
    bar.append(el("span", "hint", keys));
    const cancel = el("button", "button", STR.cancel);
    cancel.type = "button";
    cancel.onclick = () => card.cancel();
    const send = el("button", "button primary", STR.submit);
    send.type = "button";
    send.onclick = submit;
    function updateBar() {
      send.disabled = !complete();
      const tick = root.querySelectorAll<HTMLElement>(".tab")[tab];
      if (tick && answered(tab) !== !!tick.querySelector(".tick")) {
        if (answered(tab)) tick.append(el("span", "tick", "✓"));
        else tick.querySelector(".tick")?.remove();
      }
    }
    bar.append(cancel, send);
    root.append(bar);
    updateBar();

    card.el.replaceChildren(root);
    if (focusAfterRender !== null) {
      const target = root.querySelector<HTMLElement>(`[data-index="${focusAfterRender}"]`);
      focusAfterRender = null;
      target?.focus();
    }
  }

  function moveFocus(step: number) {
    const rows = Array.from(card.el.querySelectorAll<HTMLElement>(".options [data-index]"));
    if (rows.length === 0) return;
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = at < 0 ? (step > 0 ? 0 : rows.length - 1) : (at + step + rows.length) % rows.length;
    rows[next].focus();
  }

  function onKey(event: KeyboardEvent) {
    if (!card.waiting || card.tool.result || questions.length === 0) return;
    const tag = (event.target as HTMLElement | null)?.tagName;
    const inInput = tag === "INPUT";
    const inNote = tag === "TEXTAREA";
    if (event.key === "Escape") {
      event.preventDefault();
      if (inInput || inNote) (event.target as HTMLElement).blur();
      else card.cancel();
      return;
    }
    // Plain Enter keeps its newline inside the note; Ctrl/Cmd+Enter submits from anywhere.
    if (event.key === "Enter" && (inInput || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (complete()) submit();
      else if (inInput && answered(tab)) advance();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (inNote) return; // the caret moves through the note's lines
      event.preventDefault();
      moveFocus(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (inInput || inNote || event.metaKey || event.ctrlKey || event.altKey) return;
    if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && questions.length > 1) {
      event.preventDefault();
      tab = (tab + (event.key === "ArrowRight" ? 1 : questions.length - 1)) % questions.length;
      previewIndex = null;
      focusAfterRender = 0;
      render();
      return;
    }
    const digit = Number(event.key);
    const question = questions[tab];
    if (Number.isInteger(digit) && digit >= 1 && digit <= question.options.length + 1) {
      event.preventDefault();
      if (digit <= question.options.length) pick(digit - 1);
      else card.el.querySelector<HTMLInputElement>(".other-input")?.focus();
    }
  }

  // Pi Web focuses the frame once the card is ready; a focus() made before that did not take.
  function onFrameFocus() {
    if (card.waiting && !card.tool.result && document.activeElement === document.body) {
      card.el.querySelector<HTMLElement>(".options [data-index]")?.focus();
    }
  }

  document.addEventListener("keydown", onKey);
  window.addEventListener("focus", onFrameFocus);
  focusAfterRender = card.waiting ? 0 : null;
  render();

  return {
    update(next: Card) {
      const wasWaiting = card.waiting;
      card = next;
      if (card.waiting && !wasWaiting) focusAfterRender = 0;
      render();
    },
    dispose() {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("focus", onFrameFocus);
      style.remove();
    },
  };
}
