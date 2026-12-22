/**
 * session-manager - display helpers for the running-sessions dropdown.
 *
 * Pure functions only (no host shim, no React): origin of a row, stage label /
 * tone, attention rules, small hints and the shell-command summary behind the
 * bash chip. Unit-testable with Node's type stripping directly.
 */

export type RunStage =
  | "starting"
  | "thinking"
  | "responding"
  | "tool"
  | "awaiting"
  | "compacting"
  | "retrying"
  | "running";

export interface RunPendingUi {
  id: string;
  kind: string;
  title?: string;
}

export interface RunQueue {
  steering: string[];
  followUp: string[];
}

/** Wire-compatible subset of the server's RunActivityView (see server/run-activity.ts). */
export interface RunActivityLike {
  sessionId: string;
  stage: string;
  tool?: string;
  /** Raw command of the first running tool; the chip parses it (see stageLabel). */
  toolCommand?: string;
  tools?: string[];
  input?: string;
  inputAt?: number;
  pending?: RunPendingUi[];
  queue?: RunQueue;
  queued?: number;
  startedAt?: number;
  updatedAt?: number;
}

export type OriginKey = "web" | "tui" | "rpc" | "sub" | "side";

export interface SessionOrigin {
  key: OriginKey;
  /** English fallback used when the i18n key is missing. */
  fallback: string;
}

const STAGES: ReadonlySet<string> = new Set([
  "starting", "thinking", "responding", "tool", "awaiting", "compacting", "retrying", "running",
]);

export function normalizeStage(stage: unknown): RunStage {
  return typeof stage === "string" && STAGES.has(stage) ? (stage as RunStage) : "running";
}

/**
 * Where a row comes from. External agents return null: their agent badge is
 * already the source. Relation wins over agent (a subagent row is a subagent
 * even when it runs through the pi backend).
 */
export function sessionOrigin(row: { relation?: { kind?: string }; agent?: string } | null | undefined, sourceKind?: string): SessionOrigin | null {
  const relation = row?.relation?.kind;
  if (relation === "subagent") return { key: "sub", fallback: "Sub" };
  if (relation === "side") return { key: "side", fallback: "Side" };
  const agent = typeof row?.agent === "string" ? row.agent : "";
  if (sourceKind === "bridge" || agent === "tui-bridge" || agent === "attach") return { key: "tui", fallback: "TUI" };
  if (agent === "pi" || agent === "spawn") return { key: "rpc", fallback: "RPC" };
  // Host says the session runs in a backend process: it is out-of-process even when
  // the agent annotation is missing. An external agent keeps only its badge.
  if (sourceKind === "handle") return agent ? null : { key: "rpc", fallback: "RPC" };
  if (sourceKind === "rpc") return { key: "web", fallback: "Web" };
  if (agent) return null; // external agent: the badge is the source
  // Old host without runningSources: keep the historical Web default.
  return { key: "web", fallback: "Web" };
}

/** The stage a running row shows: live activity first, then awaiting snapshot, then running. */
export function rowStage(activity: RunActivityLike | undefined, awaiting: boolean, running: boolean): RunStage {
  if (activity) return normalizeStage(activity.stage);
  if (awaiting) return "awaiting";
  return running ? "running" : "starting";
}

/**
 * Tool names whose input carries a shell command. Backends name the same tool
 * differently (pi: bash, Claude/ACP: Bash, Gemini: run_shell_command, ...), so
 * match case-insensitively after stripping a multi-tool " +N" suffix.
 */
const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash", "shell", "sh", "zsh", "fish", "powershell", "pwsh", "cmd",
  "exec", "execute", "terminal", "run_command", "run_shell_command",
  "execute_command", "shell_command", "bash_command",
]);

export function isShellToolName(tool?: string): boolean {
  if (!tool) return false;
  return SHELL_TOOL_NAMES.has(tool.replace(/ \+\d+$/, "").toLowerCase());
}

/** i18n key for a stage, or the command name for the tool stage. */
export function stageLabel(stage: RunStage, tool?: string, command?: string): { key?: string; text?: string } {
  if (stage === "tool") {
    const detail = command && isShellToolName(tool) ? summarizeShellCommand(command).primary : undefined;
    return { text: detail || tool || "tool" };
  }
  return { key: `sm.stage.${stage}` };
}

const TONES: Record<string, { color: string; background: string; border: string }> = {
  awaiting: { color: "var(--warn, #b45309)", background: "rgba(245,158,11,0.12)", border: "rgba(245,158,11,0.38)" },
  tool: { color: "var(--accent, #1d4ed8)", background: "rgba(37,99,235,0.10)", border: "rgba(37,99,235,0.30)" },
  responding: { color: "var(--ok, #15803d)", background: "rgba(34,197,94,0.10)", border: "rgba(34,197,94,0.30)" },
  thinking: { color: "#6d28d9", background: "rgba(139,92,246,0.10)", border: "rgba(139,92,246,0.30)" },
  compacting: { color: "var(--accent, #0e7490)", background: "rgba(6,182,212,0.10)", border: "rgba(6,182,212,0.30)" },
  retrying: { color: "var(--danger, #b91c1c)", background: "rgba(239,68,68,0.10)", border: "rgba(239,68,68,0.30)" },
  running: { color: "var(--text-muted, #6b6b66)", background: "rgba(107,114,128,0.08)", border: "rgba(107,114,128,0.24)" },
  starting: { color: "var(--text-muted, #6b6b66)", background: "rgba(107,114,128,0.08)", border: "rgba(107,114,128,0.24)" },
};

export function stageTone(stage: RunStage): { color: string; background: string; border: string } {
  return TONES[stage] ?? TONES.running;
}

/**
 * Whether a row deserves attention. A live activity entry is authoritative
 * (pending can clear at once); the awaiting snapshot is only the fallback for
 * rows without activity (external / TUI sessions).
 */
export function needsAttention(
  id: string,
  activity: RunActivityLike | undefined,
  awaiting: ReadonlySet<string>,
): boolean {
  if (activity) return (activity.pending?.length ?? 0) > 0;
  return awaiting.has(String(id));
}

/**
 * Verified current session id from a host session snapshot (pi-web.session).
 * Only an "active" snapshot counts: while resolving, the URL id is unverified.
 */
export function currentSessionId(snap: { phase?: string; sessionId?: string | null } | null | undefined): string | null {
  if (!snap || snap.phase !== "active") return null;
  return typeof snap.sessionId === "string" && snap.sessionId ? snap.sessionId : null;
}

/** Whether a row id is the current session (external "pi:" prefix tolerated). */
export function isCurrentSession(id: string, currentId: string | null | undefined): boolean {
  if (!currentId) return false;
  const bare = (v: unknown) => String(v ?? "").replace(/^pi:/, "");
  return bare(id) === bare(currentId);
}

/** Attention count over visible running rows (invisible running ids must not inflate it). */
export function attentionCount(
  running: Iterable<string>,
  visibleIds: ReadonlySet<string>,
  activities: ReadonlyMap<string, RunActivityLike>,
  awaiting: ReadonlySet<string>,
): number {
  let count = 0;
  for (const raw of running) {
    const id = String(raw);
    if (!visibleIds.has(id)) continue;
    if (needsAttention(id, activities.get(id), awaiting)) count++;
  }
  return count;
}

/** First pending UI as "kind: title" (or just the kind). */
export function pendingHint(activity: RunActivityLike | undefined): string {
  const first = activity?.pending?.[0];
  if (!first) return "";
  return first.title ? `${first.kind}: ${first.title}` : first.kind;
}

/** Extra pending count (the "+N" after the first one). */
export function pendingExtra(activity: RunActivityLike | undefined): number {
  return Math.max(0, (activity?.pending?.length ?? 0) - 1);
}

/** Queued texts for a tooltip; steer first, then follow-up. */
export function queueTexts(activity: RunActivityLike | undefined): string[] {
  return [...(activity?.queue?.steering ?? []), ...(activity?.queue?.followUp ?? [])];
}

/** Queued count (authoritative count from the server, else the texts we have). */
export function queuedCount(activity: RunActivityLike | undefined): number {
  if (typeof activity?.queued === "number") return activity.queued;
  return queueTexts(activity).length;
}

/** One-line tooltip preview of a raw command (whitespace collapsed, capped). */
export function commandPreview(command?: string, max = 200): string {
  if (!command) return "";
  const flat = command.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Third sidebar line for a running row: pending UI first, then the first queued
 * text, then the last user input. Empty when the row has nothing extra to say.
 */
export function runExtraLine(activity: RunActivityLike | undefined): string {
  const pending = pendingHint(activity);
  if (pending) return `⏳ ${pending}`;
  const queue = queueTexts(activity);
  if (queue.length) return `↳ ${queue[0]}`;
  if (activity?.input) return `› ${activity.input}`;
  return "";
}

/**
 * Stages worth a chip in a two-line sidebar row. Generic running/starting keep the
 * spinner: a chip only helps when it says what the session is actually doing.
 */
export function stageChipVisible(stage: RunStage): boolean {
  return stage !== "running" && stage !== "starting";
}

/** Row-level attention: a live activity entry is authoritative, awaiting is the fallback. */
export function rowNeedsAttention(activity: RunActivityLike | undefined, awaiting: boolean): boolean {
  if (activity) return (activity.pending?.length ?? 0) > 0;
  return awaiting;
}

/**
 * Stable per-row snapshot for `useSyncExternalStore`: an activity frame re-renders a
 * sidebar row only when its displayed run state changed.
 */
export function runViewSignature(
  activity: RunActivityLike | undefined,
  awaiting: boolean,
  sourceKind?: string,
): string {
  return JSON.stringify([
    activity?.stage ?? "",
    activity?.tool ?? "",
    activity?.toolCommand ?? "",
    activity?.pending?.map((p) => `${p.id}:${p.kind}:${p.title ?? ""}`) ?? [],
    activity?.queued ?? 0,
    activity?.queue?.steering ?? [],
    activity?.queue?.followUp ?? [],
    activity?.input ?? "",
    awaiting ? 1 : 0,
    sourceKind ?? "",
  ]);
}

/* ── shell command summary (bash chip: scp / node / grep) ── */

/**
 * Shell command summary: what a bash command line actually runs.
 *
 * The running-session chips show the current tool name; for the bash tool that
 * says nothing about the work in flight. This pure scanner tokenizes a command
 * (quotes, escapes, substitutions, comments, redirections, heredocs) and reports
 * the executables in execution order, skipping shell scaffolding (`cd`, `export`,
 * control-flow headers) and unwrapping launchers (`sudo`, `env`, `timeout`, ...).
 *
 * Display only: a misparse can never affect what runs. Unknown constructs are
 * skipped conservatively and the caller falls back to the tool name.
 */

export interface ShellCommandSummary {
  /** First meaningful executable, else the first non-assignment word (e.g. cd). */
  primary?: string;
  /** Ordered distinct executable names, capped. */
  commands: string[];
}

type Token =
  | { kind: "word"; value: string }
  | { kind: "op"; value: string; redirect?: boolean };

const MAX_COMMANDS = 8;

/** Reserved words and builtins that do not run a command on their own. */
const SCAFFOLDING = new Set([
  "cd", "pushd", "popd", "export", "set", "unset", "source", ".", ":", "true", "false",
  "test", "[", "[[", "]", "]]", "read", "wait", "trap", "ulimit", "umask", "local",
  "declare", "typeset", "shift", "exit", "return", "eval",
]);

/** Words worth showing when a command line has no real executable (cd /x). */
const FALLBACK_WORDS = new Set(["cd", "pushd", "popd"]);

const CONTROL = new Set([
  "for", "select", "while", "until", "if", "elif", "case", "function",
  "do", "then", "else", "fi", "done", "esac", "in", "!", "{", "}",
]);

/** Launchers whose own name is not the work; the wrapped command is. */
const WRAPPERS = new Set([
  "sudo", "env", "nohup", "time", "command", "exec", "builtin", "nice", "timeout", "stdbuf",
]);

/** Options that consume the following word (short and long forms). */
const WRAPPER_VALUE_OPTS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "-g", "-p", "-C", "-h", "-r", "-t", "-U", "-T", "-D", "-R", "--user", "--group", "--prompt", "--host", "--role", "--type", "--other-user", "--close-from", "--chdir"]),
  // env -u NAME / -C DIR / -S STRING consume the next word; without this the
  // unset variable's NAME was picked as the command (`env -u PI_WEB_DEV_DIST … npm run build` → PI_WEB_DEV_DIST).
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
};

const OPERATORS: ReadonlyArray<readonly [string, boolean]> = [
  ["&>>", true], ["<<<", true], ["&&", false], ["||", false], ["|&", false],
  [";;", false], [";&", false], [">>", true], ["<<-", true], ["<<", true],
  [">&", true], ["<&", true], ["&>", true], ["<>", true], [">|", true],
  [";", false], ["|", false], ["&", false], ["(", false], [")", false],
  ["<", true], [">", true],
];

function matchOperator(src: string, at: number): { value: string; redirect: boolean } | null {
  for (const [op, redirect] of OPERATORS) {
    if (src.startsWith(op, at)) return { value: op, redirect };
  }
  return null;
}

/** Skip a single-quoted run; returns the index after the closing quote. */
function skipSingle(src: string, start: number): number {
  const end = src.indexOf("'", start + 1);
  return end === -1 ? src.length : end + 1;
}

/** Read a double-quoted run, honoring escapes and nested substitutions. */
function readDoubleQuoted(src: string, start: number): { text: string; end: number } {
  let i = start + 1;
  let text = "";
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") {
      if (i + 1 < src.length) {
        text += src[i + 1];
        i += 2;
      } else i++;
      continue;
    }
    if (c === '"') return { text, end: i + 1 };
    if (c === "$" && src[i + 1] === "(") {
      const end = readBalancedParen(src, i + 1);
      text += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === "`") {
      const end = readBacktick(src, i);
      text += src.slice(i, end);
      i = end;
      continue;
    }
    text += c;
    i++;
  }
  return { text, end: i };
}

function readBacktick(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") { i += 2; continue; }
    if (src[i] === "`") return i + 1;
    i++;
  }
  return src.length;
}

/** Skip heredoc bodies starting at `start`; returns the index after the last body. */
function skipHeredocs(src: string, start: number, docs: Array<{ delim: string; stripTabs: boolean }>): number {
  let i = start;
  for (const doc of docs) {
    while (i <= src.length) {
      const nl = src.indexOf("\n", i);
      const line = nl === -1 ? src.slice(i) : src.slice(i, nl);
      i = nl === -1 ? src.length : nl + 1;
      if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delim) break;
      if (nl === -1) break;
    }
  }
  return i;
}

/** Read a `$( ... )` run; src[start] === "(" and the `$` sits at start - 1. */
function readBalancedParen(src: string, start: number): number {
  let i = start + 1;
  let depth = 1;
  const heredocs: Array<{ delim: string; stripTabs: boolean }> = [];
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'") { i = skipSingle(src, i); continue; }
    if (c === '"') { i = readDoubleQuoted(src, i).end; continue; }
    if (c === "`") { i = readBacktick(src, i); continue; }
    if (c === "<" && src[i + 1] === "<") {
      const stripTabs = src[i + 2] === "-";
      let j = i + (stripTabs ? 3 : 2);
      while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
      let delim = "";
      if (src[j] === "'" || src[j] === '"') {
        const quote = src[j++];
        while (j < src.length && src[j] !== quote) delim += src[j++];
        j++;
      } else {
        while (j < src.length && /[A-Za-z0-9_-]/.test(src[j])) delim += src[j++];
      }
      if (delim) heredocs.push({ delim, stripTabs });
      i = j;
      continue;
    }
    if (c === "\n") {
      i++;
      if (heredocs.length) {
        i = skipHeredocs(src, i, heredocs);
        heredocs.length = 0;
      }
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return src.length;
}

/** Read a `${ ... }` run; src[start] === "{". */
function readBalancedBrace(src: string, start: number): number {
  let i = start + 1;
  let depth = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'") { i = skipSingle(src, i); continue; }
    if (c === '"') { i = readDoubleQuoted(src, i).end; continue; }
    if (c === "`") { i = readBacktick(src, i); continue; }
    if (c === "$" && src[i + 1] === "(") { i = readBalancedParen(src, i + 1); continue; }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return src.length;
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  const heredocs: Array<{ delim: string; stripTabs: boolean }> = [];
  let heredocPending: { stripTabs: boolean } | null = null;
  let word = "";
  let inWord = false;
  let i = 0;

  const flush = () => {
    if (!inWord) return;
    tokens.push({ kind: "word", value: word });
    if (heredocPending) {
      heredocs.push({ delim: word, stripTabs: heredocPending.stripTabs });
      heredocPending = null;
    }
    word = "";
    inWord = false;
  };

  while (i < src.length) {
    const c = src[i];

    if (c === "\n") {
      flush();
      tokens.push({ kind: "op", value: "\n" });
      i++;
      if (heredocs.length) {
        i = skipHeredocs(src, i, heredocs);
        heredocs.length = 0;
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { flush(); i++; continue; }
    if (c === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\\") {
      inWord = true;
      if (i + 1 < src.length) {
        if (src[i + 1] === "\n") { i += 2; continue; }
        word += src[i + 1];
      }
      i += 2;
      continue;
    }
    if (c === "'") {
      inWord = true;
      const close = src.indexOf("'", i + 1);
      const stop = close === -1 ? src.length : close;
      word += src.slice(i + 1, stop);
      i = close === -1 ? src.length : close + 1;
      continue;
    }
    if (c === '"') {
      inWord = true;
      const read = readDoubleQuoted(src, i);
      word += read.text;
      i = read.end;
      continue;
    }
    if (c === "$" && src[i + 1] === "'") {
      inWord = true;
      let j = i + 2;
      while (j < src.length && src[j] !== "'") {
        if (src[j] === "\\" && j + 1 < src.length) { word += src[j + 1]; j += 2; }
        else word += src[j++];
      }
      i = j + 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      inWord = true;
      const end = readBalancedParen(src, i + 1);
      word += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === "$" && src[i + 1] === "{") {
      inWord = true;
      const end = readBalancedBrace(src, i + 1);
      word += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === "`") {
      inWord = true;
      const end = readBacktick(src, i);
      word += src.slice(i, end);
      i = end;
      continue;
    }
    // A file-descriptor prefix belongs to the redirection that follows it.
    if (!inWord && c >= "0" && c <= "9") {
      let j = i;
      while (j < src.length && src[j] >= "0" && src[j] <= "9") j++;
      if (src[j] === "<" || src[j] === ">") { i = j; continue; }
    }
    const op = matchOperator(src, i);
    if (op) {
      flush();
      tokens.push({ kind: "op", value: op.value, redirect: op.redirect });
      if (op.value === "<<" || op.value === "<<-") heredocPending = { stripTabs: op.value === "<<-" };
      i += op.value.length;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  flush();
  return tokens;
}

function isIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function baseName(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}

/** Inner command of a whole-word substitution, if the word is one. */
function substitutionInner(word: string): string | undefined {
  const match = /^\$\(([\s\S]*)\)$/.exec(word) ?? /^`([\s\S]*)`$/.exec(word);
  return match?.[1];
}

function isAssignment(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
}

/** Normalize one command word to a bare executable name (recursing into substitutions). */
function commandName(raw: string): string | undefined {
  const word = raw.trim();
  if (!word) return undefined;
  const substitution = substitutionInner(word);
  if (substitution !== undefined) return summarizeShellCommand(substitution).primary;
  if (word.startsWith("$") || isAssignment(word) || /^\d+$/.test(word)) return undefined;
  let name = baseName(word);
  name = name.replace(/^["']+|["']+$/g, "");
  if (!name || name === "." || name === "..") return undefined;
  // A quoted multi-word command (`watch 'git status'`): resolve the inner line.
  if (/\s/.test(name)) return summarizeShellCommand(name).primary;
  return name;
}

/** Skip a launcher and its options; returns the index of the wrapped command. */
function skipWrapper(words: string[], at: number): number {
  const name = baseName(words[at]);
  const valueOpts = WRAPPER_VALUE_OPTS[name] ?? new Set<string>();
  let i = at + 1;
  while (i < words.length && words[i].startsWith("-")) {
    const opt = words[i];
    if (!opt.includes("=") && valueOpts.has(opt)) i += 2;
    // Attached short-option value (`-uFOO`, `-uroot`): the value is in this word.
    else if (!opt.includes("=") && opt.length > 2 && !opt.startsWith("--") && valueOpts.has(opt.slice(0, 2))) i += 1;
    else i += 1;
  }
  if (name === "env") {
    while (i < words.length && isAssignment(words[i])) i++;
  }
  if (name === "timeout" && i < words.length) i++; // the duration operand
  return i;
}

export function summarizeShellCommand(command: string): ShellCommandSummary {
  const src = typeof command === "string" ? command : "";
  const commands: string[] = [];
  const fallback: string[] = [];
  const add = (name: string | undefined, into: string[]) => {
    if (name && !into.includes(name)) into.push(name);
  };

  let skipUntil: "do" | "then" | "esac" | null = null;

  const handleSegment = (words: string[]) => {
    if (!words.length) return;
    if (skipUntil) {
      // The closing keyword starts its own segment (`; do`, `; then`, `esac`).
      if (words[0] !== skipUntil) return;
      words = words.slice(1);
      skipUntil = null;
      if (!words.length) return;
    }
    let k = 0;
    while (k < words.length) {
      const word = words[k];
      const base = baseName(word);
      if (isAssignment(word)) {
        // `x=$(cmd)` runs cmd before anything else in the line: keep it as a
        // low-priority fallback so a real command later still wins.
        const value = word.slice(word.indexOf("=") + 1);
        const inner = substitutionInner(value);
        if (inner !== undefined) add(summarizeShellCommand(inner).primary, fallback);
        k++;
        continue;
      }
      if (CONTROL.has(base)) {
        if (base === "for" || base === "select" || base === "while" || base === "until") {
          skipUntil = "do";
          return;
        }
        if (base === "if" || base === "elif") { skipUntil = "then"; return; }
        if (base === "case") { skipUntil = "esac"; return; }
        if (base === "function") { k += 2; continue; }
        k++;
        continue;
      }
      if (WRAPPERS.has(base)) { k = skipWrapper(words, k); continue; }
      if (SCAFFOLDING.has(base)) {
        // Builtin arguments (cd /x, export FOO) are not commands.
        if (FALLBACK_WORDS.has(base)) add(base, fallback);
        return;
      }
      add(commandName(word), commands);
      return; // the rest of the segment is arguments
    }
  };

  const tokens = tokenize(src);
  let current: string[] = [];
  let skipTarget = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind === "op") {
      if (token.redirect) { skipTarget = true; continue; }
      // `name() {` is a function header, not a command.
      if (token.value === "(" && current.length === 1 && isIdentifier(current[0])) {
        current = [];
        skipTarget = false;
        while (i + 1 < tokens.length && !(tokens[i + 1].kind === "op" && tokens[i + 1].value === ")")) i++;
        i++;
        continue;
      }
      if (current.length) handleSegment(current);
      current = [];
      skipTarget = false;
      continue;
    }
    if (skipTarget) { skipTarget = false; continue; }
    current.push(token.value);
  }
  if (current.length) handleSegment(current);

  const list = commands.slice(0, MAX_COMMANDS);
  return { primary: list[0] ?? fallback[0], commands: list };
}
