/**
 * aiti-channels · cc-connect config + runtime diagnostics
 *
 * Purpose: the panel should say what is wrong, not make the user dig through
 * ~/.cc-connect/cc-connect.log. Two layers:
 *
 *   config  — static checks over the parsed config.toml: required platform
 *             fields, placeholder values ("1"/"test"/…), invalid listen ports,
 *             projects without platforms, duplicate project names.
 *   runtime — the tail of the instance log: auth failures, bind errors, panics,
 *             unknown agent types and other ERROR lines.
 *
 * The report carries stable codes + params instead of prose so the client can
 * render it in the active locale (see the DIAGNOSTICS strings in index.ts ui.i18n).
 *
 * Guardrails: never echo option values (they are credentials); the log is read
 * tail-first with a byte cap (no multi-MB sync reads, no polling — this runs on
 * demand when the panel refreshes its status).
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { CcConfig } from "./config.ts";
import { platformSchema } from "./platform-schema.ts";

export type DiagLevel = "error" | "warn";

export interface Diag {
  level: DiagLevel;
  /** Stable id the client maps to a localized sentence. */
  code: string;
  /** "project · platform" or "project". */
  scope?: string;
  params?: Record<string, string | number>;
}

export interface DiagReport {
  items: Diag[];
  errors: number;
  warnings: number;
}

/** Values a wizard or a hurried copy/paste leaves behind — never valid credentials. */
const PLACEHOLDER_RE = /^(1|2|3|0|test|demo|xxx+|todo|tbd|changeme|placeholder|example|your[_-]?\w*)$/i;
/** Option keys that must never hold a placeholder, whatever the schema says. */
const CREDENTIAL_KEY_RE = /(secret|token|key|password|client_id|app_id|agent_id|webhook|code)$/i;

function isBlankOrPlaceholder(v: string): boolean {
  const s = String(v ?? "").trim();
  return s === "" || PLACEHOLDER_RE.test(s);
}

function scopeOf(project: string, platform?: string): string {
  return platform ? `${project} · ${platform}` : project;
}

/** Static checks over a parsed config.toml. */
export function configDiagnostics(cfg: CcConfig | null | undefined): Diag[] {
  const out: Diag[] = [];
  if (!cfg) return out;

  const seen = new Set<string>();
  for (const project of cfg.projects || []) {
    if (seen.has(project.name)) {
      out.push({ level: "warn", code: "config.duplicate-project", scope: project.name });
    }
    seen.add(project.name);

    const platforms = project.platforms || [];
    if (platforms.length === 0) {
      out.push({ level: "warn", code: "config.no-platforms", scope: scopeOf(project.name) });
      continue;
    }

    for (const platform of platforms) {
      const scope = scopeOf(project.name, platform.type);
      const schema = platformSchema(platform.type);
      const opts = platform.options || {};

      const schemaFields = schema?.fields || [];
      const reported = new Set<string>();
      const push = (d: Diag) => {
        const key = `${d.code}|${d.scope}|${d.params?.field ?? ""}`;
        if (reported.has(key)) return;
        reported.add(key);
        out.push(d);
      };

      // 1) required / secret fields the schema declares must be present
      for (const field of schemaFields) {
        if (!field.required && !field.secret) continue;
        const value = String(opts[field.key] ?? "");
        if (value.trim() === "") {
          push({
            level: field.required ? "error" : "warn",
            code: "config.missing",
            scope,
            params: { field: field.key },
          });
        }
      }

      // 2) placeholder values: any credential-looking option (schema-declared or
      // not) and anything the schema calls required
      for (const [key, raw] of Object.entries(opts)) {
        const field = schemaFields.find((f) => f.key === key);
        if (!field?.required && !field?.secret && !CREDENTIAL_KEY_RE.test(key)) continue;
        const value = String(raw ?? "");
        if (value.trim() === "") continue; // covered by the missing check above
        if (isBlankOrPlaceholder(value)) {
          push({ level: "error", code: "config.placeholder", scope, params: { field: key } });
        }
      }

      // 3) listen ports: privileged or out-of-range ports fail at bind time
      const portRaw = String(opts.port ?? "").trim();
      if (portRaw !== "") {
        const port = Number(portRaw);
        if (!/^\d+$/.test(portRaw) || !Number.isInteger(port) || port < 1024 || port > 65535) {
          out.push({
            level: "error",
            code: "config.port",
            scope,
            params: { field: "port", value: portRaw },
          });
        }
      }
    }
  }
  return out;
}

/** Read the last `maxBytes` of a file (tail-first: log files grow forever). */
function readTail(file: string, maxBytes: number): string {
  try {
    const { size } = statSync(file);
    if (!size) return "";
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function timeOf(line: string): string {
  const m = /time=([0-9T:.+\-]+)/.exec(line);
  return m ? m[1] : "";
}

function msgOf(line: string): string {
  const m = /msg="([^"]*)"/.exec(line);
  return m ? m[1] : "";
}

/** Runtime checks over the tail of the instance log. */
export function runtimeDiagnostics(logPath: string, cfg: CcConfig | null | undefined, maxBytes = 262144): Diag[] {
  const tail = readTail(logPath, maxBytes);
  if (!tail.trim()) return [];
  const all = tail.split(/\r?\n/);
  // Only look at the current run: a problem fixed by a restart must not keep
  // showing up forever. The last "cc-connect is running" line marks the start.
  let startIdx = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].includes('msg="cc-connect is running"')) { startIdx = i; break; }
  }
  const lines = startIdx >= 0 ? all.slice(startIdx) : all;
  const out: Diag[] = [];

  // --- DingTalk auth failures -------------------------------------------
  const authLines = lines.filter((l) => l.includes("authFailed") || l.includes("鉴权失败"));
  if (authLines.length > 0) {
    // Attribute: a configured stream that never logged "stream connected" is the suspect.
    const connected = new Set<string>();
    for (const l of lines) {
      const m = /stream connected.*?client_id=(\S+)/.exec(l);
      if (m) connected.add(m[1]);
    }
    const suspects: string[] = [];
    for (const project of cfg?.projects || []) {
      for (const platform of project.platforms || []) {
        if (platform.type !== "dingtalk") continue;
        const cid = String((platform.options || {}).client_id ?? "").trim();
        if (cid && !connected.has(cid)) suspects.push(project.name);
      }
    }
    out.push({
      level: "error",
      code: "runtime.dingtalk-auth",
      scope: suspects.length ? suspects.join(", ") : undefined,
      params: { count: authLines.length, last: timeOf(authLines[authLines.length - 1]) },
    });
  }

  // --- listener bind failures -------------------------------------------
  const bindLines = lines.filter((l) => l.includes("bind: permission denied") || l.includes("address already in use"));
  if (bindLines.length > 0) {
    out.push({
      level: "error",
      code: "runtime.bind",
      params: { count: bindLines.length, last: timeOf(bindLines[bindLines.length - 1]) },
    });
  }

  // --- crashes / unsupported agent types ---------------------------------
  const panicLines = lines.filter((l) => l.includes("panic:") || l.includes("level=ERROR") && l.includes("panic"));
  if (panicLines.length > 0) {
    out.push({ level: "error", code: "runtime.panic", params: { count: panicLines.length } });
  }
  const agentLines = lines.filter((l) => /unknown agent|unsupported agent|agent type .* not/i.test(l));
  if (agentLines.length > 0) {
    out.push({ level: "error", code: "runtime.agent", params: { count: agentLines.length } });
  }

  // --- other ERROR lines, grouped by their format string -----------------
  const skip = new Set([...bindLines, ...panicLines, ...agentLines, ...authLines]);
  const groups = new Map<string, number>();
  for (const l of lines) {
    if (!l.includes("level=ERROR") || skip.has(l)) continue;
    const key = msgOf(l) || "(no msg)";
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  if (groups.size > 0) {
    const msgs = [...groups.keys()].slice(0, 3).join(" | ");
    out.push({
      level: "warn",
      code: "runtime.error",
      params: { count: [...groups.values()].reduce((a, b) => a + b, 0), msg: msgs },
    });
  }

  return out;
}

/** Full report for one instance (config file + its log file). */
export function collectDiagnostics(cfg: CcConfig | null | undefined, logPath: string): DiagReport {
  const items = [...configDiagnostics(cfg), ...runtimeDiagnostics(logPath, cfg)];
  return {
    items,
    errors: items.filter((i) => i.level === "error").length,
    warnings: items.filter((i) => i.level === "warn").length,
  };
}
