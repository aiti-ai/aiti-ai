/**
 * demo-lazy — 输入字数统计（按需加载演示，clientImmediately:false）。
 *
 * chatInputTop 插槽：输入非空时显示一行紧凑的 `N 字 · ≈M tokens`；空输入不渲染。
 * 启动阶段不预取 bundle，首次渲染 chatInputTop 时才拉取并注册（懒加载语义）。
 *
 * clientDependsOn: ["demo"] — 启动图 inject 边：提示本扩展的 bundle 依赖 demo
 * （informational，并行预取提示，不参与加载正确性）。
 */

export default {
  id: "demo-lazy",
  name: "输入统计 (Lazy Demo)",
  icon: "icon.svg",
  client: "dist/demo-lazy-client.mjs",

  server: {
    async startup() {
      // 无服务端逻辑——纯 client 演示。
    },
  },

  ui: {
    // 懒加载：启动阶段不 materialize，首次渲染到 chatInputTop 时才拉取并注册。
    clientImmediately: false,
    // 依赖边：bundle 依赖 demo 扩展（inject 边，informational）。
    clientDependsOn: ["demo"],
    // 懒加载 v2 两段式：toolbar 静态条目 = 物化前的零 bundle 入口（宿主渲染标准按钮，
    // 点击 → 物化 → 转发 client 注册条目 meta.onClick）。id 必须与 client 注册 id 一致。
    toolbar: [{
      id: "lazy-open",
      label: "Lazy",
      title: "i18n:it.lazy-open.title",
      icon: "icons/clock.svg",
    }],
    // 「标懒无效」反例保留：chatInputTop 常挂插槽，首渲染即物化——静态阶段也不渲染
    // （无 render 的声明被消费方过滤），真懒加载入口只能是 toolbar 静态条目/交互插槽。
    chatInputTop: [{ id: "lazy-stats", label: "demo 字数" }], // id 与 client 注册对齐（防 dev 错位告警）
    // 新会话欢迎页小组件（newSessionWidgets）：静态声明让条目在「自定义小组件」面板
    // 物化前可见；真 render 由 client 注册（id 对齐 widget-lazy）。欢迎页 Zone 挂载即物化。
    newSessionWidgets: [{ id: "widget-lazy", label: "懒加载示例小组件" }],
    i18n: {
      en: {
        "it.widget-lazy.title": "Lazy sample widget",
        "it.lazy-open.title": "demo-lazy: bundle loads on click (lazy-load v2 sample)",
        "it.lazy-open.title": "demo-lazy: bundle loads on click",
        "ext.displayName": "Demo Extension (Lazy)",
        "feat.lazy-stats": "demo word count",
        "feat.widget-lazy": "Lazy sample widget",
        "lazy.stats": "demo {chars} chars · ≈{tokens} tok",
      },
      "zh-CN": {
        "it.widget-lazy.title": "懒加载示例小组件",
        "it.lazy-open.title": "demo-lazy：点击时才加载本 bundle（懒加载 v2 样板）",
        "it.lazy-open.title": "demo-lazy：点击时才加载 bundle",
        "ext.displayName": "示例扩展（懒加载）",        "lazy.stats": "demo {chars} 字 · ≈{tokens} tok",
      },
    },
  },
};
