import stripJsonComments from "strip-json-comments";

function stripTrailingCommas(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") {
      inString = true;
      out += char;
      continue;
    }
    if (char === ",") {
      let j = i + 1;
      while (j < source.length && /\s/.test(source[j] ?? "")) j += 1;
      const next = source[j];
      if (next === "}" || next === "]") continue;
    }
    out += char;
  }
  return out;
}

export function stripMcpJsoncComments(text: string): string {
  const noBom = text.replace(/^\uFEFF/, "");
  return stripTrailingCommas(stripJsonComments(noBom));
}

/**
 * Parse a pi-mcp-adapter JSON config file: comments, trailing commas and a
 * blank/comment-only file are accepted, matching the adapter's own parser.
 */
export function parseMcpJsonc(text: string): unknown {
  const source = stripMcpJsoncComments(text);
  if (source.trim() === "") return {};
  return JSON.parse(source);
}
