// The ask_user web card (examples/pi-ask-user/web/ask-user.ts), rendered against a minimal DOM shim.
//
// Contract:
//   - answered: the recap line (✓ + answers) with the note badge; expanded shows the questions;
//   - declined (details.answers === null): the ✕ line KEEPS the questions and their options —
//     a bare "declined" line hides what was actually asked;
//   - error (a cancelled / failed call): the error text, then the questions, same as declined;
//   - the card speaks the page's locale (zh* reads the Chinese table).
import assert from "node:assert/strict";
import test from "node:test";

/** A node that holds children or a text leaf — enough for the card's render path. */
class Shard {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.className = "";
    this.dataset = {};
    this.style = {};
    this.attributes = {};
  }

  get textContent() {
    return textOf(this);
  }

  set textContent(value) {
    this.childNodes = [String(value)];
  }

  append(...nodes) {
    this.childNodes.push(...nodes);
  }

  appendChild(node) {
    this.childNodes.push(node);
    return node;
  }

  replaceChildren(...nodes) {
    this.childNodes = nodes;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  querySelector() {
    return null;
  }

  querySelectorAll() {
    return [];
  }

  remove() {}
}

function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (!(node instanceof Shard)) return "";
  return node.childNodes.map(textOf).filter(Boolean).join(" ");
}

/** Every element of the tree, depth first (the assertions look at tags/classes). */
function elementsOf(node, out = []) {
  if (!(node instanceof Shard)) return out;
  out.push(node);
  for (const child of node.childNodes) elementsOf(child, out);
  return out;
}

function installDom() {
  const listeners = { document: [], window: [] };
  const document = {
    head: new Shard("head"),
    body: new Shard("body"),
    activeElement: null,
    createElement: (tag) => new Shard(tag),
    addEventListener(type, fn) { listeners.document.push([type, fn]); },
    removeEventListener() {},
  };
  const window = {
    addEventListener(type, fn) { listeners.window.push([type, fn]); },
    removeEventListener() {},
    setTimeout,
    clearInterval,
    setInterval,
  };
  Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true, writable: true });
  return { document, listeners };
}

const { default: askUserCard } = await import("../examples/pi-ask-user/web/ask-user.ts");

const QUESTIONS = [
  {
    question: "Which database should the service use?",
    header: "Database",
    options: [
      { label: "PostgreSQL", description: "Relational, strong consistency" },
      { label: "SQLite", description: "Single file, zero setup" },
    ],
  },
  {
    question: "Which extras?",
    header: "Extras",
    multiSelect: true,
    options: [
      { label: "Search", description: "Full-text search" },
      { label: "Export", description: "CSV export" },
    ],
  },
];

/** Mount the card in its final state (status + result details) and hand back the root element. */
function mount({ status, details, content, locale, waiting = false }) {
  installDom();
  const el = new Shard("div");
  askUserCard({
    el,
    tool: {
      toolCallId: "call-1",
      args: { questions: QUESTIONS },
      status,
      ...(status === "running" ? {} : { result: { content: content ?? [], details } }),
    },
    waiting,
    locale,
    done: () => true,
    cancel: () => true,
  });
  return el;
}

test("declined card keeps the questions and their options", () => {
  const el = mount({ status: "done", details: { questions: QUESTIONS, answers: null }, locale: "zh-CN" });
  const text = textOf(el);
  assert.match(text, /已取消/, "the declined state stays visible");
  for (const question of QUESTIONS) {
    assert.ok(text.includes(question.question), `question kept on a declined card: ${question.question}`);
    for (const option of question.options) {
      assert.ok(text.includes(option.label), `option kept on a declined card: ${option.label}`);
    }
  }
  const asked = elementsOf(el).find((node) => node.className === "asked");
  assert.ok(asked, "questions sit in the asked list");
  assert.equal(asked.tagName, "DL");
});

test("declined card speaks the page's locale", () => {
  const zh = mount({ status: "done", details: { questions: QUESTIONS, answers: null }, locale: "zh-CN" });
  assert.match(textOf(zh), /已取消/);
  const en = mount({ status: "done", details: { questions: QUESTIONS, answers: null }, locale: "en" });
  assert.match(textOf(en), /Declined/);
  assert.ok(!textOf(en).includes("已取消"), "no Chinese state string on an English page");
});

test("a cancelled call (error result) still shows what was asked", () => {
  const el = mount({
    status: "error",
    content: [{ type: "text", text: "Cancelled (agent stopped)" }],
    details: { questions: QUESTIONS, answers: null },
    locale: "en",
  });
  const text = textOf(el);
  assert.match(text, /Cancelled \(agent stopped\)/);
  assert.ok(text.includes(QUESTIONS[0].question), "questions listed under the error text");
});

test("answered card keeps the recap, the note and the questions", () => {
  const details = {
    questions: QUESTIONS,
    answers: [{ selected: ["SQLite"] }, { selected: ["Search", "Export"] }],
    note: "no strong consistency requirement",
  };
  const el = mount({ status: "done", details, locale: "zh-CN" });
  const text = textOf(el);
  assert.ok(text.includes("SQLite") && text.includes("Search") && text.includes("Export"), "the answers stay readable");
  assert.ok(text.includes("Which database should the service use?"), "the question itself stays on the card");
  assert.ok(text.includes("补充说明") && text.includes("no strong consistency requirement"), "the note is under Notes");
  const checked = elementsOf(el).filter((node) => node.attributes?.["aria-checked"] === "true");
  assert.ok(checked.length >= 2, "the picked options are marked as answered");
});