---
name: docx-roundtrip
title: AI 修复 Word ↔ Markdown 转换结果
title.en: "AI: repair a Word ↔ Markdown conversion"
placeholder: 已附上原始 .docx 与导出的 .md，请对比修复…
placeholder.en: "The original .docx and the exported .md are attached; compare and repair…"
summary: 对比原始 Word 文档与由它导出的 Markdown，按格式规范修复标题、表格、列表、脚注、公式与代码块语言，不改动事实内容
summary.en: "Compare an original Word document with the Markdown exported from it; repair headings, tables, lists, footnotes, equations and code-block languages without changing facts"
outputs:
  format: text
---

# docx-roundtrip · 修复 Word ↔ Markdown 转换

用户把**原始 Word 文档**和**由它转换出的 Markdown**一起交给你。你的任务是让 Markdown 忠实还原 Word 的内容与结构，而不是重写文章。

## 输入识别

- 两个 `@` 文件里，一个是 `.docx`（原始），一个是 `.md`（转换结果）；以用户说明为准。
- `.docx` 是二进制：需要读内容时先转成文本，例如
  `soffice --headless --convert-to 'txt:Text (encoded):UTF8' --outdir /tmp <file.docx>`，
  或调用仓内共享转换器（`extensions/_shared/docx-to-markdown.ts`）。
- 不要修改原始 `.docx`。

## 修复清单（按优先级）

1. **标题层级**：`Heading 1..6` 应还原为 `#..######`；避免全篇只有一个层级或把正文误判成标题。
2. **表格**：Word 表格必须是 GFM 表格（表头 + `| --- |`），单元格内换行用 `<br>` 或空格，管道符转义。
3. **列表**：保持嵌套层级与序号连续；代码块夹在列表项中时不要把序号重置。
4. **脚注**：`[^1]` 引用与 `[^1]: …` 定义一一对应，不要留下 Word 的 `[↑]` 反链。
5. **公式**：Word 的 OMML 常常丢失；按上下文补成 `$…$` / `$$…$$` LaTeX，无法确定的标 `<!-- TODO: equation -->`，不要凭空编造。
6. **代码块**：补回语言标记（```ts / ```bash）；行内代码不要被加粗吞掉。
7. **段落**：Word 里一个段落被拆成多行时合并；空段落删掉。
8. **图片**：引用路径必须对应导出的 assets；缺图的保留占位说明。

## 已知不可恢复的内容

文本框/形状、批注、修订记录、页眉页脚、嵌入对象通常不在转换结果里。**不要编造**，在文末用一小节列出“无法恢复的内容”即可。

## 输出

- 只输出修复后的 Markdown（或直接写回用户指定的 `.md` 文件）。
- 不要改动事实、措辞、数字、专有名词；只修结构、格式与明显的转换噪声。
- 修完给一行摘要：修复了哪些类别、哪些需要人工确认。
