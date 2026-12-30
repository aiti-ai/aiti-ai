/**
 * Optional read-only bridge to aiti-secret-vault.
 *
 * The vault is a pi extension owned by the human. Video Studio only resolves
 * an alias at provider-call time; the value is never put in scene.json, logs,
 * job files, or prompts. A locked/unavailable vault is an explicit error, never
 * a silent environment fallback.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { devWebRoot, prodWebRoot } from "@aiti-ai/ext-shared/paths";

type VaultStoreLike = { get(alias: string, opts?: { touch?: boolean }): { value: string }; list(opts?: { scope?: "global" | "project" }): Array<{ alias: string; scope: string; desc?: string; tags?: string[]; version: number }> };
type CoreLike = { VaultStore: new (opts: { dir?: string; cwd?: string }) => VaultStoreLike; DEFAULT_VAULT_DIR?: string };

let corePromise: Promise<CoreLike> | null = null;

async function candidates(): Promise<string[]> {
  const out: string[] = [];
  if (process.env.AITI_VAULT_CORE) out.push(process.env.AITI_VAULT_CORE);
  const nm = (...segs: string[]) => join(segs[0] as string, "node_modules", ...segs.slice(1) as string[]);
  out.push(
    nm(devWebRoot(), "@aiti-ai", "secret-vault-core", "dist", "index.js"),
    nm(prodWebRoot(), "@aiti-ai", "secret-vault-core", "dist", "index.js"),
  );
  return out;
}

async function loadCore(): Promise<CoreLike> {
  if (corePromise) return corePromise;
  corePromise = (async () => {
    const optionalCore = "@aiti-ai/secret-vault-core";
    try { return (await import(optionalCore)) as CoreLike; } catch { /* source checkout */ }
    for (const file of await candidates()) {
      if (!existsSync(file)) continue;
      return (await import(pathToFileURL(file).href)) as CoreLike;
    }
    throw new Error("secret vault core is not installed (expected @aiti-ai/secret-vault-core in the pi-web shared node_modules)");
  })();
  return corePromise;
}

/** Resolve a vault alias to its plaintext value. Never log the return value. */
export async function resolveVaultSecret(alias: string, opts: { cwd?: string; dir?: string } = {}): Promise<string> {
  const name = String(alias || "").trim().replace(/^vault:/i, "").trim();
  if (!name || !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new Error("vault alias must match [A-Za-z0-9_.-]{1,64}");
  const core = await loadCore();
  const store = new core.VaultStore({ dir: opts.dir || process.env.AITI_VAULT_DIR || core.DEFAULT_VAULT_DIR, cwd: opts.cwd });
  try {
    const r = store.get(name, { touch: true });
    if (!r?.value) throw new Error("empty value");
    return r.value;
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    throw new Error(`vault alias "${name}" unavailable: ${msg}`);
  }
}

/** List aliases/metadata only; never values. */
export async function listVaultAliases(opts: { cwd?: string; dir?: string } = {}): Promise<Array<{ alias: string; scope: string; desc?: string; tags?: string[]; version: number }>> {
  const core = await loadCore();
  const store = new core.VaultStore({ dir: opts.dir || process.env.AITI_VAULT_DIR || core.DEFAULT_VAULT_DIR, cwd: opts.cwd });
  return store.list().map((e) => ({ alias: e.alias, scope: e.scope, desc: e.desc, tags: e.tags, version: e.version }));
}
