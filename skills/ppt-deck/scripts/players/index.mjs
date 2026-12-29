/**
 * Presentation player registry for ppt-deck published sites.
 *
 * Players:
 *   classic            full narration/voice control bar (default)
 *   bespoke-midnight   Bespoke.js player, midnight theme
 *   bespoke-paper      Bespoke.js player, light paper theme
 *   bespoke-neon       Bespoke.js player, neon theme
 *
 * Bespoke.js (MIT) is vendored in ./vendor/bespoke.min.js; see players/README.md.
 */
import * as classic from "./classic.mjs";
import * as bespoke from "./bespoke.mjs";

const PLAYLIST_PLAYERS = [
  {
    id: "classic",
    engine: "classic",
    theme: "default",
    name: "Classic",
    nameZh: "经典播放器",
    desc: "语音旁白 / 倍速 / 底部控制条（默认）",
    descEn: "Narration, voice, speed, bottom control bar (default)",
  },
  {
    id: "bespoke-midnight",
    engine: "bespoke",
    theme: "midnight",
    name: "Bespoke Midnight",
    nameZh: "Bespoke · 午夜影院",
    desc: "自动隐藏 HUD / 幻灯片概览 / 快捷键 / 计时器",
    descEn: "Auto-hiding HUD, slide overview, shortcuts, timer",
  },
  {
    id: "bespoke-paper",
    engine: "bespoke",
    theme: "paper",
    name: "Bespoke Paper",
    nameZh: "Bespoke · 纸感编辑",
    desc: "浅色纸感主题的 Bespoke 播放器",
    descEn: "Bespoke player in a warm light paper theme",
  },
  {
    id: "bespoke-neon",
    engine: "bespoke",
    theme: "neon",
    name: "Bespoke Neon",
    nameZh: "Bespoke · 霓虹赛博",
    desc: "高对比霓虹主题的 Bespoke 播放器",
    descEn: "Bespoke player in a high-contrast neon theme",
  },
];

const ALIASES = { bespoke: "bespoke-midnight", "bespoke-dark": "bespoke-midnight", dark: "bespoke-midnight", light: "bespoke-paper" };
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

export function listPlayers() {
  return PLAYLIST_PLAYERS.map((p) => ({ ...p }));
}

export function playerIds() {
  return PLAYLIST_PLAYERS.map((p) => p.id);
}

function normalizeAccent(value, fallback) {
  if (value == null || value === "") return fallback || "";
  const s = String(value).trim();
  if (!HEX_COLOR_RE.test(s)) throw new Error(`invalid player accent "${s}" (use a hex color like #4f8cff)`);
  return s;
}

export function resolvePlayer(id = "classic", { theme, accent, config } = {}) {
  let key = String(id || "classic").trim();
  if (ALIASES[key]) key = ALIASES[key];
  const def = PLAYLIST_PLAYERS.find((p) => p.id === key);
  if (!def) {
    throw new Error(`unknown player "${key}" (available: ${playerIds().join(", ")})`);
  }
  const extra = config && typeof config === "object" && !Array.isArray(config) ? config : {};
  const module = def.engine === "bespoke" ? bespoke : classic;
  const themeKey = def.engine === "bespoke"
    ? (String(theme || extra.theme || def.theme).trim() || def.theme)
    : "default";
  if (def.engine === "bespoke" && !bespoke.THEMES[themeKey]) {
    throw new Error(`unknown theme "${themeKey}" for ${def.id} (available: ${Object.keys(bespoke.THEMES).join(", ")})`);
  }
  const themeDefault = def.engine === "bespoke" ? bespoke.THEMES[themeKey].accent : "#4f8cff";
  const accentUsed = normalizeAccent(accent || extra.accent, themeDefault);
  return {
    def,
    module,
    theme: themeKey,
    accent: accentUsed,
    config: { ...extra, accent: accentUsed },
    id: def.id,
  };
}

export function renderPlayer({ player = "classic", spec, theme, accent, config, slidesHtml = "", slideCount = 0, hasVoice = false } = {}) {
  if (spec) {
    const norm = normalizePlayerSpec(spec);
    const module = norm.engine === "bespoke" ? bespoke : classic;
    const base = module.render({
      slidesHtml, slideCount, theme: norm.theme, accent: norm.accent,
      config: { ...norm.config, player: norm.id, engine: norm.engine, theme: norm.theme, accent: norm.accent },
      hasVoice,
    });
    return {
      ...base,
      id: norm.id,
      name: norm.name,
      description: norm.description,
      engine: norm.engine,
      theme: norm.theme,
      accent: norm.accent,
      config: { ...base.config, ...norm.config, player: norm.id, engine: norm.engine, theme: norm.theme, accent: norm.accent },
      css: base.css + (norm.css ? "\n/* custom player css */\n" + norm.css : ""),
      customJs: norm.js,
      custom: true,
      label: norm.name,
    };
  }
  const picked = resolvePlayer(player, { theme, accent, config });
  const rendered = picked.module.render({
    slidesHtml,
    slideCount,
    theme: picked.theme,
    accent: picked.accent,
    config: { ...picked.config, player: picked.id, engine: picked.def.engine, theme: picked.theme },
    hasVoice,
  });
  return {
    ...rendered,
    id: picked.id,
    name: picked.def.name,
    description: picked.def.desc,
    engine: picked.def.engine,
    theme: picked.theme,
    accent: picked.accent,
    config: { ...rendered.config, player: picked.id, engine: picked.def.engine, theme: picked.theme, accent: picked.accent },
    customJs: "",
    custom: false,
    label: picked.def.nameZh,
  };
}

export function normalizePlayerSpec(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("player spec must be an object");
  const engine = spec.engine === "classic" ? "classic" : spec.engine === "bespoke" ? "bespoke" : null;
  if (!engine) throw new Error('player spec engine must be "classic" or "bespoke"');
  let theme = String(spec.theme || (engine === "classic" ? "default" : "midnight")).trim();
  if (engine === "classic") {
    if (theme === "classic") theme = "default";
    if (theme !== "default") throw new Error('classic player only supports theme "default"');
  } else if (!bespoke.THEMES[theme]) {
    throw new Error(`unknown Bespoke theme "${theme}" (available: ${Object.keys(bespoke.THEMES).join(", ")})`);
  }
  const fallbackAccent = engine === "bespoke" ? bespoke.THEMES[theme].accent : "#4f8cff";
  const accent = normalizeAccent(spec.accent, fallbackAccent);
  const rawConfig = spec.config && typeof spec.config === "object" && !Array.isArray(spec.config) ? spec.config : {};
  const config = {};
  for (const key of ["autoplay", "hudAutoHide", "showTimer", "loop", "voice"]) {
    if (key in rawConfig) config[key] = rawConfig[key] !== false;
  }
  if ("autoplayMs" in rawConfig) {
    const n = Number(rawConfig.autoplayMs);
    if (!Number.isFinite(n) || n <= 0) throw new Error("player config autoplayMs must be a positive number");
    config.autoplayMs = Math.round(n);
  }
  const css = typeof spec.css === "string" ? spec.css : "";
  const js = typeof spec.js === "string" ? spec.js : "";
  if (css.length > 200_000) throw new Error("player custom CSS is too large (200KB limit)");
  if (js.length > 200_000) throw new Error("player custom JS is too large (200KB limit)");
  const id = typeof spec.id === "string" && /^[a-z0-9][a-z0-9-]{1,48}$/.test(spec.id) ? spec.id : "custom";
  const name = typeof spec.name === "string" && spec.name.trim() ? spec.name.trim().slice(0, 120) : "Custom player";
  const description = typeof spec.description === "string" ? spec.description.trim().slice(0, 500) : "";
  return { id, name, description, engine, theme, accent, config, css, js };
}
