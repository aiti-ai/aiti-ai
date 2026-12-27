/**
 * omml-to-latex: structural subset of Office Math → LaTeX.
 *
 * Run: node --experimental-strip-types --test extensions/_shared/omml-to-latex.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { ommlToLatex } = await import("./omml-to-latex.ts");

const r = (s) => `<m:r><m:t>${s}</m:t></m:r>`;
const e = (inner) => `<m:e>${inner}</m:e>`;

test("runs and superscript", () => {
  const omml = `<m:oMath>${r("E")}${r("=")}${r("m")}<m:sSup>${e(r("c"))}<m:sup>${r("2")}</m:sup></m:sSup></m:oMath>`;
  assert.equal(ommlToLatex(omml).latex, "E=mc^{2}");
});

test("fraction and subscript", () => {
  const frac = `<m:f><m:num>${r("a")}</m:num><m:den>${r("b")}</m:den></m:f>`;
  const sub = `<m:sSub>${e(r("x"))}<m:sub>${r("i")}</m:sub></m:sSub>`;
  assert.equal(ommlToLatex(`<m:oMath>${frac}</m:oMath>`).latex, "\\frac{a}{b}");
  assert.equal(ommlToLatex(`<m:oMath>${sub}</m:oMath>`).latex, "x_{i}");
});

test("radical with and without degree", () => {
  const rad = (deg) => `<m:rad><m:radPr><m:degHide m:val="0"/></m:radPr><m:deg>${deg}</m:deg>${e(r("x"))}</m:rad>`;
  assert.equal(ommlToLatex(`<m:oMath>${rad("")}</m:oMath>`).latex, "\\sqrt{x}");
  assert.equal(ommlToLatex(`<m:oMath>${rad(r("3"))}</m:oMath>`).latex, "\\sqrt[3]{x}");
});

test("n-ary sum with limits", () => {
  const nary = `<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub>${r("i=1")}</m:sub><m:sup>${r("n")}</m:sup>${e(r("i"))}</m:nary>`;
  assert.equal(ommlToLatex(`<m:oMath>${nary}</m:oMath>`).latex, "\\sum_{i=1}^{n}{i}");
});

test("delimiters and display math", () => {
  const d = `<m:d><m:dPr><m:begChr m:val="["/><m:endChr m:val="]"/></m:dPr>${e(r("x"))}</m:d>`;
  assert.equal(ommlToLatex(`<m:oMath>${d}</m:oMath>`).latex, "\\left[x\\right]");
  assert.equal(ommlToLatex(`<m:oMathPara><m:oMath>${r("x")}</m:oMath></m:oMathPara>`).latex, "$$\nx\n$$");
});

test("unknown elements are reported, their text kept", () => {
  const res = ommlToLatex(`<m:oMath><m:mystery>${r("z")}</m:mystery></m:oMath>`);
  assert.equal(res.latex, "z");
  assert.deepEqual(res.unsupported, ["mystery"]);
});

test("special characters are escaped for LaTeX", () => {
  assert.equal(ommlToLatex(`<m:oMath>${r("a_b^c")}</m:oMath>`).latex, "a\\_b\\^{}c");
});

test("malformed input never throws: a failed parse is reported instead", () => {
  // which defects are fatal depends on the xmldom version (0.9 throws on any of them, 0.8 recovers and keeps
  // what parsed); the contract is only that the caller always gets a result, never an exception
  for (const omml of [
    `<m:oMath><m:sSup>${e(r("c"))}<m:sup>${r("2")}</m:sup></m:oMath>`, // unclosed element
    `<m:oMath>${r("x")}<m:r><m:t>&bogus;</m:t></m:r></m:oMath>`, // undeclared entity
    `<m:oMath></m:sSup></m:oMath>`, // stray end tag
  ]) {
    const res = ommlToLatex(omml);
    assert.equal(typeof res.latex, "string");
    assert.ok(Array.isArray(res.unsupported), JSON.stringify(res));
    if (res.unsupported.includes("parse")) assert.equal(res.latex, "", JSON.stringify(res));
  }
});
