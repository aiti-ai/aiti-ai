export const THEME_OPTIONS = [
  { id: "light", label: "settings.themeLight" },
  { id: "dark", label: "settings.themeDark" },
  { id: "mist", label: "settings.themeMist" },
  { id: "rose", label: "settings.themeRose" },
  { id: "pine", label: "settings.themePine" },
  { id: "auto", label: "settings.themeSystem" },
] as const;

export type ThemePreference = (typeof THEME_OPTIONS)[number]["id"];
export type ResolvedTheme = Exclude<ThemePreference, "auto">;

export function isThemePreference(value: unknown): value is ThemePreference {
  return THEME_OPTIONS.some((option) => option.id === value);
}

export function isDarkTheme(theme: ResolvedTheme): boolean {
  return theme === "dark" || theme === "pine";
}

// Apply the saved palette before first paint, including when storage is blocked.
// JSON embedded into the inline <script> below: escape "<" so no "</script>"
// sequence can terminate the element early (js/bad-code-sanitization), matching
// lib/theme.ts in the app.
const scriptSafeJson = (value: unknown): string => JSON.stringify(value).replace(/</g, "\\u003c");

export const THEME_INIT_SCRIPT = `(function(){var t="auto";try{var s=localStorage.getItem("pi-theme");if(${scriptSafeJson(THEME_OPTIONS.map((option) => option.id))}.includes(s))t=s}catch(e){}if(t==="auto")t=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";var r=document.documentElement;r.dataset.theme=t;r.classList.toggle("dark",t==="dark"||t==="pine")})();`;
