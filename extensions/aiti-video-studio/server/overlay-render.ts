/**
 * overlay-render — render complex HTML overlays (the curated blocks/custom) to a
 * transparent full-frame PNG for desktop surfaces.
 *
 * Browser surfaces already get these overlays injected into the page. Desktop has
 * no DOM, so we reuse the exact overlayHtml() templates from runner.mjs in a
 * throwaway headless Chromium page, then composite the PNG with ffmpeg.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveBrowserExecutable } from "../runner/browser.mjs";

const ZONE: Record<string, Record<string, string>> = {
  "bottom-center": { position: "fixed", bottom: "60px", left: "50%", transform: "translateX(-50%)" },
  "top-left": { position: "fixed", top: "40px", left: "40px" },
  "top-right": { position: "fixed", top: "40px", right: "40px" },
  "bottom-left": { position: "fixed", bottom: "60px", left: "40px" },
  "bottom-right": { position: "fixed", bottom: "60px", right: "40px" },
  center: { position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)" },
};

const EXTRA_CSS = `
@keyframes demo-block-pop{0%{transform:scale(.82);opacity:0}100%{transform:scale(1);opacity:1}}
@keyframes demo-block-stagger{0%{transform:translateY(10px);opacity:0}100%{transform:translateY(0);opacity:1}}
@keyframes demo-block-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.06)}}
@keyframes demo-block-ring{0%,100%{box-shadow:3px 0 0 #fe2c55,-3px 0 0 #25f4ee}50%{box-shadow:5px 0 0 #fe2c55,-5px 0 0 #25f4ee}}
@keyframes demo-block-3d{0%{transform:perspective(900px) rotateX(18deg) scale(.95);opacity:.35}100%{transform:perspective(900px) rotateX(0) scale(1);opacity:1}}
html,body{margin:0;padding:0;background:transparent;overflow:hidden}
`;

function cssStyle(obj: Record<string, unknown>): string {
  return Object.entries(obj).map(([k, v]) => {
    if (v === undefined || v === null) return "";
    const key = k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
    return `${key}:${String(v)}`;
  }).filter(Boolean).join(";");
}

async function overlayContent(cue: Record<string, any>, placement?: string): Promise<string | null> {
  let overlayHtml: any;
  try { ({ overlayHtml } = await import("../runner/runner.mjs")); } catch { return null; }
  if (typeof overlayHtml !== "function") return null;
  const theme = cue.theme === "light" ? "light" : "dark";
  const { html, styles, extraCss } = overlayHtml(cue, theme);
  const zone = String(cue.placement || placement || "bottom-center");
  const pos = ZONE[zone] || ZONE["bottom-center"];
  return `<!doctype html><html><head><meta charset="utf-8"><style>${EXTRA_CSS}${extraCss || ""}</style></head>
<body><div id="overlay" style="${cssStyle(styles)};${cssStyle(pos)}">${html}</div></body></html>`;
}

export async function renderOverlayFrame(args: {
  cue: Record<string, any>;
  width: number;
  height: number;
  outFile: string;
  placement?: string;
  theme?: "dark" | "light" | "auto";
  timeoutMs?: number;
  executablePath?: string;
}): Promise<boolean> {
  const content = await overlayContent(args.cue, args.placement);
  if (!content) return false;
  return renderHtmlFrame({ html: content, width: args.width, height: args.height, outFile: args.outFile, timeoutMs: args.timeoutMs, waitSelector: "#overlay", waitMs: 180, executablePath: args.executablePath });
}

/** Render an arbitrary transparent HTML document to a PNG (desktop burn-in frames). */
export async function renderHtmlFrame(args: {
  html: string;
  width: number;
  height: number;
  outFile: string;
  timeoutMs?: number;
  waitMs?: number;
  waitSelector?: string;
  executablePath?: string;
}): Promise<boolean> {
  let playwright: any;
  try { playwright = await import("playwright"); } catch { return false; }
  let browser: any = null;
  try {
    const executablePath = args.executablePath || resolveBrowserExecutable({ chromium: playwright.chromium, log: (m: string) => console.warn(`[video-studio/overlay-render] ${m}`) }).executablePath;
    browser = await playwright.chromium.launch({ executablePath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage({ viewport: { width: args.width, height: args.height }, deviceScaleFactor: 1 });
    await page.setContent(args.html, { waitUntil: "domcontentloaded", timeout: args.timeoutMs || 15_000 });
    if (args.waitSelector) await page.locator(args.waitSelector).waitFor({ state: "visible", timeout: args.timeoutMs || 15_000 }).catch(() => {});
    await page.waitForTimeout(Math.max(0, args.waitMs ?? 60));
    const png = await page.screenshot({ omitBackground: true, animations: "disabled" });
    writeFileSync(args.outFile, png);
    return true;
  } catch (e) {
    console.warn(`[video-studio/overlay-render] ${String((e as Error)?.message || e)}`);
    return false;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

export async function renderOverlayFrames(args: {
  cue: Record<string, any>;
  width: number;
  height: number;
  outDir: string;
  prefix: string;
  durationMs: number;
  fps?: number;
  placement?: string;
  timeoutMs?: number;
  executablePath?: string;
}): Promise<string[]> {
  let playwright: any;
  try { playwright = await import("playwright"); } catch { return []; }
  const content = await overlayContent(args.cue, args.placement);
  if (!content) return [];
  const width = Math.max(2, Math.round(Number(args.width) || 1280));
  const height = Math.max(2, Math.round(Number(args.height) || 720));
  const durationMs = Math.max(100, Math.min(5000, Number(args.durationMs) || 900));
  const fps = Math.max(2, Math.min(20, Math.round(Number(args.fps) || 10)));
  const count = Math.max(2, Math.min(40, Math.round((durationMs / 1000) * fps)));
  const files: string[] = [];
  let browser: any = null;
  try {
    const executablePath = args.executablePath || resolveBrowserExecutable({ chromium: playwright.chromium, log: (m: string) => console.warn(`[video-studio/overlay-render] ${m}`) }).executablePath;
    browser = await playwright.chromium.launch({ executablePath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    for (let n = 0; n < count; n++) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      try {
        await page.setContent(content, { waitUntil: "domcontentloaded", timeout: args.timeoutMs || 15_000 });
        await page.locator("#overlay").waitFor({ state: "visible", timeout: args.timeoutMs || 15_000 }).catch(() => {});
        // Freeze CSS/Web Animations at this frame. A screenshot otherwise resolves
        // animations to their end state, making every frame identical.
        await page.evaluate((t) => {
          for (const a of document.getAnimations()) {
            a.pause();
            a.currentTime = t;
            const target = a.effect && (a.effect as any).target;
            if (!target) continue;
            const props = new Set<string>();
            for (const frame of (a.effect as any).getKeyframes() as any[]) {
              for (const key of Object.keys(frame)) {
                if (key === "offset" || key === "easing" || key === "composite") continue;
                props.add(key.replace(/[A-Z]/g, (m: string) => `-${m.toLowerCase()}`));
              }
            }
            const cs = getComputedStyle(target);
            for (const prop of props) {
              const value = cs.getPropertyValue(prop);
              if (value) target.style.setProperty(prop, value, "important");
            }
            a.cancel();
          }
        }, (n * 1000) / fps).catch(() => {});
        const file = `${args.prefix}-${String(n).padStart(4, "0")}.png`;
        await page.screenshot({ path: join(args.outDir, file), omitBackground: true, animations: "disabled" });
        files.push(file);
      } finally {
        await page.close().catch(() => {});
      }
    }
    return files;
  } catch (e) {
    console.warn(`[video-studio/overlay-render] ${String((e as Error)?.message || e)}`);
    return [];
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

export function overlayFrameName(runDir: string, index: number): string {
  return join(runDir, `desktop-overlay-frame-${index}.png`);
}
