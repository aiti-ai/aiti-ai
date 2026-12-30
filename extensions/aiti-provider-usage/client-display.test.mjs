/**
 * aiti-provider-usage remaining-share display tests: the credit-quota line and
 * the per-account quota details of the current session always show the remaining
 * share; the used percentage must not appear.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runEsbuild } from "@aiti-ai/ext-shared/esbuild-bin";

const here = dirname(fileURLToPath(import.meta.url));

function writeStubs(dir) {
  const reactStub = join(dir, "react-stub.js");
  writeFileSync(reactStub, [
    "export const Fragment = Symbol.for('react.fragment');",
    "export function createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; }",
    "export const useState = (v) => [v, () => {}];",
    "export const useEffect = () => {};",
    "export const useCallback = (fn) => fn;",
    "export const useMemo = (fn) => fn();",
    "export const useRef = () => ({ current: null });",
    "export const useContext = () => null;",
  ].join("\n"));
  const jsxStub = join(dir, "jsx-stub.js");
  writeFileSync(jsxStub, [
    "export const Fragment = Symbol.for('react.fragment');",
    "export function jsx(type, props, key) { const p = { ...props }; if (key !== undefined) p.key = key; return { type, props: p }; }",
    "export const jsxs = jsx;",
  ].join("\n"));
  return { reactStub, jsxStub };
}

function relativeImport(fromDir, target) {
  const path = relative(fromDir, target).split(sep).join("/");
  return path.startsWith(".") ? path : `./${path}`;
}

function collectTexts(node, out = []) {
  if (node == null || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectTexts(child, out);
    return out;
  }
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (typeof node === "object") {
    if (typeof node.props?.text === "string") out.push(node.props.text);
    collectTexts(node.props?.children, out);
  }
  return out;
}

test("quota rows and account buckets display the remaining share, never used%", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pu-display-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { reactStub, jsxStub } = writeStubs(dir);

  const entry = join(dir, "entry.tsx");
  writeFileSync(entry, [
    `export { formatBucket } from "${relativeImport(dir, join(here, "client/src/ReportView.tsx"))}";`,
    `export { AccountQuotaSection } from "${relativeImport(dir, join(here, "client/src/Panel.tsx"))}";`,
    `export { __setCtx } from "${relativeImport(dir, join(here, "client/src/host-shim.ts"))}";`,
  ].join("\n"));

  const outfile = join(dir, "bundle.mjs");
  await runEsbuild(
    join(here, "..", "aiti-float", "node_modules", "esbuild", "bin", "esbuild"),
    [
      entry, "--bundle", "--format=esm", "--platform=node",
      "--jsx=automatic", "--alias:react=" + reactStub, "--alias:react/jsx-runtime=" + jsxStub,
      "--outfile=" + outfile, "--log-level=error",
    ],
  );

  const mod = await import(pathToFileURL(outfile).href);
  mod.__setCtx({ t: (k) => k });
  const tr = (key) => key;

  // QwenAI monthly credits: remaining/total plus remaining share (was "74% used").
  assert.equal(
    mod.formatBucket({ id: "monthly-credits", label: "Monthly credits", used: 33149.45, remaining: 11850.55, limit: 45000, unit: "count" }, tr),
    "11850.55 / 45000 · 26%",
  );
  // Used-only count fallback derives remaining instead of echoing used.
  assert.equal(
    mod.formatBucket({ id: "monthly-credits", label: "Monthly credits", used: 33149.45, limit: 45000, unit: "count" }, tr),
    "11850.55 / 45000 · 26%",
  );
  // Z.AI-style count bucket.
  assert.equal(
    mod.formatBucket({ id: "limit-0", label: "1mo", used: 243, remaining: 3757, limit: 4000, unit: "count" }, tr),
    "3757 / 4000 · 94%",
  );
  // Percent windows and currency balances stay untouched.
  assert.equal(mod.formatBucket({ id: "window-rolling", label: "Rolling", used: 47, remaining: 53, limit: 100, unit: "percent" }, tr), "53%");
  assert.equal(mod.formatBucket({ id: "credits", label: "Balance", remaining: 0.07, limit: 10, unit: "currency" }, tr), "$0.07 / $10");

  // AccountQuotaSection (current-session account block) for a qwen-like snapshot.
  const tree = mod.AccountQuotaSection({
    usage: {
      credits: { remaining: 26, usedPercent: 74, unit: "%" },
      buckets: [
        { name: "monthly_credits", remaining: 11850.55, total: 45000, used: 33149.45, usedPercent: 74 },
        { name: "five_hour", remaining: 60, total: 100, usedPercent: 40 },
      ],
    },
  });
  const texts = collectTexts(tree);
  assert.ok(texts.includes("26%"), `credits row should show remaining share: ${JSON.stringify(texts)}`);
  assert.ok(texts.includes("11850.55/45000 · 26%"), `count bucket should show remaining share: ${JSON.stringify(texts)}`);
  assert.ok(texts.includes("60%"), `percent bucket should keep remaining share: ${JSON.stringify(texts)}`);
  assert.ok(!texts.some((text) => /74%|used/i.test(text)), `no used% wording allowed: ${JSON.stringify(texts)}`);

  // Non-percent credits keep the remaining percentage suffix.
  const qoderTexts = collectTexts(mod.AccountQuotaSection({ usage: { credits: { remaining: 665, usedPercent: 93, unit: "credits" }, buckets: [] } }));
  assert.ok(qoderTexts.includes("665 credits · 7%"), `credits suffix should be remaining share: ${JSON.stringify(qoderTexts)}`);
});
