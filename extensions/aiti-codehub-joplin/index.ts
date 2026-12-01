/**
 * aiti-codehub-joplin - Joplin work items for aiti-codehub, as a standalone plugin.
 *
 * Registers a read-only `joplin` provider (Joplin Web Clipper / Data API:
 * notebooks -> work-item scopes, notes and todos -> work items) into the
 * aiti-codehub registry at runtime through the `aiti-codehub.provider`
 * service. Zero aiti-codehub code changes; when the service is absent the
 * plugin stays idle (standard extension-service degradation).
 */
import { joplinProvider } from "./provider/index.ts";

interface StartupCtx {
  services?: {
    get?: (key: string) => unknown;
    require?: (key: string, timeoutMs?: number) => Promise<unknown>;
    onChange?: (cb: (key: string, phase: string) => void) => () => void;
  };
}

const SERVICE_KEY = "aiti-codehub.provider";
let offChange: (() => void) | null = null;

function tryRegister(svc: unknown): boolean {
  const register = (svc as { register?: (p: unknown) => void } | null | undefined)?.register;
  if (typeof register !== "function") return false;
  try {
    register(joplinProvider);
    return true;
  } catch (e) {
    console.warn("[aiti-codehub-joplin] provider registration failed:", e instanceof Error ? e.message : String(e));
    return false;
  }
}

export default {
  id: "aiti-codehub-joplin",
  name: "Codehub Joplin",
  icon: "icon.svg",
  category: "code",
  keywords: [
    "joplin", "note", "notes", "notebook", "todo", "clipper", "web clipper",
    "workitem", "work items", "workitem provider", "笔记", "笔记本", "aiti-codehub",
  ],
  dependsOn: ["aiti-codehub"],
  server: {
    startup(ctx: StartupCtx): void {
      const services = ctx.services || {};
      // Subscribe before the first probe so an "up" emitted during the
      // require window is never missed.
      if (typeof services.onChange === "function") {
        offChange = services.onChange((key, phase) => {
          if (key !== SERVICE_KEY || phase !== "up") return;
          const cur = typeof services.get === "function" ? services.get(key) : undefined;
          if (tryRegister(cur)) console.log("[aiti-codehub-joplin] provider registered (service up)");
        });
      }
      // Startup order across extensions is not guaranteed: get() hits when
      // aiti-codehub already started, otherwise require() waits event-driven
      // for the provide; a miss leaves the plugin idle and the onChange
      // handler attaches the provider whenever the service appears later.
      const svc = typeof services.get === "function" ? services.get(SERVICE_KEY) : undefined;
      if (tryRegister(svc)) {
        console.log("[aiti-codehub-joplin] joplin provider registered (immediate)");
        return;
      }
      if (typeof services.require === "function") {
        services.require(SERVICE_KEY, 10_000)
          .then((impl) => {
            if (tryRegister(impl)) console.log("[aiti-codehub-joplin] joplin provider registered (deferred)");
          })
          .catch(() => {
            // aiti-codehub not installed (yet) — stays idle by design.
            console.log("[aiti-codehub-joplin] aiti-codehub.provider not available; plugin stays idle");
          });
      }
    },
    shutdown(): void {
      if (offChange) {
        offChange();
        offChange = null;
      }
    },
  },
};
