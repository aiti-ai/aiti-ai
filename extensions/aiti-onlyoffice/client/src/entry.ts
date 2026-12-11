/**
 * aiti-onlyoffice · client entry (M2 + container one-click plan).
 *
 * Registration criterion: feature `onlyoffice.enabled` on → register the word/sheet/slide
 * providers (separately, so each can carry its own default). **Reachability does not affect
 * registration**: when unreachable the view renders the setup panel (one-click container start /
 * manual command / check again) and enters the editor in place once ready. Feature off = the user
 * explicitly did not enable it, so no menu entries are added.
 *
 * Saving does not go through a ContentProvider (DS writes straight to the server through its
 * callback); only editor providers are registered here.
 */
import { whenAitiEditorReady } from "@aiti-ai/ext-shared/aiti-editor-inject";
import { initHost } from "./host";
import { renderOnlyofficeView } from "./oo-view";

interface ProviderSpec {
  id: string;
  displayName: string;
  extensions: string[];
  about: { summary: string; capabilities: string[]; limits: string[]; vendor: string };
}

const PROVIDERS: ProviderSpec[] = [
  {
    id: "aiti-onlyoffice.docx",
    displayName: "Word（OnlyOffice）",
    extensions: [".docx", ".doc", ".odt"],
    about: {
      summary: "OnlyOffice DocumentServer 深度保真 Word 编辑（完整排版还原；.doc/.odt 老格式原生编辑）",
      capabilities: ["完整保真渲染与编辑（与桌面 Word 同引擎）", "DS 侧保存（forcesave/自动保存经 callback 直写服务端）", "批注 / 修订 / 目录 / 文本框等复杂排版", "文件变化实时跟随（mtime → key 变 → DS 重拉）"],
      limits: ["需要本机 Docker 运行 OnlyOffice DocumentServer（可视图内一键启动，参数可核实）", "容器不可达时视图显示启动引导面板（不会静默失败）", "AGPL 社区版（隔离于本扩展，不装即无）"],
      vendor: "OnlyOffice DocumentServer (AGPL-3.0 社区版，Docker)",
    },
  },
  {
    id: "aiti-onlyoffice.sheet",
    displayName: "Excel（OnlyOffice）",
    extensions: [".xlsx", ".xlsm", ".xls", ".ods"],
    about: {
      summary: "OnlyOffice DocumentServer 深度保真 Excel 编辑（.xls/.ods 老格式原生编辑）",
      capabilities: ["完整保真渲染与编辑（公式 / 图表 / 透视表 / 条件格式）", "DS 侧保存（forcesave/自动保存经 callback 直写服务端）", "文件变化实时跟随"],
      limits: ["需要本机 Docker 运行 OnlyOffice DocumentServer（可视图内一键启动）", "容器不可达时视图显示启动引导面板", "AGPL 社区版（隔离于本扩展）"],
      vendor: "OnlyOffice DocumentServer (AGPL-3.0 社区版，Docker)",
    },
  },
  {
    id: "aiti-onlyoffice.slide",
    displayName: "PowerPoint（OnlyOffice）",
    extensions: [".pptx", ".ppt", ".odp"],
    about: {
      summary: "OnlyOffice DocumentServer 深度保真 PPT 编辑（.ppt/.odp 老格式原生编辑）",
      capabilities: ["完整保真渲染与编辑（母版 / 动画占位 / 形状）", "DS 侧保存（forcesave/自动保存经 callback 直写服务端）"],
      limits: ["需要本机 Docker 运行 OnlyOffice DocumentServer（可视图内一键启动）", "容器不可达时视图显示启动引导面板", "AGPL 社区版（隔离于本扩展）"],
      vendor: "OnlyOffice DocumentServer (AGPL-3.0 社区版，Docker)",
    },
  },
];

function registerProviders(): void {
  whenAitiEditorReady(() => {
    const we = (window as any).__aitiEditor;
    const disposables: Array<() => void> = (window as any).__aitiOnlyofficeDisposables || [];
    for (const off of disposables) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    disposables.length = 0;

    for (const spec of PROVIDERS) {
      disposables.push(
        we.registerEditorProvider({
          id: spec.id,
          displayName: spec.displayName,
          sourceExt: "aiti-onlyoffice",
          selector: { extensions: spec.extensions },
          capabilities: ["preview", "edit"],
          defaultCapability: "edit",
          about: spec.about,
          render: (host: any, c: any) => renderOnlyofficeView(host, c),
        }),
      );
    }
    (window as any).__aitiOnlyofficeDisposables = disposables;
  });
}

/** Feature gate only: `onlyoffice.enabled` off = the user opted out → no menu entry. */
async function tryRegister(ctx: Record<string, any>): Promise<void> {
  const apiUrl = (p: string) => (typeof ctx.apiUrl === "function" ? ctx.apiUrl(p) : p);
  let status: any = null;
  try {
    status = await fetch(apiUrl("/api/extensions/aiti-onlyoffice/status"), { cache: "no-store" }).then((r) => r.json());
  } catch {
    return; // status unreachable: no provider (the feature flag cannot be confirmed)
  }
  if (!status?.ok || !status.enabled) {
    console.log("[aiti-onlyoffice] 不注册 provider：" + (status?.message || "功能未开启"));
    return;
  }
  if (!status.available) console.log("[aiti-onlyoffice] DocumentServer 不可达：注册 provider 并显示启动引导面板");
  registerProviders();
}

function register(ctx: Record<string, any>): void {
  initHost(ctx);
  (window as any).__aitiOnlyofficeApiUrl = (p: string) => (typeof ctx.apiUrl === "function" ? ctx.apiUrl(p) : p);
  // 状态探测（/status）推到「编辑器首次就绪」——即用户第一次打开文件/用编辑器时，
  // 开页不再打这个请求。provider 晚到注册由编辑器仲裁层重新仲裁当前文件
  // （registry.registerEditorProvider → fireActiveChange）。
  whenAitiEditorReady(() => {
    void tryRegister(ctx);
  });
}

export default register;
