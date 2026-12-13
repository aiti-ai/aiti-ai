/**
 * demo-lazy client — 懒加载 v2 两段式样板（manifest 静态条目 + client onClick）。
 *
 * toolbar：index.ts 声明静态条目 { id: "lazy-open", label, icon }——宿主在 client
 * 物化前渲染标准按钮（零 bundle 入口）；点击 → staticClickForwarder 物化本 bundle →
 * 转发到下方注册条目的 meta.onClick。**id 必须与 index.ts 静态声明一致**（对齐陷阱
 * 见 docs/aiti-ext-lazy-loading-plan.md §5.5-4）。
 *
 * chatInputTop「lazy-stats」动态行保留作「标懒无效」反例：chatInputTop 是常挂插槽，
 * 首渲染即物化——真懒加载不能依赖它（静态阶段它也不渲染，无 render 的声明会被消费方过滤）。
 */
export default function register(ctx) {
  const { h, t } = ctx;

  function InputStats(props) {
    const value = props.inputValue ?? "";
    if (!value) return null;
    // 小屏隐藏（2026-09-15）：行内 nowrap+flexShrink:0 大件在 375px 输入条会挤爆
    // textarea（v4 右端组变宽后必现）——插槽条目规范：行内装饰件必须自我门控小屏。
    if (typeof matchMedia === "function" && matchMedia("(max-width: 768px)").matches) return null;
    let cjk = 0;
    for (const ch of value) if (/[\u4e00-\u9fff\u3040-\u30ff]/.test(ch)) cjk++;
    const tokens = cjk + Math.ceil((value.length - cjk) / 4);
    return h("span", {
      title: t("lazy.stats", { chars: value.length, tokens }),
      style: {
        fontSize: 10, color: "var(--text-dim)", flexShrink: 0,
        whiteSpace: "nowrap", userSelect: "none",
      },
    }, t("lazy.stats", { chars: value.length, tokens }));
  }

  ctx.registerItems("chatInputTop", [{ id: "lazy-stats", render: InputStats }]);

  // ── 新会话欢迎页小组件（newSessionWidgets；docs/pi-web-new-session-widgets-plan.md）──
  // 懒扩展的推荐接入形态：index.ts 静态声明（进自定义面板）+ 此处运行时注册（真 render）。
  // 欢迎页 Zone 挂载即物化本 bundle（宿主 INTERACTIVE_SLOTS 语义）；extra 只喂数据
  // {cwd,isMobile,area}（插槽 extra 红线）。动作类 widget 参考写法（判空降级红线）：
  //   const svc = ctx.getExtService?.("pi-web.session"); svc?.open?.(id);
  function LazyWidgetCard(props) {
    const cwd = props.cwd ?? null;
    const shortCwd = cwd ? cwd.replace(/^\/home\/[^/]+/, "~") : null;
    return h("div", {
      style: {
        height: "100%", minHeight: 0, display: "flex", alignItems: "center", gap: 10,
        border: "1px dashed var(--border)", borderRadius: "10px",
        padding: "0 12px", background: "var(--bg)", overflow: "hidden",
      },
    },
      h("span", { style: { fontSize: 16, flexShrink: 0 } }, "🧪"),
      h("div", { style: { minWidth: 0, display: "flex", flexDirection: "column", gap: "2px" } },
        h("span", {
          style: {
            fontSize: 12, color: "var(--text)", fontWeight: 600,
            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          },
        }, "懒加载示例小组件（demo-lazy）"),
        h("span", {
          style: {
            fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)",
            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          },
        }, `area=${props.area ?? "?"} · cwd=${shortCwd ?? "—"}`),
      ),
    );
  }
  ctx.registerItems("newSessionWidgets", [
    {
      id: "widget-lazy",
      render: LazyWidgetCard,
      meta: { title: "i18n:it.widget-lazy.title", areas: ["top", "bottom"], defaultArea: "bottom", w: 4, h: 1 },
    },
  ]);


  // 两段式另一半：静态条目 id 同名注册（带行为）。物化完成后注册条目按 (extId,id)
  // 覆盖静态条目——按钮外观不变（同 icon/label），行为从「转发器」切到本 onClick。
  let loadedAt = null;
  ctx.registerItems("toolbar", [
    {
      id: "lazy-open",
      meta: {
        label: "Lazy",
        title: "i18n:it.lazy-open.title",
        icon: { svg: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>' },
        onClick: () => {
          loadedAt = loadedAt ?? new Date();
          // 非 blocking toast（2026-09-10）：alert 会冻结渲染进程（自动化/测试场景
          // 表现为整页卡死，需 dialog 解除）。注意 ctx.h 是 React.createElement——
          // 返回的是 React 元素不是 Node，直接 appendChild 会炸；这里用原生 DOM。
          const toast = document.createElement("div");
          toast.textContent = `demo-lazy 已物化 ✓\n本 bundle 于 ${loadedAt.toLocaleTimeString()} 首次点击时加载（此前零请求）。`;
          Object.assign(toast.style, {
            position: "fixed", right: "20px", top: "20px", zIndex: "2147483647",
            maxWidth: "360px", padding: "10px 14px", borderRadius: "10px",
            background: "rgba(20,22,26,.92)", color: "#e8eaed",
            border: "1px solid rgba(255,255,255,.16)",
            font: "12px/1.6 ui-monospace,monospace",
            whiteSpace: "pre-line", boxShadow: "0 8px 24px rgba(0,0,0,.35)",
            cursor: "pointer",
          });
          toast.title = "点击关闭";
          toast.onclick = () => toast.remove();
          document.body.appendChild(toast);
          setTimeout(() => toast.remove(), 5000);
        },
      },
    },
  ]);
}
