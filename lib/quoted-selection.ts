/**
 * Selected text as a Markdown blockquote, then a blank line to type after. Text
 * from a file is headed by the file's path: unlike the transcript's, the agent
 * may never have read it.
 */
export function buildQuotedSelection(text: string, filePath?: string): string {
  const quote = text.trim().split("\n").map((line) => `> ${line}`).join("\n");
  return `${filePath ? `${filePath}:\n\n` : ""}${quote}\n\n`;
}

/** What goes before a quote inserted after `before`, so the quote starts a paragraph of its own. */
export function quoteSeparator(before: string): string {
  if (!before.trim() || before.endsWith("\n\n")) return "";
  return before.endsWith("\n") ? "\n" : "\n\n";
}
