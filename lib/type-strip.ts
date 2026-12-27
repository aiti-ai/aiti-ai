/**
 * TypeScript → JavaScript for a card module (ADR 0008).
 *
 * pi-web runs on Node and on Bun. Node strips types with `module.stripTypeScriptTypes`;
 * Bun does not implement that export (the named import is `undefined`) but has its own
 * transpiler. Without this helper a `.ts` card was refused with "type-strip failed" and
 * the page fell back to the extension's ANSI panel — which is how `ask_user` lost its
 * card when the production instance moved to Bun.
 */
import * as nodeModule from "node:module";

// Read the export off the namespace: a named import of `stripTypeScriptTypes` fails to link
// under Bun ("Export named ... not found"), where the function simply does not exist.
const nodeStripTypeScriptTypes = (nodeModule as { stripTypeScriptTypes?: TypeStripRuntime["nodeStrip"] }).stripTypeScriptTypes;

/** The strip and transpile entry points a runtime may offer. */
export interface TypeStripRuntime {
  /** Node's `module.stripTypeScriptTypes`; `undefined` under Bun. */
  nodeStrip?: (code: string, options?: { mode?: "strip" | "transform" }) => string;
  /** Bun's `Bun.Transpiler` constructor; `undefined` under Node. */
  bunTranspiler?: new (options: { loader: "ts" }) => { transformSync(source: string): string };
}

/** A card module's source with its TypeScript types removed for the browser. */
export function stripTypeScript(source: string, runtime: TypeStripRuntime = defaultRuntime()): string {
  if (typeof runtime.nodeStrip === "function") return runtime.nodeStrip(source, { mode: "strip" });
  if (typeof runtime.bunTranspiler === "function") {
    return new runtime.bunTranspiler({ loader: "ts" }).transformSync(source);
  }
  throw new Error("This runtime cannot strip TypeScript types");
}

function defaultRuntime(): TypeStripRuntime {
  const bun = (globalThis as { Bun?: { Transpiler?: TypeStripRuntime["bunTranspiler"] } }).Bun;
  return {
    nodeStrip: typeof nodeStripTypeScriptTypes === "function" ? nodeStripTypeScriptTypes : undefined,
    bunTranspiler: bun?.Transpiler,
  };
}