// tui_probe's web card (ADR 0008). One self-contained module for a sandboxed frame: no
// imports, erasable TypeScript only, nothing newer than old Safari (16.2) parses. The probe
// claims this file so `/tui-probe claim-list` exercises the branch where a card and the
// extension's own ANSI panel compete for the same parked request.

type Card = {
  el: HTMLElement;
  tool?: { toolCallId?: string; status?: "running" | "done" | "error"; args?: unknown };
  props?: unknown;
  waiting: boolean;
  locale?: string;
  done(value: unknown): boolean;
  cancel(): boolean;
  message?(message: unknown): boolean;
};

const CSS = `
.probe-card { display: flex; flex-direction: column; gap: 10px; }
.probe-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.probe-title { font-weight: 600; font-size: 13px; }
.probe-kind { font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
.probe-body { font-size: 12px; color: var(--text-muted); line-height: 1.5; margin: 0; }
.probe-row { display: flex; gap: 8px; flex-wrap: wrap; }
.probe-btn { font: inherit; font-size: 12px; padding: 6px 12px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg-panel); color: var(--text); cursor: pointer; }
.probe-btn:hover { background: var(--bg-hover); }
.probe-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.probe-btn.primary { border-color: var(--accent); background: var(--accent); color: var(--accent-contrast, #fff); }
.probe-note { font-size: 11px; color: var(--text-dim); margin: 0; }
`;

export default function probeCard(initial: Card) {
  let card = initial;

  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);

  const root = document.createElement("div");
  root.className = "probe-card";
  card.el.append(root);

  const kind = () => {
    const args = card.tool?.args;
    if (args && typeof args === "object" && typeof (args as { case?: unknown }).case === "string") {
      return String((args as { case: string }).case);
    }
    if (card.props && typeof card.props === "object" && typeof (card.props as { case?: unknown }).case === "string") {
      return String((card.props as { case: string }).case);
    }
    return "claim-list";
  };

  function render() {
    root.textContent = "";
    const head = document.createElement("div");
    head.className = "probe-head";
    const title = document.createElement("span");
    title.className = "probe-title";
    title.textContent = "tui_probe · web card";
    const which = document.createElement("span");
    which.className = "probe-kind";
    which.textContent = `${kind()}${card.waiting ? " · waiting" : " · settled"}`;
    head.append(title, which);

    const body = document.createElement("p");
    body.className = "probe-body";
    body.textContent = card.waiting
      ? "This card answered the request the probe parked. Without it you would be looking at the extension's ANSI panel instead."
      : "Answered — the request is settled.";

    const row = document.createElement("div");
    row.className = "probe-row";
    const answer = document.createElement("button");
    answer.type = "button";
    answer.className = "probe-btn primary";
    answer.textContent = "Answer from the card";
    answer.disabled = !card.waiting;
    answer.addEventListener("click", () => card.done({ answeredBy: "web-card", at: Date.now() }));
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "probe-btn";
    cancel.textContent = "Cancel";
    cancel.disabled = !card.waiting;
    cancel.addEventListener("click", () => card.cancel());
    row.append(answer, cancel);

    const note = document.createElement("p");
    note.className = "probe-note";
    note.textContent = "A card that fails to load falls back to the ANSI panel for the same request.";

    root.append(head, body, row, note);
  }

  render();

  return {
    update(next: Card) {
      card = next;
      render();
    },
    dispose() {
      style.remove();
      root.remove();
    },
  };
}
