import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir, Theme } from "@earendil-works/pi-coding-agent";
import { defaultAgentDir } from "./pi-agent-dir.ts";

// Extension components, widgets and statuses take a pi Theme; the page renders
// their lines through `AnsiText`. pi-web answers as a terminal that reports no
// colors, so pi's `system` theme gives what such a terminal gets: ANSI palette
// indices for the colored tokens, the default colors for text, and faint (SGR 2)
// for the dim tokens. The page draws that palette in its own light or dark scheme
// (`--ansi-*` in app/globals.css), so one rendering reads on every app theme.
// The generator is not exported; it is loaded from the SDK's file, and until it
// loads, or if an SDK upgrade moved it, extensions get plain text as before.

const SYSTEM_THEME_MODULE = "dist/modes/interactive/theme/system-theme.js";
const THEME_MODULE = "dist/modes/interactive/theme/theme.js";
const THEME_DIR = "dist/modes/interactive/theme";

type ThemeArgs = ConstructorParameters<typeof Theme>;

interface SystemThemeColors {
  colors: Record<string, string | number>;
  dim: string[];
  appearance: "dark" | "light" | undefined;
}

// chalk drops bold and the rest whenever the server's stdout is no TTY;
// a terminal gets them, so the page does too.
const sgr = (open: number, close: number) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;
const bold = sgr(1, 22);
const italic = sgr(3, 23);
const underline = sgr(4, 24);
const inverse = sgr(7, 27);
const strikethrough = sgr(9, 29);

class PaletteTheme extends Theme {
  override bold(text: string): string { return bold(text); }
  override italic(text: string): string { return italic(text); }
  override underline(text: string): string { return underline(text); }
  override inverse(text: string): string { return inverse(text); }
  override strikethrough(text: string): string { return strikethrough(text); }
}

/** pi's `system` theme for a terminal that reported no colors. */
export function createPaletteTheme(generated: SystemThemeColors): Theme {
  const fg: Record<string, string | number> = {};
  const bg: Record<string, string | number> = {};
  for (const [token, value] of Object.entries(generated.colors)) {
    (token.endsWith("Bg") ? bg : fg)[token] = value;
  }
  return new PaletteTheme(fg as ThemeArgs[0], bg as ThemeArgs[1], "truecolor", {
    name: "system",
    appearance: generated.appearance,
    dim: generated.dim as NonNullable<ThemeArgs[3]>["dim"],
  });
}

// Extensions require a complete Theme; this one paints nothing.
class PlainTextTheme extends Theme {
  constructor() {
    super(
      { muted: "", text: "", thinkingXhigh: "", searchMatchText: "" } as ThemeArgs[0],
      { selectedBg: "" } as ThemeArgs[1],
      "truecolor",
    );
  }

  override fg(...[, text]: Parameters<Theme["fg"]>): string { return text; }
  override bg(...[, text]: Parameters<Theme["bg"]>): string { return text; }
  override bold(text: string): string { return text; }
  override italic(text: string): string { return text; }
  override underline(text: string): string { return text; }
  override inverse(text: string): string { return text; }
  override strikethrough(text: string): string { return text; }
  override getFgAnsi(): string { return ""; }
  override getBgAnsi(): string { return ""; }
  override getThinkingBorderColor(): (text: string) => string {
    return (text) => text;
  }
  override getBashModeBorderColor(): (text: string) => string { return (text) => text; }
}

export const PLAIN_TEXT_THEME: Theme = new PlainTextTheme();

declare global {
  var __piWebExtensionUiTheme: Theme | undefined;
}

/** The Theme extension UI is rendered with: the palette theme once loaded, plain text until then. */
export function extensionUiTheme(): Theme {
  return globalThis.__piWebExtensionUiTheme ?? PLAIN_TEXT_THEME;
}

/** The pi theme the extension UI should use: the user's own, else the app's scheme. */
function readThemeName(): { name: string; builtin: boolean } {
  try {
    const settings = JSON.parse(readFileSync(join(defaultAgentDir(), "settings.json"), "utf8")) as { theme?: unknown };
    const raw = typeof settings.theme === "string" ? settings.theme.trim() : "";
    // "light/dark" is pi's auto form: pick by what the page is showing.
    if (raw.includes("/")) {
      const [light, dark] = raw.split("/");
      const scheme = process.env.PI_WEB_UI_SCHEME === "light" ? light : dark;
      return { name: (scheme || "dark").trim(), builtin: true };
    }
    if (raw) return { name: raw, builtin: true };
  } catch { /* no settings: fall through */ }
  return { name: process.env.PI_WEB_UI_SCHEME === "light" ? "light" : "dark", builtin: true };
}

/**
 * The extension UI's theme, with the colours pi's own TUI would paint.
 *
 * This used to be the `system` theme generated for a terminal that reported no colours:
 * every token became a palette index (`48;5;23`), which a browser then had to approximate
 * from the 256-colour cube — a theme's `selectedBg` came out as a dark teal that dark text
 * disappears into. Loading the theme the user runs (dark/light) and asking for truecolor
 * gives `48;2;r;g;b`: the exact colour, which is what the panel paints.
 */
async function loadPaletteTheme(): Promise<void> {
  const pkgDir = getPackageDir();
  const { name } = readThemeName();
  try {
    const mod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(join(pkgDir, THEME_MODULE)).href) as {
      loadThemeFromPath?: (path: string, mode?: string) => Theme;
    };
    if (typeof mod.loadThemeFromPath !== "function") throw new Error(`${THEME_MODULE} has no loadThemeFromPath`);
    const theme = mod.loadThemeFromPath(join(pkgDir, THEME_DIR, `${name}.json`), "truecolor");
    globalThis.__piWebExtensionUiTheme = theme;
    return;
  } catch (error) {
    console.warn(`[pi-web] Extension UI theme ${name} not loaded (${error instanceof Error ? error.message : String(error)}); using the palette`);
  }
  try {
    const path = join(pkgDir, SYSTEM_THEME_MODULE);
    // Loaded from the SDK's own file at runtime, never bundled.
    const loaded = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(path).href) as {
      generateSystemThemeColors?: (input: object) => SystemThemeColors;
    };
    if (typeof loaded.generateSystemThemeColors !== "function") throw new Error(`${path} has no generateSystemThemeColors`);
    globalThis.__piWebExtensionUiTheme = createPaletteTheme(loaded.generateSystemThemeColors({}));
  } catch (error) {
    console.warn(`[pi-web] Extension UI stays plain text: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (!globalThis.__piWebExtensionUiTheme) void loadPaletteTheme();

/**
 * The colours a panel's terminal should default to. Extensions write theme colours for
 * *their* theme (usually `dark`), and a line that sets only a background leaves the text in
 * the terminal's default foreground — so the panel has to answer with the same theme's text
 * colour, not the page's. Without this, a dark-theme header (`48;2;33;59;73` background) got
 * the light page's dark text on top of it and disappeared.
 */
export function extensionUiTerminalColors(): { scheme: "dark" | "light"; foreground: string } {
  const fallback = process.env.PI_WEB_UI_SCHEME === "light" ? "light" : "dark";
  const theme = globalThis.__piWebExtensionUiTheme;
  if (!theme) return { scheme: fallback, foreground: fallback === "light" ? "#3b3f41" : "#dee0e1" };
  let scheme: "dark" | "light" = fallback;
  try {
    scheme = String(theme.appearance ?? fallback) === "light" ? "light" : "dark";
  } catch { /* older themes have no appearance */ }
  let foreground = fallback === "light" ? "#3b3f41" : "#dee0e1";
  try {
    const rgb = /\x1b\[38;2;(\d+);(\d+);(\d+)m/.exec(theme.fg("text", "x"));
    if (rgb) {
      const hex = (n: string) => Number(n).toString(16).padStart(2, "0");
      foreground = `#${hex(rgb[1])}${hex(rgb[2])}${hex(rgb[3])}`;
    }
  } catch { /* no text token: keep the guess */ }
  return { scheme, foreground };
}
