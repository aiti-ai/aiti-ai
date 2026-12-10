/**
 * dialog-corner-group unit tests (node --test; esbuild bundling + DOM stub, same pattern
 * as ui-dialogs.test.mjs).
 *
 * Coverage:
 *   1. flow ✕ → cluster is a flow flex item with margin-left:auto, inserted immediately
 *      before the close button
 *   2. absolute ✕ (host InfoSheet case, the 2026-12-05 overlap bug) → cluster mirrors the
 *      ✕'s positioning: same offset parent, same top/height, right = clientWidth -
 *      offsetLeft + 4px gap; never a flow item, never under the ✕
 *   3. cluster reuse — no second cluster next to an existing one, also found 2 siblings
 *      past a stray element
 *   4. insertCornerBtn — appends into an existing cluster / creates one / handle-end
 *      fallback when there is no anchor
 *   5. cornerBtnInPlace — adjacent-left ✓, same-cluster ✓, elsewhere ✗
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runEsbuild } from "./esbuild-bin.ts";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** DOM stub: sibling chain + offset geometry, just enough for the corner-group module. */
function makeDomStub() {
  function mkEl(tag = "div") {
    const el = {
      tag, style: new Proxy({}, { get: (t, k) => (k === "cssText" ? t.cssText : t[k]), set: (t, k, v) => { t[k] = v; return true; } }),
      attrs: {}, childNodes: [], parentNode: null,
      get parentElement() { return this.parentNode; },
      offsetParent: null, offsetTop: 0, offsetLeft: 0, offsetHeight: 0, clientWidth: 0,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      hasAttribute(k) { return k in this.attrs; },
      appendChild(c) { return this.insertBefore(c, null); },
      insertBefore(c, ref) {
        c.parentNode = this;
        const i = ref ? this.childNodes.indexOf(ref) : -1;
        if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
        return c;
      },
      get previousElementSibling() {
        if (!this.parentNode) return null;
        const s = this.parentNode.childNodes, i = s.indexOf(this);
        return i > 0 ? s[i - 1] : null;
      },
      get nextElementSibling() {
        if (!this.parentNode) return null;
        const s = this.parentNode.childNodes, i = s.indexOf(this);
        return i >= 0 && i < s.length - 1 ? s[i + 1] : null;
      },
      contains(c) { let cur = c; while (cur) { if (cur === this) return true; cur = cur.parentNode; } return false; },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel.includes("data-ext-corner-group") && cur.hasAttribute && cur.hasAttribute("data-ext-corner-group")) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
    };
    return el;
  }
  const document = { createElement: (tag) => mkEl(tag) };
  return { document, mkEl };
}

// makeDomStub is serialized into the stub via Function.toString
const makeDomStubSource = makeDomStub.toString();

async function loadModule() {
  const dir = mkdtempSync(join(tmpdir(), "cornerg-test-"));
  const stub = `
const { document } = (${makeDomStubSource})();
globalThis.document = document;
globalThis.getComputedStyle = (el) => ({ position: el._pos || "static" });
export * from ${JSON.stringify(join(here, "dialog-corner-group.ts"))};
`;
  const entry = join(dir, "entry.mjs");
  writeFileSync(entry, stub);
  const bundle = join(dir, "bundle.mjs");
  await runEsbuild(join(here, "..", "aiti-float", "node_modules", "esbuild", "bin", "esbuild"),
    [entry, "--bundle", "--format=esm", "--platform=node", "--outfile=" + bundle]);
  const mod = await import(pathToFileURL(bundle).href);
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Wire an absolute-✕ geometry: header (offset parent) + ✕ at right:10, top:5, 28×28. */
function wireAbsoluteClose(mkEl, headerWidth) {
  const header = mkEl("div");
  header.clientWidth = headerWidth;
  const close = mkEl("button");
  close._pos = "absolute";
  close.offsetParent = header;
  close.offsetTop = 5;
  close.offsetLeft = headerWidth - 28 - 10;
  close.offsetHeight = 28;
  header.appendChild(close);
  return { header, close };
}

test("flow close button → flow cluster with margin-left:auto, glued left of ✕", async (t) => {
  const { mod, cleanup } = await loadModule();
  t.after(cleanup);
  const { document } = globalThis;
  const hd = document.createElement("div");
  const title = document.createElement("span");
  const close = document.createElement("button");
  hd.appendChild(title); hd.appendChild(close);
  const grp = mod.ensureCornerGroup(close);
  assert.ok(grp, "cluster created");
  assert.equal(grp.parentNode, hd);
  assert.equal(hd.childNodes.indexOf(grp), hd.childNodes.indexOf(close) - 1, "cluster immediately before ✕");
  assert.ok(grp.style.cssText.includes("margin-left:auto"), "flow cluster uses margin-left:auto");
  assert.ok(!grp.style.cssText.includes("position:absolute"), "flow cluster is not absolutely positioned");
});

test("absolute close button → mirrored cluster, never under the ✕ (InfoSheet overlap bug)", async (t) => {
  const { mod, cleanup } = await loadModule();
  t.after(cleanup);
  const { mkEl } = makeDomStub();
  const { header, close } = wireAbsoluteClose(mkEl, 420);
  const grp = mod.ensureCornerGroup(close);
  assert.ok(grp, "cluster created");
  assert.ok(grp.style.cssText.includes("position:absolute"), "cluster mirrors absolute positioning");
  assert.equal(grp.style.top, "5px", "same top as the ✕");
  assert.equal(grp.style.height, "28px", "same height as the ✕");
  // ✕ left edge sits 38px from the header's right edge (28 wide + right:10) → cluster right = 38 + 4
  assert.equal(grp.style.right, "42px", "cluster right edge = ✕ left edge - 4px gap");
  assert.equal(grp.parentNode, header);
  assert.equal(header.childNodes.indexOf(grp), header.childNodes.indexOf(close) - 1);
});

test("cluster reuse — no duplicate cluster; found 2 siblings past a stray element", async (t) => {
  const { mod, cleanup } = await loadModule();
  t.after(cleanup);
  const { mkEl } = makeDomStub();
  const { header, close } = wireAbsoluteClose(mkEl, 400);
  const first = mod.ensureCornerGroup(close);
  assert.ok(first);
  // React re-render slips a spacer between cluster and ✕
  const spacer = mkEl("span");
  header.insertBefore(spacer, close);
  const second = mod.ensureCornerGroup(close);
  assert.equal(second, first, "existing cluster reused, not duplicated");
  // ...and even 3 siblings away is still found; a 4th is not (scan window = 3)
  const spacer2 = mkEl("span");
  header.insertBefore(spacer2, close);
  assert.equal(mod.ensureCornerGroup(close), first);
});

test("insertCornerBtn — into existing cluster / creates one / handle-end fallback", async (t) => {
  const { mod, cleanup } = await loadModule();
  t.after(cleanup);
  const { mkEl } = makeDomStub();
  const { header, close } = wireAbsoluteClose(mkEl, 420);
  const grp = mod.ensureCornerGroup(close);
  const max = mkEl("button");
  mod.insertCornerBtn(max, close, header);
  assert.equal(max.parentNode, grp, "button joins the existing cluster");
  const dock = mkEl("button");
  mod.insertCornerBtn(dock, close, header);
  assert.equal(dock.parentNode, grp, "second button joins the same cluster");
  // no anchor → handle end
  const handle = mkEl("div");
  const orphan = mkEl("button");
  mod.insertCornerBtn(orphan, null, handle);
  assert.equal(orphan.parentNode, handle, "no anchor → appended to handle");
});

test("cornerBtnInPlace — adjacent-left ✓ / anchor's cluster ✓ / cluster before ✕ ✓ / elsewhere ✗", async (t) => {
  const { mod, cleanup } = await loadModule();
  t.after(cleanup);
  const { mkEl } = makeDomStub();
  const { header, close } = wireAbsoluteClose(mkEl, 420);
  const grp = mod.ensureCornerGroup(close);
  const max = mkEl("button");
  grp.appendChild(max);
  const dock = mkEl("button");
  grp.appendChild(dock);
  // float pairing: ⛶ (max) anchored on the ✕ OUTSIDE the cluster, from a cluster the
  // helper created — must count as in place, otherwise every enhance pass re-inserts
  // (infinite mutation churn — the 2026-12-05 regression this test pins)
  assert.equal(mod.cornerBtnInPlace(max, close), true, "existing inside cluster before the ✕ → in place");
  assert.equal(mod.cornerBtnInPlace(max, dock), true, "inside the anchor's own cluster (⇱ anchored on ⛶) → in place");
  const stray = mkEl("button");
  header.insertBefore(stray, close);
  assert.equal(mod.cornerBtnInPlace(stray, close), true, "directly left of the anchor ✓");
  const stranger = mkEl("button");
  header.appendChild(stranger);
  assert.equal(mod.cornerBtnInPlace(stranger, close), false, "elsewhere in the header → not in place");
});
