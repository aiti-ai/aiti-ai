/**
 * omml-to-latex — convert Office Math (OMML) fragments from a .docx into LaTeX.
 *
 * mammoth does not understand OMML at all, so equations vanish from the HTML it
 * produces. This module is the missing step: the docx-to-markdown pipeline extracts
 * `<m:oMath>` / `<m:oMathPara>` from `word/document.xml` and replaces them with the
 * LaTeX returned here (inline `$…$`, display `$$…$$`).
 *
 * Scope: the structural subset Word actually emits for normal documents — runs,
 * fractions, sub/superscripts, radicals, delimiters, n-ary operators (sum/integral),
 * functions, accents, bars, equation arrays, matrices, limits and group characters.
 * Anything unknown falls back to its text content and is reported in `unsupported`,
 * so the caller can warn instead of silently losing the formula.
 */
import { DOMParser } from "@xmldom/xmldom";

export interface OmmlResult {
  latex: string;
  /** Local names of elements that could not be mapped (deduplicated). */
  unsupported: string[];
}

const TEX_TEXT: Record<string, string> = {
  "\\": "\\backslash ",
  "{": "\\{",
  "}": "\\}",
  "_": "\\_",
  "^": "\\^{}",
  "$": "\\$",
  "&": "\\&",
  "#": "\\#",
  "%": "\\%",
  "~": "\\textasciitilde ",
  "×": "\\times ",
  "÷": "\\div ",
  "±": "\\pm ",
  "∓": "\\mp ",
  "≤": "\\le ",
  "≥": "\\ge ",
  "≠": "\\ne ",
  "≈": "\\approx ",
  "∞": "\\infty ",
  "→": "\\to ",
  "←": "\\leftarrow ",
  "↔": "\\leftrightarrow ",
  "⇒": "\\Rightarrow ",
  "−": "-",
  "∑": "\\sum ",
  "∏": "\\prod ",
  "∫": "\\int ",
  "∮": "\\oint ",
  "∂": "\\partial ",
  "∇": "\\nabla ",
  "√": "\\sqrt{}",
  "π": "\\pi ",
  "θ": "\\theta ",
  "λ": "\\lambda ",
  "μ": "\\mu ",
  "σ": "\\sigma ",
  "φ": "\\phi ",
  "ω": "\\omega ",
  "α": "\\alpha ",
  "β": "\\beta ",
  "γ": "\\gamma ",
  "δ": "\\delta ",
  "ε": "\\varepsilon ",
  "Δ": "\\Delta ",
  "Ω": "\\Omega ",
  "·": "\\cdot ",
};

const CJK = /[\u3000-\u9fff\uf900-\ufaff]/;

function escapeTex(text: string): string {
  const s = String(text || "");
  if (CJK.test(s)) return "\\text{" + s.replace(/[\\{}$&#%_^~]/g, (c) => TEX_TEXT[c] ?? c) + "}";
  return Array.from(s).map((ch) => TEX_TEXT[ch] ?? ch).join("");
}

const local = (n: any): string => String((n && (n.localName || n.nodeName)) || "").split(":").pop() || "";
const kids = (n: any): any[] => {
  const out: any[] = [];
  const list = n && n.childNodes;
  for (let i = 0; list && i < list.length; i++) if (list[i].nodeType === 1) out.push(list[i]);
  return out;
};
const byName = (n: any, name: string): any => kids(n).find((c) => local(c) === name) || null;
const attr = (n: any, name: string): string => {
  if (!n || !n.getAttribute) return "";
  return n.getAttribute("m:" + name) || n.getAttribute(name) || "";
};

function valOf(parent: any, propName: string, childName = "val"): string {
  const pr = parent ? byName(parent, propName) : null;
  const el = pr ? byName(pr, childName) : null;
  return el ? attr(el, "val") : "";
}

function run(node: any): string {
  let out = "";
  for (const c of kids(node)) {
    if (local(c) === "t") out += escapeTex(c.textContent || "");
  }
  return out;
}

function frac(node: any): string {
  const num = byName(node, "num");
  const den = byName(node, "den");
  return "\\frac{" + convertChildren(num) + "}{" + convertChildren(den) + "}";
}

/** Base of a script: keep atoms bare, brace compound expressions. */
function baseOf(s: string): string {
  if (!s) return "{}";
  if (s.length === 1) return s;
  if (s.startsWith("\\")) return s; // a complete LaTeX atom such as \alpha or \frac{a}{b}
  return "{" + s + "}";
}

function sSup(node: any): string {
  const e = byName(node, "e"), sup = byName(node, "sup");
  return baseOf(convertChildren(e)) + "^{" + convertChildren(sup) + "}";
}

function sSub(node: any): string {
  const e = byName(node, "e"), sub = byName(node, "sub");
  return baseOf(convertChildren(e)) + "_{" + convertChildren(sub) + "}";
}

function sSubSup(node: any): string {
  const e = byName(node, "e"), sub = byName(node, "sub"), sup = byName(node, "sup");
  return baseOf(convertChildren(e)) + "_{" + convertChildren(sub) + "}^{" + convertChildren(sup) + "}";
}

function rad(node: any): string {
  const e = byName(node, "e"), deg = byName(node, "deg");
  const d = convertChildren(deg);
  const hide = valOf(node, "radPr", "degHide");
  return d && hide !== "1" && hide !== "on" ? "\\sqrt[" + d + "]{" + convertChildren(e) + "}" : "\\sqrt{" + convertChildren(e) + "}";
}

const DELIMS: Record<string, [string, string]> = {
  "(": ["(", ")"], ")": ["(", ")"],
  "[": ["[", "]"], "]": ["[", "]"],
  "{": ["\\{", "\\}"], "}": ["\\{", "\\}"],
  "|": ["|", "|"], "‖": ["\\Vert ", "\\Vert "],
  "⟨": ["\\langle ", "\\rangle "], "⟩": ["\\langle ", "\\rangle "],
  "⌊": ["\\lfloor ", "\\rfloor "], "⌋": ["\\lfloor ", "\\rfloor "],
  "⌈": ["\\lceil ", "\\rceil "], "⌉": ["\\lceil ", "\\rceil "],
};

function delims(node: any): string {
  const pr = byName(node, "dPr");
  const beg = (pr && byName(pr, "begChr") ? attr(byName(pr, "begChr"), "val") : "") || "(";
  const end = (pr && byName(pr, "endChr") ? attr(byName(pr, "endChr"), "val") : "") || ")";
  const left = DELIMS[beg] ? DELIMS[beg][0] : beg;
  const right = DELIMS[end] ? DELIMS[end][1] : end;
  return "\\left" + left + convertChildren(node) + "\\right" + right;
}

const NARY: Record<string, string> = {
  "∑": "\\sum", "∏": "\\prod", "∫": "\\int", "∮": "\\oint", "∬": "\\iint", "∭": "\\iiint",
  "⋃": "\\bigcup", "⋂": "\\bigcap", "⋁": "\\bigvee", "⋀": "\\bigwedge", "⊕": "\\bigoplus", "⊗": "\\bigotimes",
};

function nary(node: any): string {
  const chr = valOf(node, "naryPr", "chr") || "∫";
  const op = NARY[chr] || "\\int";
  const sub = byName(node, "sub"), sup = byName(node, "sup"), e = byName(node, "e");
  const s = convertChildren(sub), p = convertChildren(sup);
  return op + (s ? "_{" + s + "}" : "") + (p ? "^{" + p + "}" : "") + "{" + convertChildren(e) + "}";
}

const KNOWN_FUNCS = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh", "log", "ln", "exp", "max", "min", "lim", "det", "gcd", "arcsin", "arccos", "arctan", "sup", "inf", "dim", "ker", "hom", "arg", "deg"]);

function func(node: any): string {
  const name = byName(node, "fName");
  const e = byName(node, "e");
  const raw = name ? kids(name).map((c) => (local(c) === "r" ? plainRun(c) : convertNode(c, CURRENT))).join("").replace(/\\mathrm\{([^}]*)\}/g, "$1").replace(/[{}]/g, "").trim() : "";
  const cmd = KNOWN_FUNCS.has(raw) ? "\\" + raw : "\\operatorname{" + raw + "}";
  return cmd + "\\left" + convertChildren(e) + "\\right";
}

function plainRun(node: any): string {
  let out = "";
  for (const c of kids(node)) if (local(c) === "t") out += c.textContent || "";
  return out;
}

const ACCENTS: Record<string, string> = {
  "^": "\\hat", "¯": "\\bar", "‾": "\\bar", "→": "\\vec", "˙": "\\dot", "¨": "\\ddot", "~": "\\tilde", "˜": "\\tilde", "⌒": "\\widehat",
};

function accent(node: any): string {
  const chr = valOf(node, "accPr", "chr") || "^";
  const cmd = ACCENTS[chr] || "\\hat";
  return cmd + "{" + convertChildren(byName(node, "e")) + "}";
}

function bar(node: any): string {
  const pos = valOf(node, "barPr", "pos") || "top";
  return (pos === "bot" || pos === "bottom" ? "\\underline" : "\\overline") + "{" + convertChildren(byName(node, "e")) + "}";
}

function eqArr(node: any): string {
  const rows = kids(node).filter((c) => local(c) === "e").map((e) => convertChildren(e));
  return "\\begin{aligned}" + rows.join(" \\\\ ") + "\\end{aligned}";
}

function matrix(node: any): string {
  const rows = kids(node).filter((c) => local(c) === "mr").map((mr) =>
    kids(mr).filter((c) => local(c) === "e").map((e) => convertChildren(e)).join(" & "));
  return "\\begin{matrix}" + rows.join(" \\\\ ") + "\\end{matrix}";
}

function lim(node: any, kind: "low" | "upp"): string {
  const e = convertChildren(byName(node, "e")), l = convertChildren(byName(node, "lim"));
  return (kind === "low" ? "\\underset{" + l + "}{" + e + "}" : "\\overset{" + l + "}{" + e + "}");
}

function groupChr(node: any): string {
  const chr = valOf(node, "groupChrPr", "chr") || "⏟";
  const pos = valOf(node, "groupChrPr", "pos") || "bot";
  const e = convertChildren(byName(node, "e"));
  if (chr === "⏞" || pos === "top") return "\\overbrace{" + e + "}";
  return "\\underbrace{" + e + "}";
}

interface State { unsupported: Set<string>; }
/** State of the conversion in progress (single-threaded, one fragment at a time). */
let CURRENT: State = { unsupported: new Set() };

function convertNode(node: any, st: State): string {
  switch (local(node)) {
    case "oMath": return kids(node).map((c) => convertNode(c, st)).join("");
    case "oMathPara": return "$$\n" + kids(node).map((c) => convertNode(c, st)).join("") + "\n$$";
    case "r": return run(node);
    case "t": return escapeTex(node.textContent || "");
    case "f": return frac(node);
    case "sSup": return sSup(node);
    case "sSub": return sSub(node);
    case "sSubSup": return sSubSup(node);
    case "rad": return rad(node);
    case "d": return delims(node);
    case "nary": return nary(node);
    case "func": return func(node);
    case "acc": return accent(node);
    case "bar": return bar(node);
    case "eqArr": return eqArr(node);
    case "matrix": return matrix(node);
    case "limLow": return lim(node, "low");
    case "limUpp": return lim(node, "upp");
    case "groupChr": return groupChr(node);
    case "box": case "borderBox": case "phant": case "e": case "num": case "den":
    case "sup": case "sub": case "fName": case "lim":
      return kids(node).map((c) => convertNode(c, st)).join("");
    default:
      // Property/control elements (rPr, ctrlPr, fPr, …) carry no visible math.
      if (/Pr$/.test(local(node))) return "";
      st.unsupported.add(local(node));
      return kids(node).map((c) => convertNode(c, st)).join("");
  }
}

function convertChildren(node: any): string {
  if (!node) return "";
  return kids(node).map((c) => convertNode(c, CURRENT)).join("");
}

/** Convert one OMML fragment (`<m:oMath>…</m:oMath>` or `<m:oMathPara>…`). */
export function ommlToLatex(omml: string): OmmlResult {
  CURRENT = { unsupported: new Set() };
  const wrapped = '<root xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' + String(omml || "") + "</root>";
  // Recoverable problems in a malformed fragment are only reported: silence them and keep whatever parsed.
  // The function-form `errorHandler` is the spelling every resolved version accepts — the build root and
  // the deployed shared root still hold xmldom 0.8, which ignores `onError`; 0.9 (the declared floor) maps
  // `errorHandler` onto `onError` and reports one deprecation notice, which this handler swallows as well.
  // 0.9 still throws from fatalError (even with a handler), so the parse is guarded and reported through the
  // existing "parse" unsupported marker instead of escaping to the caller; 0.8 recovers and keeps the result.
  let doc: { documentElement: any } | null = null;
  try {
    doc = new DOMParser({ errorHandler: () => {} }).parseFromString(wrapped, "text/xml");
  } catch {
    doc = null;
  }
  const root = doc && doc.documentElement;
  if (!root) return { latex: "", unsupported: ["parse"] };
  const latex = kids(root).map((c) => convertNode(c, CURRENT)).join("");
  return { latex, unsupported: [...CURRENT.unsupported] };
}
