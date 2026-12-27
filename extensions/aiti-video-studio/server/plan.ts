/**
 * dynamic plan snapshots — apply resolver-produced steps back to a scene in memory.
 *
 * Plan mode runs the resolver in a disposable dry-run pass, then records the
 * resulting static steps. Applying strips runtime-only markers; the original
 * scene.json is only changed when the caller explicitly writes it.
 */
import type { DemoScene } from "./scene.ts";

export interface ResolvedPlan {
  resolvers?: Array<{ index: number; steps?: Array<Record<string, unknown>> }>;
  eager?: Array<{ resolverIndex?: number; step?: Record<string, unknown> }>;
}

export function applyResolvedToScene(scene: DemoScene, resolved: ResolvedPlan): DemoScene {
  const copy = structuredClone(scene) as DemoScene;
  const groups = [...(resolved.resolvers || [])]
    .filter((r) => Array.isArray(r.steps) && r.steps.length)
    .sort((a, b) => b.index - a.index);
  if (!groups.length) throw new Error("resolved plan has no full resolver steps");
  for (const g of groups) {
    if (!copy.steps[g.index] || copy.steps[g.index].action !== "dynamic") throw new Error(`scene step ${g.index} is no longer dynamic`);
    const cleanStep = (raw: Record<string, unknown>) => {
      const st = { ...raw };
      delete st.origin; delete st.executedDuringDemo; delete st.replay;
      return st;
    };
    const eager = (resolved.eager || [])
      .filter((e) => e.resolverIndex === g.index && e.step)
      .map((e) => cleanStep(e.step as Record<string, unknown>));
    const generated = (g.steps || []).map(cleanStep);
    copy.steps.splice(g.index, 1, ...(eager as any), ...(generated as any));
  }
  return copy;
}
