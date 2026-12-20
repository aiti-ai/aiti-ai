/**
 * Backlog.md task file format: YAML frontmatter + Markdown sections.
 *
 * Parsing is tolerant (unknown keys and sections are kept), and rendering only
 * rewrites the parts a change names, so a file written by the CLI keeps its
 * unknown content after codehub edits it.
 */
import { readFileSync } from "node:fs";
import { parseDocument, Scalar, type Document } from "yaml";
import type {
  BacklogChecklistItem,
  BacklogComment,
  BacklogTask,
  BacklogTaskChanges,
} from "./types.ts";

export type BodySectionKey =
  | "description"
  | "acceptanceCriteria"
  | "definitionOfDone"
  | "plan"
  | "notes"
  | "comments"
  | "finalSummary";

type BodySection = {
  title: string;
  key: BodySectionKey | null;
  /** Lines from the heading through the BEGIN marker (or just the heading). */
  before: string[];
  content: string[];
  /** END marker and trailing blank lines. */
  after: string[];
};

export type ParsedTaskFile = {
  path: string;
  text: string;
  doc: Document;
  data: Record<string, unknown>;
  preamble: string[];
  sections: BodySection[];
  task: BacklogTask;
};

const SECTION_KEYS: Record<string, BodySectionKey> = {
  description: "description",
  "acceptance criteria": "acceptanceCriteria",
  "definition of done": "definitionOfDone",
  "implementation plan": "plan",
  "implementation notes": "notes",
  comments: "comments",
  "final summary": "finalSummary",
};

/** Canonical order used when a changed section does not exist yet. */
const SECTION_ORDER: BodySectionKey[] = [
  "description",
  "acceptanceCriteria",
  "definitionOfDone",
  "plan",
  "notes",
  "comments",
  "finalSummary",
];

const SECTION_TITLES: Record<BodySectionKey, string> = {
  description: "Description",
  acceptanceCriteria: "Acceptance Criteria",
  definitionOfDone: "Definition of Done",
  plan: "Implementation Plan",
  notes: "Implementation Notes",
  comments: "Comments",
  finalSummary: "Final Summary",
};

const MARKER_NAMES: Record<BodySectionKey, string> = {
  description: "SECTION:DESCRIPTION",
  acceptanceCriteria: "AC",
  definitionOfDone: "DOD",
  plan: "SECTION:PLAN",
  notes: "SECTION:NOTES",
  comments: "COMMENTS",
  finalSummary: "SECTION:FINAL_SUMMARY",
};

const BEGIN_RE = /^<!--\s*([A-Z_]+(?::[A-Z_]+)?):BEGIN\s*-->\s*$/;
const END_RE = /^<!--\s*([A-Z_]+(?::[A-Z_]+)?):END\s*-->\s*$/;

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function splitFrontmatter(text: string): { frontmatter: string; body: string } | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      return { frontmatter: lines.slice(1, i).join("\n"), body: lines.slice(i + 1).join("\n") };
    }
  }
  return null;
}

function sectionKeyOf(title: string): BodySectionKey | null {
  return SECTION_KEYS[title.trim().toLowerCase()] ?? null;
}

function parseSections(body: string): { preamble: string[]; sections: BodySection[] } {
  const lines = body.split(/\r?\n/);
  const preamble: string[] = [];
  const sections: BodySection[] = [];
  let current: { title: string; key: BodySectionKey | null; lines: string[] } | null = null;
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (current) sections.push(finishSection(current));
      current = { title: heading[1], key: sectionKeyOf(heading[1]), lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  if (current) sections.push(finishSection(current));
  return { preamble, sections };
}

function finishSection(input: { title: string; key: BodySectionKey | null; lines: string[] }): BodySection {
  const before: string[] = [];
  const content: string[] = [];
  const after: string[] = [];
  let state: "lead" | "content" | "tail" = "lead";
  for (const line of input.lines) {
    if (state === "lead") {
      before.push(line);
      if (BEGIN_RE.test(line)) state = "content";
      continue;
    }
    if (state === "content") {
      if (END_RE.test(line)) {
        after.push(line);
        state = "tail";
      } else {
        content.push(line);
      }
      continue;
    }
    after.push(line);
  }
  if (state !== "tail") {
    // No markers: everything after the heading is content, trailing blanks go back.
    const all = [...before, ...content];
    let end = all.length;
    while (end > 0 && all[end - 1].trim() === "") end--;
    return { title: input.title, key: input.key, before: [], content: all.slice(0, end), after: all.slice(end) };
  }
  return { title: input.title, key: input.key, before, content, after };
}

function parseChecklist(lines: readonly string[]): BacklogChecklistItem[] {
  const items: BacklogChecklistItem[] = [];
  for (const line of lines) {
    const match = /^\s*-\s*\[( |x|X)\]\s*(?:#\d+\s*)?(.*)$/.exec(line);
    if (match) items.push({ done: match[1].toLowerCase() === "x", text: match[2].trim() });
  }
  return items;
}

function renderChecklist(items: readonly BacklogChecklistItem[]): string[] {
  return items.map((item, index) => `- [${item.done ? "x" : " "}] #${index + 1} ${item.text}`);
}

function parseComments(lines: readonly string[]): BacklogComment[] {
  const comments: BacklogComment[] = [];
  let header: string | null = null;
  let body: string[] = [];
  let state: "idle" | "header" | "body" = "idle";
  const flush = (): void => {
    if (header === null) return;
    comments.push({ createdAt: header, body: body.join("\n").trim() });
    header = null;
    body = [];
    state = "idle";
  };
  for (const line of lines) {
    if (line.trim() === "---") {
      // One `---` opens the body after `created:`, the next one closes it.
      if (state === "header") state = "body";
      else if (state === "body") flush();
      continue;
    }
    if (state === "idle") {
      const match = /^created:\s*(.+)$/.exec(line.trim());
      if (match) {
        header = match[1].trim();
        state = "header";
      }
      continue;
    }
    if (state === "body") body.push(line);
  }
  flush();
  return comments;
}

function renderComments(comments: readonly BacklogComment[]): string[] {
  return comments.map((comment) =>
    [`created: ${comment.createdAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z")}`, "", "---", "", comment.body, "", "---"].join("\n")
  ).join("\n\n").split("\n");
}

function contentText(lines: readonly string[]): string {
  return lines.join("\n").trim();
}

function sectionContent(section: BodySection): string[] {
  return section.content;
}

/** Parses one task / draft file. Throws when the frontmatter is not valid YAML. */
export function parseTaskFile(path: string, opts: { archived: boolean; draft: boolean }): ParsedTaskFile {
  const text = readFileSync(path, "utf8");
  const split = splitFrontmatter(text);
  if (!split) throw new Error(`${path}: missing YAML frontmatter`);
  const doc = parseDocument(split.frontmatter);
  if (doc.errors.length > 0) throw new Error(`${path}: ${doc.errors[0].message}`);
  const data = (doc.toJS() ?? {}) as Record<string, unknown>;
  const { preamble, sections } = parseSections(split.body);
  const byKey = new Map<BodySectionKey, BodySection>();
  for (const section of sections) if (section.key) byKey.set(section.key, section);

  const task: BacklogTask = {
    id: String(data.id ?? ""),
    title: String(data.title ?? ""),
    status: String(data.status ?? ""),
    assignees: asStringArray(data.assignee),
    createdDate: asString(data.created_date),
    updatedDate: asString(data.updated_date),
    dueDate: asString(data.due_date),
    labels: asStringArray(data.labels),
    milestone: asString(data.milestone),
    dependencies: asStringArray(data.dependencies),
    priority: asString(data.priority),
    type: asString(data.type),
    ordinal: asNumber(data.ordinal),
    parentTaskId: asString(data.parent_task_id),
    project: asString(data.project),
    description: contentText(sectionContent(byKey.get("description") ?? emptySection("description"))),
    acceptanceCriteria: parseChecklist(sectionContent(byKey.get("acceptanceCriteria") ?? emptySection("acceptanceCriteria"))),
    definitionOfDone: parseChecklist(sectionContent(byKey.get("definitionOfDone") ?? emptySection("definitionOfDone"))),
    plan: contentText(sectionContent(byKey.get("plan") ?? emptySection("plan"))) || undefined,
    notes: contentText(sectionContent(byKey.get("notes") ?? emptySection("notes"))) || undefined,
    finalSummary: contentText(sectionContent(byKey.get("finalSummary") ?? emptySection("finalSummary"))) || undefined,
    comments: parseComments(sectionContent(byKey.get("comments") ?? emptySection("comments"))),
    filePath: path,
    archived: opts.archived,
    draft: opts.draft,
  };
  return { path, text, doc, data, preamble, sections, task };
}

function emptySection(key: BodySectionKey): BodySection {
  return { title: SECTION_TITLES[key], key, before: [], content: [], after: [] };
}

/** Reads only the config-facing fields of a task file (fast path for scanning). */
export function readTaskSummary(path: string, opts: { archived: boolean; draft: boolean }): BacklogTask {
  return parseTaskFile(path, opts).task;
}

function setScalar(doc: Document, key: string, value: string | number, quote = false): void {
  if (quote) {
    const scalar = new Scalar(value);
    scalar.type = Scalar.QUOTE_SINGLE;
    doc.set(key, scalar);
    return;
  }
  doc.set(key, value);
}

function applyChanges(doc: Document, data: Record<string, unknown>, changes: BacklogTaskChanges, now: string): void {
  const set = (key: string, value: unknown): void => {
    if (value === undefined) return;
    if (value === null) doc.delete(key);
    else doc.set(key, value);
  };
  if (changes.title !== undefined) set("title", changes.title);
  if (changes.status !== undefined) set("status", changes.status);
  if (changes.assignees !== undefined) set("assignee", changes.assignees);
  if (changes.labels !== undefined) set("labels", changes.labels);
  if (changes.dependencies !== undefined) set("dependencies", changes.dependencies);
  if (changes.milestone !== undefined) set("milestone", changes.milestone);
  if (changes.priority !== undefined) set("priority", changes.priority);
  if (changes.type !== undefined) set("type", changes.type);
  if (changes.parentTaskId !== undefined) set("parent_task_id", changes.parentTaskId);
  if (changes.ordinal !== undefined) set("ordinal", changes.ordinal);
  if (changes.dueDate !== undefined) {
    if (changes.dueDate === null) doc.delete("due_date");
    else setScalar(doc, "due_date", changes.dueDate, true);
  }
  if (data.created_date === undefined) setScalar(doc, "created_date", now, true);
  setScalar(doc, "updated_date", now, true);
}

function renderSection(section: BodySection, content: string[]): string[] {
  const lines = [`## ${section.title}`, ""];
  const begin = section.before.find((line) => BEGIN_RE.test(line));
  const end = section.after.find((line) => END_RE.test(line));
  if (begin) lines.push(begin);
  lines.push(...content);
  if (end) {
    lines.push(end);
    // Keep the blank lines that followed the END marker in the original file.
    lines.push(...section.after.slice(section.after.indexOf(end) + 1));
  }
  return lines;
}

function newSection(key: BodySectionKey, content: string[]): BodySection {
  return {
    title: SECTION_TITLES[key],
    key,
    before: [],
    content,
    after: [],
  };
}

function markerSection(key: BodySectionKey, content: string[]): BodySection {
  return {
    title: SECTION_TITLES[key],
    key,
    before: [`<!-- ${MARKER_NAMES[key]}:BEGIN -->`],
    content,
    after: [`<!-- ${MARKER_NAMES[key]}:END -->`],
  };
}

/** Renders a parsed file with the given changes. Returns the original text when nothing changes. */
export function renderTaskFile(parsed: ParsedTaskFile, changes: BacklogTaskChanges, opts: { now?: string } = {}): string {
  const now = opts.now ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const doc = parsed.doc.clone();
  applyChanges(doc, parsed.data, changes, now);

  const updates = new Map<BodySectionKey, string[]>();
  if (changes.description !== undefined) updates.set("description", changes.description.split(/\r?\n/));
  if (changes.acceptanceCriteria !== undefined) updates.set("acceptanceCriteria", renderChecklist(changes.acceptanceCriteria));
  if (changes.definitionOfDone !== undefined) updates.set("definitionOfDone", renderChecklist(changes.definitionOfDone));
  if (changes.plan !== undefined) updates.set("plan", changes.plan === null ? [] : changes.plan.split(/\r?\n/));
  if (changes.notes !== undefined) updates.set("notes", changes.notes === null ? [] : changes.notes.split(/\r?\n/));
  if (changes.finalSummary !== undefined) updates.set("finalSummary", changes.finalSummary === null ? [] : changes.finalSummary.split(/\r?\n/));
  if (changes.addComment !== undefined) {
    const existing = parsed.sections.find((section) => section.key === "comments");
    const comments = existing ? parseComments(existing.content) : [];
    comments.push({ createdAt: now, body: changes.addComment });
    updates.set("comments", renderComments(comments));
  }

  const rendered: string[] = [];
  const used = new Set<BodySectionKey>();
  for (const section of parsed.sections) {
    const key = section.key;
    const update = key ? updates.get(key) : undefined;
    if (key && update) {
      rendered.push(...renderSection(section, update));
      used.add(key);
    } else {
      rendered.push(`## ${section.title}`, ...section.before, ...section.content, ...section.after);
    }
  }
  // A changed section that did not exist yet goes at its canonical place.
  for (const key of SECTION_ORDER) {
    const update = updates.get(key);
    if (!update || used.has(key)) continue;
    const section = key === "description" || key === "acceptanceCriteria" || key === "definitionOfDone" || key === "comments"
      ? markerSection(key, update)
      : newSection(key, update);
    rendered.push(...renderSection(section, update));
  }

  const body = [...parsed.preamble, ...rendered].join("\n").replace(/\n{3,}$/g, "\n\n");
  return `---\n${String(doc).trimEnd()}\n---\n${body.endsWith("\n") ? body : `${body}\n`}`;
}

/** Builds a brand-new task file (frontmatter in the CLI's canonical order). */
export function renderNewTask(input: {
  id: string;
  title: string;
  status: string;
  createdDate: string;
  ordinal: number;
  assignees?: string[];
  labels?: string[];
  dependencies?: string[];
  parentTaskId?: string;
  milestone?: string;
  priority?: string;
  type?: string;
  dueDate?: string;
  description?: string;
  acceptanceCriteria?: BacklogChecklistItem[];
  definitionOfDone?: BacklogChecklistItem[];
}): string {
  const doc = parseDocument("");
  doc.set("id", input.id);
  doc.set("title", input.title);
  doc.set("status", input.status);
  doc.set("assignee", input.assignees ?? []);
  setScalar(doc, "created_date", input.createdDate, true);
  if (input.dueDate) setScalar(doc, "due_date", input.dueDate, true);
  doc.set("labels", input.labels ?? []);
  if (input.milestone) doc.set("milestone", input.milestone);
  doc.set("dependencies", input.dependencies ?? []);
  if (input.priority) doc.set("priority", input.priority);
  if (input.type) doc.set("type", input.type);
  doc.set("ordinal", input.ordinal);
  if (input.parentTaskId) doc.set("parent_task_id", input.parentTaskId);

  const parts: string[] = [`---\n${String(doc).trimEnd()}\n---\n`];
  if (input.description) parts.push(`## Description\n\n<!-- SECTION:DESCRIPTION:BEGIN -->\n${input.description}\n<!-- SECTION:DESCRIPTION:END -->\n`);
  if (input.acceptanceCriteria?.length) parts.push(`## Acceptance Criteria\n<!-- AC:BEGIN -->\n${renderChecklist(input.acceptanceCriteria).join("\n")}\n<!-- AC:END -->\n`);
  if (input.definitionOfDone?.length) parts.push(`## Definition of Done\n<!-- DOD:BEGIN -->\n${renderChecklist(input.definitionOfDone).join("\n")}\n<!-- DOD:END -->\n`);
  return parts.join("\n");
}
