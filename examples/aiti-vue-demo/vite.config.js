/**
 * aiti-devtools wiring for this Vue demo.
 *
 * `aitiDevtools()` mounts the bridge + MCP endpoints on this dev server and would normally
 * inject the launcher itself. For this demo we inject the launcher with our own tiny plugin
 * instead, because the carrier's built-in HTML injection (0.1.x) runs twice in a plain Vite
 * app — the SSR fallback middleware prepends a same-origin `cockpit.html` tag, while
 * transformIndexHtml adds the configured `aiUrl` tag. The first one wins in the launcher, so
 * the AI button would open the local cockpit instead of the workbench. One explicit tag keeps
 * the AI button pointed at `AITI_AI_URL` (default http://127.0.0.1:30141).
 *
 * Set AITI_AI_URL when the workbench runs elsewhere, e.g.:
 *   AITI_AI_URL=http://127.0.0.1:30142/dev/ npm run dev   # this repo's dev instance
 *   AITI_AI_URL=http://127.0.0.1:20341 npm run dev       # another local instance
 *
 * Note: pi-web only frames origins allowed by its frame-ancestors CSP. The first embedded load
 * shows pi-web's own allow page in the AI window (one click, optionally remembered); the
 * alternative is a standalone popup (the ⧉ button), which is not subject to frame-ancestors.
 */
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { aitiDevtools } from "@aiti-ai/aiti-devtools-vite";

// Default: the local pi-web / aiti-agent workbench on its default port and root basePath —
// what `npx @aiti-ai/pi-web` and the installer serve. AITI_AI_URL overrides.
// (30142/dev is this repository's dev instance only; a published install does not serve it.)
const AI_URL = process.env.AITI_AI_URL || "http://127.0.0.1:30141/";

/** Inject exactly one launcher tag, pointed at the workbench. */
function launcherTag(aiUrl) {
  return {
    name: "demo-launcher-tag",
    transformIndexHtml() {
      return [{
        tag: "script",
        attrs: {
          src: "/aiti/aiti-launcher.js",
          "data-ai-url": aiUrl,
          "data-bridge-url": "/aiti",
          "data-name": "aiti-vue-demo",
        },
        injectTo: "head-prepend",
      }];
    },
  };
}

export default defineConfig({
  plugins: [
    vue(),
    aitiDevtools({
      name: "aiti-vue-demo",
      aiUrl: AI_URL,
      inject: false, // the demo injects its own tag (see above)
      // Off on purpose: starting a demo server must not rewrite the machine's
      // global agent configs (~/.pi, ~/.claude.json, ...) with an endpoint that
      // dies with this dev server. Pass mcp: { register: true } to opt in.
      mcp: { register: false },
    }),
    launcherTag(AI_URL),
  ],
  server: {
    port: 5173,
    host: true,
    // Reachable from other devices/tunnels (e.g. Cloudflare / devtunnel hostnames)
    allowedHosts: true,
  },
});
