// The launcher's instance list (home UI): local and remote pi-web instances.
//
// Local entries describe a server this machine runs (port, working directory,
// runtime); remote entries are only an address. The file is user data under the
// desktop state dir, written atomically and validated on read and write: a
// hand-edited entry with a bad port must not reach ensureServer().

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export const INSTANCE_KINDS = ["local", "remote"];
export const STATE_VERSION = 1;

export function instancesFileIn(stateDir) {
  return join(stateDir, "instances.json");
}

export function emptyInstances() {
  return { version: STATE_VERSION, instances: [] };
}

export function readInstances(file, { read = readFileSync } = {}) {
  try {
    const parsed = JSON.parse(read(file, "utf8"));
    if (!parsed || !Array.isArray(parsed.instances)) return emptyInstances();
    const instances = [];
    for (const raw of parsed.instances) {
      const { errors, instance } = validateInstance(raw, { id: raw?.id });
      if (!errors.length) instances.push(instance);
    }
    return { version: STATE_VERSION, instances };
  } catch {
    return emptyInstances();
  }
}

export function writeInstances(file, state, { write = writeFileSync, rename = renameSync, mkdir = mkdirSync, pid = process.pid } = {}) {
  mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${pid}.tmp`;
  write(temp, `${JSON.stringify({ version: STATE_VERSION, instances: state.instances }, null, 2)}\n`, { mode: 0o600 });
  rename(temp, file);
}

/** `id` from a display name: lower-case ascii words joined by dashes. */
export function slugId(name, taken = []) {
  const base = String(name || "instance")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "instance";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

function normalizeBasePath(value) {
  const text = String(value ?? "").trim().replace(/\/+$/g, "");
  if (!text) return "";
  return text.startsWith("/") ? text : `/${text}`;
}

/**
 * Validate one entry. Returns `{ errors, instance }`; `instance` is the
 * normalized form to persist (unknown fields dropped) and only meaningful when
 * `errors` is empty.
 */
export function validateInstance(raw, { id = null, home = homedir() } = {}) {
  const errors = [];
  const source = raw && typeof raw === "object" ? raw : {};
  const name = String(source.name ?? "").trim();
  if (!name) errors.push("name is required");
  if (name.length > 80) errors.push("name is too long (80 characters)");
  const kind = String(source.kind ?? "local");
  if (!INSTANCE_KINDS.includes(kind)) errors.push(`kind must be local or remote (got ${kind})`);

  const cleanId = id === null || id === undefined
    ? slugId(name)
    : String(id).trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(cleanId)) errors.push("id must be lower-case letters, digits and dashes");

  const instance = { id: cleanId, name, kind };
  if (kind === "remote") {
    let url = null;
    try {
      url = new URL(String(source.url ?? "").trim());
    } catch {
      errors.push("url is required for a remote instance");
    }
    if (url && url.protocol !== "http:" && url.protocol !== "https:") errors.push("url must be http(s)");
    if (url) instance.url = url.href;
    return { errors, instance };
  }

  const port = Number(source.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) errors.push("port must be an integer 1..65535");
  instance.port = port;
  const cwd = String(source.cwd ?? "").trim() || home;
  if (!isAbsolute(cwd)) errors.push("cwd must be an absolute path");
  instance.cwd = cwd;
  instance.basePath = normalizeBasePath(source.basePath);
  if (instance.basePath && !/^\/[A-Za-z0-9._~/-]*$/.test(instance.basePath)) errors.push("basePath must be a plain URL path");
  const runtime = String(source.runtime ?? "auto").trim();
  if (!["auto", "bun", "node"].includes(runtime) && !isAbsolute(runtime)) errors.push("runtime must be auto, bun, node or an absolute binary path");
  instance.runtime = runtime;
  return { errors, instance };
}

/** The URL a window should load for an entry. */
export function instanceUrl(entry) {
  if (entry.kind === "remote") return entry.url;
  return `http://127.0.0.1:${entry.port}${entry.basePath || ""}/`;
}

/** Whether a local instance serves files from THIS machine's filesystem.
 * Remote instances and container-backed local instances (Docker engine / WSL /
 * tunneled loopback) do not: a desktop path is not a server path there. */
export function sharesLocalFs(entry) {
  if (!entry || entry.kind !== "local") return false;
  if (entry.engine === "docker" || entry.runtime === "docker") return false;
  return true;
}

export function findInstance(file, id, { read = readFileSync } = {}) {
  return readInstances(file, { read }).instances.find((entry) => entry.id === id) ?? null;
}

/** Add or replace an entry. `id` null = new (slug from the name). */
export function upsertInstance(file, raw, { id = null, home = homedir() } = {}) {
  const state = readInstances(file);
  const existing = id ? state.instances.find((entry) => entry.id === id) : null;
  const taken = state.instances.map((entry) => entry.id).filter((other) => other !== id);
  const target = id ?? slugId(raw?.name ?? "", taken);
  const { errors, instance } = validateInstance(raw, { id: target, home });
  if (errors.length) return { errors };
  const index = state.instances.findIndex((entry) => entry.id === instance.id);
  if (index >= 0) state.instances[index] = instance;
  else state.instances.push(instance);
  writeInstances(file, state);
  return { errors: [], instance, created: !existing };
}

export function removeInstance(file, id) {
  const state = readInstances(file);
  const before = state.instances.length;
  state.instances = state.instances.filter((entry) => entry.id !== id);
  if (state.instances.length === before) return false;
  writeInstances(file, state);
  return true;
}
