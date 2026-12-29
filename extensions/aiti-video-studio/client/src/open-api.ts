/**
 * aiti-video-studio · open entry shared by the eager shell and the scene.json editor stub.
 *
 * requestOpen(projectId?) funnels into the float-dock present state machine; when a
 * project key is supplied it is queued in panel-store so the panel consumes it once
 * its project list has been refreshed (the panel chunk mounts lazily).
 */
import { present } from "@aiti-ai/ext-shared/ext-float-dock";
import { VS_KEY, setPendingOpenProject } from "./panel-store";

export function requestOpen(projectId?: string): void {
  const id = typeof projectId === "string" ? projectId.trim() : "";
  if (id) setPendingOpenProject(id);
  try { present(VS_KEY, "open"); } catch { /* noop */ }
}
