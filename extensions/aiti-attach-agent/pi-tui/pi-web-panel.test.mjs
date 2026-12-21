/**
 * pi-web-panel — the /web setup form and running panel as terminal components:
 * field navigation, enum cycling, inline editing with completion, live preview,
 * outcome callbacks, and width safety on a narrow terminal.
 *
 * Run: node --test extensions/aiti-attach-agent/pi-tui/pi-web-panel.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

const { SetupPanel, RunningPanel } = await import("./pi-web-panel.ts");

const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };

const initial = {
  mode: "attach",
  target: "reuse",
  address: "http://127.0.0.1:3000",
  port: "3000",
  domain: "",
  scheme: "http",
  open: true,
  extra: "--port 3000",
};

function setup(overrides = {}) {
  const outcomes = [];
  const panel = new SetupPanel(theme, {
    initial: { ...initial, ...(overrides.initial ?? {}) },
    probe: { reachable: "http://127.0.0.1:3000", checked: ["http://127.0.0.1:3000"] },
    sessionLabel: "s1 · pi 0",
    buildPreview: (v) => `/web --${v.mode} ${v.address} ${v.open ? "--open" : "--no-open"} ${v.extra}`,
    completions: (field, prefix) => {
      if (field === "address") return ["http://127.0.0.1:3000", "http://127.0.0.1:30142"].filter((u) => u.startsWith(prefix));
      if (field === "port") return ["3000", "30142"].filter((p) => p.startsWith(prefix));
      if (field === "domain") return ["127.0.0.1", "pi.example.com"].filter((h) => h.startsWith(prefix));
      return [];
    },
    ...overrides.options,
  }, (outcome) => outcomes.push(outcome));
  return { panel, outcomes };
}

const text = (panel, width = 80) => panel.render(width).join("\n");

test("renders every field, the probe line and the live preview", () => {
  const { panel } = setup();
  const out = text(panel);
  for (const needle of ["启动方式", "目标", "地址", "浏览器", "附加参数", "将执行", "http://127.0.0.1:3000", "--port 3000"]) {
    assert.ok(out.includes(needle), `missing ${needle}`);
  }
});

test("up/down moves the focus, left/right flips enums", () => {
  const { panel } = setup();
  panel.handleInput("\u001b[B"); // down → target
  panel.handleInput("\u001b[C"); // right → flip target
  assert.ok(text(panel).includes("新起"));
  panel.handleInput("\u001b[A"); // up → mode
  panel.handleInput("\u001b[D"); // left → flip mode
  assert.ok(text(panel).includes("takeover 下不适用"));
});

test("a focused text row types inline; Enter starts mid-typing", () => {
  const { panel, outcomes } = setup();
  panel.handleInput("\u001b[B"); // target
  panel.handleInput("\u001b[B"); // address → typing state right away
  panel.handleInput("x");
  panel.handleInput("\r");      // Enter always starts — no confirm step
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].action, "start");
  assert.equal(outcomes[0].values.address, "http://127.0.0.1:3000x");
});

test("Enter starts from an enum row without moving anywhere", () => {
  const { panel, outcomes } = setup();
  panel.handleInput("\u001b[B"); // target (enum row)
  panel.handleInput("\r");       // start right there
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].action, "start");
});

test("typing lands in the focused row; escape cancels the form", () => {
  const { panel, outcomes } = setup();
  panel.handleInput("\u001b[B");
  panel.handleInput("\u001b[B"); // address
  panel.handleInput("zzz");      // typed inline
  assert.ok(text(panel).includes("http://127.0.0.1:3000zzz"));
  panel.handleInput("\u001b");
  assert.equal(outcomes[0].action, "cancel");
});

test("a text row takes s and r as characters; enum rows keep the shortcuts", () => {
  const textRow = setup();
  for (let i = 0; i < 7; i++) textRow.panel.handleInput("\u001b[B"); // → extra
  textRow.panel.handleInput("s");
  textRow.panel.handleInput("r");
  assert.equal(textRow.outcomes.length, 0, "no save/reset while typing into a text row");
  assert.ok(text(textRow.panel).includes("--port 3000sr"), "s/r must land in the extra args");
});

test("tab completes the address from the provided completions", () => {
  const { panel, outcomes } = setup({ initial: { address: "http://127.0.0.1:30" } });
  panel.handleInput("\u001b[B");
  panel.handleInput("\u001b[B"); // address → typing
  panel.handleInput("\t");      // first candidate
  panel.handleInput("\r");      // start
  assert.equal(outcomes[0].values.address, "http://127.0.0.1:3000");
});

test("s saves, r resets, escape cancels", () => {
  const a = setup();
  a.panel.handleInput("s");
  assert.equal(a.outcomes[0].action, "save");
  const b = setup();
  b.panel.handleInput("r");
  assert.equal(b.outcomes[0].action, "reset");
  const c = setup();
  c.panel.handleInput("\u001b");
  assert.equal(c.outcomes[0].action, "cancel");
});

test("an unreachable address is flagged in reuse mode", () => {
  const { panel } = setup({ options: { probe: { checked: ["http://127.0.0.1:3000"] } } });
  assert.ok(text(panel).includes("不可达"), "reuse + checked-but-unreachable must warn");
});

test("port cycles through the completion candidates with left/right", () => {
  const { panel } = setup();
  panel.handleInput("\u001b[B"); // target
  panel.handleInput("\u001b[B"); // address
  panel.handleInput("\u001b[B"); // port
  panel.handleInput("\u001b[C");
  assert.ok(text(panel).includes("30142"), "port should move to the next candidate");
});

test("a focused text row lists its candidates under the row", () => {
  const { panel } = setup({ initial: { address: "http://127.0.0.1:30" } });
  panel.handleInput("\u001b[B"); // target
  panel.handleInput("\u001b[B"); // address → typing
  const out = text(panel);
  assert.ok(out.includes("http://127.0.0.1:3000"));
  assert.ok(out.includes("http://127.0.0.1:30142"));
});

test("tab cycles through the candidates", () => {
  const { panel, outcomes } = setup({ initial: { address: "http://127.0.0.1:30" } });
  panel.handleInput("\u001b[B");
  panel.handleInput("\u001b[B"); // address → typing
  panel.handleInput("\t");      // first candidate
  panel.handleInput("\t");      // second candidate
  panel.handleInput("\r");      // start
  assert.equal(outcomes[0].values.address, "http://127.0.0.1:30142");
});

test("scheme is an enum row; domain is edited as text", () => {
  const { panel } = setup();
  for (let i = 0; i < 5; i++) panel.handleInput("\u001b[B"); // mode→target→address→port→domain→scheme
  panel.handleInput("\u001b[C"); // flip scheme
  assert.ok(text(panel).includes("https"));
});

test("every rendered line fits the requested width", () => {
  const { panel } = setup({ initial: { extra: "--base https://an.example.host:8443/dev --domain an.example.host --scheme https" } });
  for (const width of [80, 60, 44]) {
    for (const line of panel.render(width)) assert.ok(visibleWidth(line) <= width, `line wider than ${width}: ${visibleWidth(line)}`);
  }
});

test("a fixed install footer with the docs site sits at the bottom of the setup form", () => {
  const { panel } = setup({ options: { installCmd: "npm install -g @aiti-ai/pi-web" } });
  const out = text(panel);
  assert.ok(out.includes("npm install -g @aiti-ai/pi-web"), "footer must show the install command");
  assert.ok(out.includes("--base"), "footer must mention the remote-reuse flag");
  assert.ok(out.includes("https://aiti.pw"), "footer must show the docs site");
  // The footer is the last content inside the box: within the final three rows
  // (wrapping may split it) and nothing but the bottom border after it.
  const rows = panel.render(80);
  const tail = rows.slice(-3).join("\n");
  assert.ok(tail.includes("aiti.pw"), `footer must be at the bottom, got: ${JSON.stringify(rows.slice(-4))}`);
});

test("the install footer renders the bun variant when the caller passes it", () => {
  const { panel } = setup({ options: { installCmd: "bun install -g @aiti-ai/pi-web" } });
  assert.ok(text(panel).includes("bun install -g @aiti-ai/pi-web"));
});

test("without installCmd no install footer is rendered", () => {
  const { panel } = setup();
  assert.ok(!text(panel).includes("aiti.pw"), "footer must be opt-in for the pure component");
});

test("running panel lists status and actions, Enter returns the selected action", () => {
  const actions = [];
  const panel = new RunningPanel(theme, {
    info: { url: "http://127.0.0.1:3000/?session=x", socket: "/tmp/aiti.sock", pages: 2, queue: "bound", idle: "8m" },
  }, (action) => actions.push(action));
  const out = text(panel);
  for (const needle of ["http://127.0.0.1:3000/?session=x", "/tmp/aiti.sock", "2 个已连接", "打开浏览器", "停止桥"]) {
    assert.ok(out.includes(needle), `missing ${needle}`);
  }
  panel.handleInput("\u001b[B");
  panel.handleInput("\r");
  assert.deepEqual(actions, ["show-url"]);
  panel.handleInput("\u001b");
  assert.deepEqual(actions, ["show-url", "close"]);
});
