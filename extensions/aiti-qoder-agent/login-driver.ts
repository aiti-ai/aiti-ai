/**
 * aiti-qoder-agent · 受控登录 driver（外部 Agent 受控登录标准，共享层 controlled-login.mjs）。
 *
 * 独立成模块的原因：index.ts 顶部有 WASM 客户端预热副作用（createClient），driver 要进
 * 无副作用测试面（_shared/controlled-login.test.mjs fixture），不能拉它。
 *
 * 模式 A url-only：spawn `qodercli|qoderclicn login` + NO_BROWSER=true（官方无浏览器通道，
 * URL 抓取实测 qodercli 1.1.17：stdout `https://…/device/selectAccounts?challenge&nonce&…`）。
 * cn/intl 两变体域名不同（qoder.com.cn / qoder.com）——正则不钉域名，CLI 自己按 HOME 定。
 */
// 受控登录共享层（权威源 pi-web-ext/_shared/controlled-login.mjs，副本随扩展部署——改动须双向同步）
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { whichBin } from "@aiti-ai/ext-shared/exec-async";
import { cleanEnv, tailLine } from "@aiti-ai/ext-shared/controlled-login";

export type { QoderVariant } from "./variants.ts";
import type { QoderVariant } from "./variants.ts";

/** login CLI 路径（与 index.ts QoderHandle.start 同源：env 覆盖 > 约定名）。 */
export function qoderLoginBin(variant: QoderVariant): string {
  return variant === "cn"
    ? (process.env.QODER_CLI_CN_PATH || "qoderclicn")
    : (process.env.QODER_CLI_PATH || "qodercli");
}

/**
 * npm 安装（@qoder-ai/qodercli ≥1.1.108）的入口是 Node bundle，不是原生 exe： // cjk-ok
 * `<prefix>/node_modules/@qoder-ai/qodercli/bundle/qodercli.js`。npm 在 bin 目录放的是 // cjk-ok
 * shim（Windows 上 .cmd/.ps1 加一个 CreateProcess 启动不了的无扩展名 sh 包装），直接 // cjk-ok
 * spawn 必挂；解析到真实入口后由 resolveCliLaunch / buildLogin 用 node 包裹启动，探针 // cjk-ok
 * 证据键（realpath）也与句柄的 cliPath 对齐。 // cjk-ok
 */
export function npmQoderCliBundle(bin: string, fromDir?: string | null, home = homedir()): string | null {
  const rel = join("node_modules", "@qoder-ai", bin, "bundle", `${bin}.js`);
  const roots = [
    fromDir ? join(fromDir, rel) : null, // Windows npm prefix
    fromDir ? join(fromDir, "..", "lib", rel) : null, // POSIX prefix/bin -> prefix/lib
    fromDir ? join(fromDir, "..", rel) : null,
    process.env.APPDATA ? join(process.env.APPDATA, "npm", rel) : null,
    process.env.ProgramFiles ? join(process.env.ProgramFiles, "nodejs", rel) : null,
    join(home, ".npm-global", "lib", rel),
    join("/usr/local/lib", rel),
    join("/usr/lib", rel),
    join("/opt/homebrew/lib", rel),
  ];
  for (const p of roots) {
    if (!p) continue;
    try { if (statSync(p).isFile()) return p; } catch { /* next root */ }
  }
  return null;
}

/**
 * CLI 二进制解析：env 直指文件 > PATH 命中 > 安装位兜底 > npm bundle > null。 // cjk-ok
 * Windows 实测装态：qoderclicn 落在 ~/.qoder-cn/bin/qoderclicn/qoderclicn.exe 且 PATH 上
 * 只有 IDE 命令 `qoder`（D:\apps\Qoder\bin，code 式启动器非 agent CLI）——只认 PATH 会漏注册。
 * intl 同构目录 ~/.qoder/bin/qodercli/ 一并兜底；npm 装态则兜到 Node bundle。 // cjk-ok
 * home 参数仅供测试注入。 // cjk-ok
 */
export function resolveQoderCli(variant: QoderVariant, home = homedir()): string | null {
  // Windows 坑：whichBin 对 PATH 上的同名**目录**也放行（X_OK 对目录恒真，实测
  // ~/.qoder-cn/bin 在 PATH 时命中目录 bin/qoderclicn），spawn 目录必挂——只认文件
  const isFile = (p: string | null): p is string => {
    if (!p) return false;
    try { return statSync(p).isFile(); } catch { return false; }
  };
  const bin = qoderLoginBin(variant);
  // 显式 env 指向真实文件时原样采用（脚本入口由启动层用 node 包裹，不在这里改写） // cjk-ok
  const configured = variant === "cn" ? process.env.QODER_CLI_CN_PATH : process.env.QODER_CLI_PATH;
  if (configured && isFile(configured)) return configured;
  const hit = whichBin(bin);
  if (isFile(hit)) {
    // PATH 命中的是 npm shim（Windows 上无扩展名/.cmd）→ 换到它旁边的 Node bundle // cjk-ok
    if (process.platform === "win32" && !/\.exe$/i.test(hit)) {
      return npmQoderCliBundle(bin, dirname(hit), home) ?? hit;
    }
    return hit;
  }
  const exe = process.platform === "win32" ? `${bin}.exe` : bin;
  const p = join(home, variant === "cn" ? ".qoder-cn" : ".qoder", "bin", bin, exe);
  if (existsSync(p) && isFile(p)) return p;
  return npmQoderCliBundle(bin, null, home);
}

/** login URL 抓取（设备选择页，两区域域名都命中）。 */
export function extractQoderLoginUrl(text: string): string | null {
  const m = /https?:\/\/\S*\/device\/selectAccounts\?\S+/.exec(text);
  return m ? m[0] : null;
}

/** 结果判定：退出码 0 → success；其余 failed（尾行透出）。 */
export function interpretQoderLogin(code: number | null, stdout: string, stderr: string): { state: "success" | "failed"; error?: string } {
  if (code === 0) return { state: "success" };
  return { state: "failed", error: tailLine(stderr) || tailLine(stdout) || `qodercli login 异常退出（code=${code ?? "signal"}）` };
}

export const qoderLoginDriver = {
  agentId: "qoder",
  mode: "url" as const,
  loginTimeoutMs: 330_000,
  buildLogin: ({ runtime }: { runtime: string }) => {
    // npm 装态 runtime 是 JS bundle：controlled-login 直接 spawn cmd， // cjk-ok
    // 不经过 resolveCliLaunch 的脚本入口包裹，这里自己用 node 启动。 // cjk-ok
    const script = /\.(cjs|mjs|js)$/i.test(runtime);
    return {
      cmd: script ? process.execPath : runtime,
      args: script ? [runtime, "login"] : ["login"],
      env: cleanEnv({ NO_BROWSER: "true" }),
    };
  },
  extractUrl: extractQoderLoginUrl,
  interpret: interpretQoderLogin,
};
