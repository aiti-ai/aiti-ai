---
name: docx-roundtrip
title: AI repair for Word ↔ Markdown conversion
title.en: "AI: repair a Word ↔ Markdown conversion"
placeholder: The original .docx and the exported .md are attached; compare and repair…
placeholder.en: "The original .docx and the exported .md are attached; compare and repair…"
summary: Compare an original Word document with the Markdown exported from it and repair headings, tables, lists, footnotes, equations and code-block languages without changing facts
summary.en: "Compare an original Word document with the Markdown exported from it; repair headings, tables, lists, footnotes, equations and code-block languages without changing facts"
outputs:
  format: text
---

# docx-roundtrip · repair a Word ↔ Markdown conversion

The user hands you the **original Word document** and the **Markdown converted from it**. Make the Markdown faithfully reproduce the Word content and structure; do not rewrite the article.

## Identify the inputs

- Of the two `@` files, one is `.docx` (source) and one is `.md` (converted); follow the user's note when unsure.
- `.docx` is binary: extract its text first, e.g.
  `soffice --headless --convert-to 'txt:Text (encoded):UTF8' --outdir /tmp <file.docx>`,
  or use the in-repo shared converter (`extensions/_shared/docx-to-markdown.ts`).
- Never modify the original `.docx`.

## Repair checklist (priority order)

1. **Heading levels**: `Heading 1..6` → `#..######`; avoid a single flat level or promoting body text.
2. **Tables**: Word tables must become GFM tables (header row + `| --- |`); escape pipes, use `<br>` or spaces for in-cell line breaks.
3. **Lists**: keep nesting and continuous numbering; a code block between list items must not restart the numbering.
4. **Footnotes**: `[^1]` references and `[^1]: …` definitions must pair up; drop Word's `[↑]` backlinks.
5. **Equations**: OMML is often lost; restore `$…$` / `$$…$$` LaTeX from context. When uncertain, leave `<!-- TODO: equation -->` instead of inventing one.
6. **Code blocks**: restore language tags (```ts / ```bash); inline code must not be swallowed by bold.
7. **Paragraphs**: merge lines that were one Word paragraph; drop empty paragraphs.
8. **Images**: references must match the exported assets; keep a placeholder note for missing ones.

## Known unrecoverable content

Text boxes/shapes, comments, tracked changes, headers/footers and embedded objects usually do not survive conversion. **Do not invent them**; list them in a short "unrecovered content" section at the end.

## Output

- Output only the repaired Markdown (or write it back to the `.md` path the user names).
- Do not change facts, wording, numbers or proper nouns; fix structure, formatting and obvious conversion noise only.
- End with one summary line: what was repaired and what needs a human check.
