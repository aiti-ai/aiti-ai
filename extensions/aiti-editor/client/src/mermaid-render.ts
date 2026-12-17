/**
 * aiti-editor · Mermaid rendering for the Word export (SVG → PNG data URL).
 *
 * The vendor bundle (self-hosted mermaid.min.js) is injected into the main window on
 * first use; `htmlLabels: false` keeps the SVG free of <foreignObject>, which would
 * otherwise taint the canvas and make rasterization fail. Rendering is best-effort:
 * null means "keep the code block" (the caller reports the failure).
 */
import { getBase } from "./env.ts";
import { inlineSvgStyles, normalizeSvgSize, svgToPng, type DocxVectorImage } from "./export-docx";

let _load: Promise<any> | null = null;
let _seq = 0;

function loadMermaid(): Promise<any> {
  const w = window as any;
  if (w.mermaid) return Promise.resolve(w.mermaid);
  if (!_load) {
    _load = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = getBase() + "/assets/vendor/mermaid.min.js";
      s.onload = () => (w.mermaid ? resolve(w.mermaid) : reject(new Error("mermaid missing")));
      s.onerror = () => reject(new Error("mermaid load failed"));
      document.head.appendChild(s);
    });
  }
  return _load;
}

function cleanup(id: string): void {
  for (const el of [document.getElementById(id), document.getElementById("d" + id)]) el?.remove();
}

/** Render one mermaid diagram (SVG source + high-resolution PNG for Word). */
export async function renderMermaidForDocx(code: string, dark = false): Promise<DocxVectorImage | null> {
  let mermaid: any;
  try {
    mermaid = await loadMermaid();
  } catch {
    return null;
  }
  try {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: dark ? "dark" : "default",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      fontFamily: "Segoe UI, Arial, sans-serif",
    });
  } catch {
    /* keep the vendor defaults */
  }
  try {
    const ok = await mermaid.parse(code, { suppressErrors: true });
    if (!ok) return null;
  } catch {
    return null;
  }
  const id = "mdx-docx-" + Date.now().toString(36) + "-" + ++_seq;
  try {
    const { svg } = await mermaid.render(id, code);
    cleanup(id);
    const sized = normalizeSvgSize(await inlineSvgStyles(svg));
    // Word's SVG renderer drops edges that reference <marker> arrowheads; a 4x PNG
    // rendered from the same SVG keeps every line and still looks like the preview.
    const png = await svgToPng(sized.svg, 4);
    return png ? { svg: sized.svg, png: png.data, width: sized.width, height: sized.height, alt: "mermaid", fit: "up", preferRaster: true } : null;
  } catch {
    cleanup(id);
    return null;
  }
}
