/**
 * `vs plan` — author a scene.json from a natural-language description.
 *
 * The AI writes the scene (authoring-time only); this module assembles the prompt,
 * extracts strict JSON, fills authoring defaults and validates the result with the
 * real scene validator before anything touches disk.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultScene, validateScene } from "../server/scene.ts";

const EXT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function skillExcerpt(maxChars = 9000) {
  try {
    const text = readFileSync(join(EXT_DIR, "skills", "video-authoring", "SKILL.md"), "utf8");
    // Drop front-matter and keep the schema/action reference part of the skill.
    const body = text.replace(/^---[\s\S]*?---\s*/, "");
    return body.slice(0, maxChars);
  } catch {
    return "";
  }
}

export function extractJsonObject(text) {
  const raw = String(text || "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try { return JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
}

export function buildPlanPrompt({ description, url, language, name, skill = skillExcerpt() }) {
  const user = [
    `Goal: ${description}`,
    url ? `Target URL: ${url}` : "",
    language ? `Narration language: ${language}` : "",
    name ? `Project name: ${name}` : "",
    "",
    "Return ONE scene.json object (STRICT JSON, no markdown fence, no prose).",
    "Rules:",
    "- steps must be a non-empty array; every interactive step needs selectors that exist on the target page;",
    "- narration goes in `narration` (string) per step, keep each under 120 chars, spoken style;",
    "- keep the scene deterministic: no runtime AI steps unless explicitly requested;",
    "- include `target.url` (absolute http(s)), `target.viewport`, `capture` and a compact `pacing` block.",
    "",
    skill ? `Reference (scene schema + action primitives):\n${skill}` : "",
  ].filter(Boolean).join("\n");
  return {
    system: "You are a video-studio authoring agent. You write deterministic scene.json files for Playwright replay. Respond with STRICT JSON only: a single scene object.",
    messages: [{ role: "user", content: user }],
  };
}

/**
 * Ask the model for a scene and validate it. Returns `ok:false` with the validator
 * errors instead of writing an unusable project.
 */
export async function planScene({ description, url, language, name, invokeAI, maxTokens = 6000, maxChars }) {
  if (!invokeAI) return { ok: false, errors: ["no AI channel configured (pass --ai-url)"], warnings: [] };
  if (!String(description || "").trim()) return { ok: false, errors: ["description required"], warnings: [] };
  const prompt = buildPlanPrompt({ description, url, language, name, ...(maxChars ? { skill: skillExcerpt(maxChars) } : {}) });
  let answer;
  try {
    answer = await invokeAI({ ...prompt, maxTokens, temperature: 0.2, caller: "aiti-video-studio/cli-plan" });
  } catch (e) {
    return { ok: false, errors: [`AI request failed: ${String(e?.message || e)}`], warnings: [] };
  }
  const parsed = extractJsonObject(answer?.text);
  if (!parsed) return { ok: false, errors: ["model did not return a JSON object"], warnings: [] };
  const scene = parsed.scene && typeof parsed.scene === "object" ? parsed.scene : parsed;
  // Authoring defaults: keep the AI output but guarantee the required skeleton.
  const base = defaultScene(name || "AI plan");
  const merged = {
    ...base,
    ...scene,
    name: String(scene.name || name || base.name),
    target: { ...base.target, ...(scene.target || {}), ...(url && !scene.target?.url ? { url } : {}) },
    steps: Array.isArray(scene.steps) ? scene.steps : base.steps,
  };
  const v = validateScene(merged);
  return { ok: v.ok, scene: merged, errors: v.errors, warnings: v.warnings };
}
