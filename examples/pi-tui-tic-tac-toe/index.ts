// pi-tui-tic-tac-toe: a playable game in ONE `ctx.ui.custom` panel — no web card, no
// client module, no network. It exists to answer a single question with evidence: can the
// ANSI fallback path carry a real, stateful, repeatedly-redrawn UI in the browser (and in
// a terminal) well enough to actually play something?
//
// Run: /tictactoe (or the tictactoe tool). You are X, the board plays O.
//
// Every key and every redraw is appended to TTT_LOG, so "the panel ignored my key" and
// "the panel never got my key" stay distinguishable after the fact.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const TTT_LOG = process.env.PI_TUI_TTT_LOG ?? join(tmpdir(), "pi-tui-ttt", "game.log");

function record(event: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(TTT_LOG), { recursive: true });
    appendFileSync(TTT_LOG, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event })}\n`);
  } catch {
    // A game must never take the session down with it.
  }
}

const LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

type Cell = "" | "X" | "O";

const cellName = (i: number): string => `${"abc"[Math.floor(i / 3)]}${(i % 3) + 1}`;

/** The board as one string: what the log records and the tests compare. */
function boardString(board: readonly Cell[]): string {
  return board.map((c) => c || ".").join("");
}

function winnerOf(board: readonly Cell[]): Cell | null {
  for (const [a, b, c] of LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
  }
  return null;
}

const full = (board: readonly Cell[]): boolean => board.every((c) => c !== "");

/** O's move: take a win, block a loss, then the middle, a corner, a side. No randomness —
 *  the same board always produces the same reply, which is what makes the test repeatable. */
function computerMove(board: readonly Cell[]): number {
  const empties = board.map((c, i) => (c === "" ? i : -1)).filter((i) => i >= 0);
  const find = (mark: Cell): number | null => {
    for (const [a, b, c] of LINES) {
      const trio = [a, b, c];
      const mine = trio.filter((i) => board[i] === mark).length;
      const empty = trio.filter((i) => board[i] === "").length;
      if (mine === 2 && empty === 1) return trio.find((i) => board[i] === "") ?? null;
    }
    return null;
  };
  return find("O") ?? find("X") ?? (board[4] === "" ? 4 : null) ?? [0, 2, 6, 8].find((i) => board[i] === "") ?? empties[0] ?? -1;
}

class TicTacToe implements Component {
  private board: Cell[] = Array<Cell>(9).fill("");
  private cursor = 4;
  private status = "your move (X)";
  private over = false;
  private closed = false;
  private moves = 0;

  constructor(
    private readonly theme: { fg?: (color: string, text: string) => string; bold?: (text: string) => string } | null,
    private readonly requestRender: () => void,
    private readonly done: (value: unknown) => void,
  ) {}

  private paint(color: string, text: string): string {
    const fg = this.theme?.fg;
    return typeof fg === "function" ? fg.call(this.theme, color, text) : text;
  }

  /** One cell: the cursor's cell keeps brackets, everything else is padded to the same width. */
  private cell(i: number): string {
    const mark = this.board[i];
    const focus = i === this.cursor && !this.over;
    if (focus) return this.paint("accent", `[${mark || " "}]`);
    return ` ${mark || "."} `;
  }

  render(width: number): string[] {
    record({ event: "render", board: boardString(this.board), cursor: this.cursor, over: this.over, status: this.status, width });
    const title = "tic-tac-toe";
    const help = "arrows move · Enter place · n new · Esc quit";
    const out: string[] = [this.paint("accent", title), "-".repeat(Math.max(12, Math.min(width, Math.max(title.length, help.length))))];
    for (let row = 0; row < 3; row += 1) {
      out.push(`  ${"abc"[row]}   ${this.cell(row * 3)}  ${this.cell(row * 3 + 1)}  ${this.cell(row * 3 + 2)}`);
    }
    out.push("");
    out.push(this.paint(this.over ? "accent" : "dim", `  ${this.status}`));
    out.push(this.paint("dim", `  ${help}`));
    return out;
  }

  invalidate(): void {
    this.requestRender();
  }

  private get turn(): "X" | "O" {
    return this.moves % 2 === 0 ? "X" : "O";
  }

  private place(): void {
    if (this.over || this.board[this.cursor]) return;
    this.board[this.cursor] = "X";
    this.moves += 1;
    record({ event: "place", who: "X", at: cellName(this.cursor), board: boardString(this.board) });
    if (this.finish()) return;
    const reply = computerMove(this.board);
    if (reply >= 0) {
      this.board[reply] = "O";
      this.moves += 1;
      record({ event: "place", who: "O", at: cellName(reply), board: boardString(this.board) });
      if (this.finish()) return;
    }
    this.status = "your move (X)";
  }

  /** Ends the game when it is over; returns true when it did. */
  private finish(): boolean {
    const winner = winnerOf(this.board);
    if (winner) {
      this.over = true;
      this.status = winner === "X" ? "X wins — press n for a new game" : "O wins — press n for a new game";
      return true;
    }
    if (full(this.board)) {
      this.over = true;
      this.status = "draw — press n for a new game";
      return true;
    }
    return false;
  }

  private reset(): void {
    this.board = Array<Cell>(9).fill("");
    this.cursor = 4;
    this.moves = 0;
    this.over = false;
    this.status = "your move (X)";
    record({ event: "reset" });
  }

  handleInput(data: string): void {
    record({ event: "key", data, hex: Buffer.from(data, "utf8").toString("hex"), board: boardString(this.board), cursor: this.cursor });
    if (data === "q" || data === "\x03" || data === "\x1b") {
      this.closed = true;
      this.done({ board: boardString(this.board), moves: this.moves });
      return;
    }
    if (data === "n") {
      this.reset();
      this.requestRender();
      return;
    }
    const move = (delta: number): void => {
      const row = Math.floor(this.cursor / 3);
      const col = this.cursor % 3;
      const nextRow = (row + Math.floor(delta / 3) + 3) % 3;
      const nextCol = (col + (delta % 3) + 3) % 3;
      this.cursor = nextRow * 3 + nextCol;
      this.requestRender();
    };
    if (matchesKey(data, Key.up) || data === "k") return move(-3);
    if (matchesKey(data, Key.down) || data === "j") return move(3);
    if (matchesKey(data, Key.left) || data === "h") return move(-1);
    if (matchesKey(data, Key.right) || data === "l") return move(1);
    if (matchesKey(data, Key.enter) || data === "\r" || data === "\n" || data === " ") {
      this.place();
      this.requestRender();
      return;
    }
  }

  dispose(): void {
    record({ event: this.closed ? "done" : "dispose-unclosed", board: boardString(this.board) });
  }
}

export default function ticTacToe(pi: ExtensionAPI) {
  const play = async (ctx: any): Promise<unknown> =>
    await ctx.ui.custom((tui: any, theme: any, _kb: unknown, done: (v: unknown) => void) => {
      record({ event: "open", mode: ctx?.mode, cwd: ctx?.cwd, themeKeys: theme ? Object.keys(theme) : null });
      return new TicTacToe(theme, () => tui.requestRender(), done);
    });

  pi.registerTool({
    name: "tictactoe",
    label: "Tic-tac-toe",
    description: "Play tic-tac-toe in a terminal UI panel (arrow keys, Enter, n, Esc). You are X.",
    parameters: Type.Object({}),
    async execute(_toolCallId: string, _params: unknown, _signal: unknown, _onUpdate: unknown, ctx: unknown) {
      const value = await play(ctx);
      record({ event: "tool-result", value });
      return { content: [{ type: "text", text: `tictactoe → ${JSON.stringify(value)}` }], details: { value } };
    },
  });

  pi.registerCommand("tictactoe", {
    description: "Play tic-tac-toe in a terminal UI panel (arrows move, Enter places, n restarts, Esc quits)",
    handler: async (_args: string, ctx: any) => {
      const value = await play(ctx);
      record({ event: "command-result", value });
      if (value !== undefined && typeof ctx?.ui?.notify === "function") {
        ctx.ui.notify(`tictactoe: ${JSON.stringify(value)}`, "info");
      }
    },
  });
}
