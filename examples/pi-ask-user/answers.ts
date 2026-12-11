// The questions and answers both halves agree on. The web card (web/ask-user.ts) is one
// self-contained file, so it keeps its own copy of these shapes.

export interface QuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

/** One question's answer: the options picked, in their order, and the person's own words. */
export interface Answer {
  selected: string[];
  other?: string;
}

export const MAX_OTHER_CHARS = 2000;

/** The note field's cap: the person's optional words below the questions (web card). */
export const MAX_NOTE_CHARS = 2000;

/** The web card's done value: its answers, plus the optional note from the field below. */
export interface CardReply {
  answers: Answer[];
  note?: string;
}

/**
 * The reply either half hands over: the TUI questionnaire resolves a plain Answer[], the web
 * card may wrap one with its bottom note. Both normalize here, so the extension reads one
 * shape; anything malformed counts as no answer.
 */
export function parseCardReply(
  questions: readonly Question[],
  value: unknown,
): { answers?: Answer[]; note?: string } {
  const wrapped = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as { answers?: unknown; note?: unknown }
    : { answers: value };
  const note = typeof wrapped.note === "string" ? wrapped.note.trim().slice(0, MAX_NOTE_CHARS) : "";
  return { answers: normalizeAnswers(questions, wrapped.answers), ...(note ? { note } : {}) };
}

/** Why these questions cannot be asked, for the model to fix; undefined when they can. */
export function questionsProblem(questions: readonly Question[]): string | undefined {
  for (const [index, question] of questions.entries()) {
    const labels = question.options.map((option) => option.label.trim());
    if (labels.some((label) => !label)) return `Question ${index + 1} has an option without a label.`;
    if (new Set(labels).size !== labels.length) return `Question ${index + 1} repeats an option label.`;
  }
  return undefined;
}

/**
 * An answer from the TUI or the web card, checked against its questions: only their own
 * option labels, at least one choice each, and one at most where only one may be picked.
 * The card's answer comes from the browser, so anything else counts as no answer.
 */
export function normalizeAnswers(questions: readonly Question[], value: unknown): Answer[] | undefined {
  if (!Array.isArray(value) || value.length !== questions.length) return undefined;
  const answers: Answer[] = [];
  for (const [index, question] of questions.entries()) {
    const raw: unknown = value[index];
    if (!raw || typeof raw !== "object") return undefined;
    const { selected, other } = raw as { selected?: unknown; other?: unknown };
    if (selected !== undefined && !Array.isArray(selected)) return undefined;
    const picked = selected ?? [];
    const labels = question.options.map((option) => option.label);
    if (!picked.every((label) => typeof label === "string" && labels.includes(label))) return undefined;
    const ordered = labels.filter((label) => picked.includes(label));
    const text = typeof other === "string" ? other.trim().slice(0, MAX_OTHER_CHARS) : "";
    const count = ordered.length + (text ? 1 : 0);
    if (count === 0 || (!question.multiSelect && count > 1)) return undefined;
    answers.push(text ? { selected: ordered, other: text } : { selected: ordered });
  }
  return answers;
}

export const DECLINED = "The user declined to answer the questions.";

/** The tool result the model reads: the answers, plus the note when the person wrote one. */
export function formatAnswers(questions: readonly Question[], answers: readonly Answer[], note?: string): string {
  const lines = questions.map((question, index) => {
    const answer = answers[index];
    const parts = [...answer.selected];
    if (answer.other) parts.push(`(own words) ${JSON.stringify(answer.other)}`);
    return `- ${question.question} → ${parts.join("; ")}`;
  });
  const body = `The user answered:\n${lines.join("\n")}`;
  return note ? `${body}\nNote: ${note}` : body;
}
