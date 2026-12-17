/**
 * 路径探测：桥 / stdio shim 的安装态优先，仓库检出兜底（跨平台：os.homedir()，禁手拼 /home/xxx）
 */
import { homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";

/**
 * Candidate roots, in priority order: explicit directory env (isolated instances) →
 * prod layer → dev layer. Same precedence as @aiti-ai/ext-shared/paths (inlined: the
 * VS Code extension is a standalone package).
 */
function webRoots(): string[] {
  const roots: string[] = [];
  const dataRoot = (process.env.PI_WEB_DATA_DIR || "").trim();
  if (dataRoot) roots.push(join(dataRoot, ".."));
  const extRoot = (process.env.PI_WEB_EXTENSIONS_DIR || "").trim();
  if (extRoot) roots.push(join(extRoot, ".."));
  const devSuffix = (process.env.PI_WEB_DEV_DIR || "").trim();
  roots.push(join(homedir(), ".pi", "web"));
  roots.push(join(homedir(), ".pi", devSuffix ? `web-${devSuffix}` : "web-dev"));
  return [...new Set(roots)];
}

/** Installed copies (extman reconcile), highest priority first. */
const INSTALLED = webRoots().map((root) => join(root, "node_modules", "@aiti-ai", "aiti-bridge"));
/** Source checkout fallback for development machines (override: AITI_DEVTOOLS_REPO). */
const REPO = process.env.AITI_DEVTOOLS_REPO
  ? join(process.env.AITI_DEVTOOLS_REPO, "packages", "aiti-bridge")
  : join(homedir(), "workspace", "aiti-ai", "packages", "aiti-bridge");

/** 桥：自带（vsix dist/bridge/aiti-bridge/bin）> 安装态 > 仓库检出 */
export function resolveBridgePath(override?: string, extRoot?: string): string | undefined {
  if (override && override.trim()) return override.trim();
  const list = [
    ...(extRoot ? [join(extRoot, "dist", "bridge", "aiti-bridge", "bin", "aiti-bridge.mjs")] : []),
    ...INSTALLED.map((root) => join(root, "bin", "aiti-bridge.mjs")),
    join(REPO, "bin", "aiti-bridge.mjs"),
  ];
  return list.find((p) => existsSync(p));
}

/** shim：自带（dist/bridge 根）> 安装态 bin > 仓库 bin（两种布局位置不同，单独列） */
export function resolveShimPath(override?: string, extRoot?: string): string | undefined {
  if (override && override.trim()) return override.trim();
  const list = [
    ...(extRoot ? [join(extRoot, "dist", "bridge", "aiti-mcp-shim.cjs")] : []),
    ...INSTALLED.map((root) => join(root, "bin", "aiti-mcp-shim.cjs")),
    join(REPO, "bin", "aiti-mcp-shim.cjs"),
  ];
  return list.find((p) => existsSync(p));
}
