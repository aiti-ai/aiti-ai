# @aiti-ai/aiti-model-wizard

> 引导添加 AI 提供商/模型：目录搜索（models.dev + 国内 AI 目录，中英文，贴 API 地址也能反向搜到）→ 填 token → 测试（2xx/429 都算通过）→ 选/输模型 → 写 models.json；找不到用 baseUrl 反向匹配（任意文档/代码片段自动提取 URL）/ 自动探测（漏 v1/v2 也能补，命中带 key 拉模型列表 + OpenAPI/模型前缀品牌信号）；编辑时 token 打码不返回前端

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: AI 能力 · tags: `model` · `provider` · `wizard` · `onboarding` · `models.dev` · `catalog`

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-model-wizard/` 后 reload。

## 模型启用/禁用与 free 自动聚合

- **默认全部启用**：`models.json` 顶层 `disabledModels` 只记录你明确禁用的模型（显式 `provider/model`，无通配符）；新装的模型自动可见可用。
- 模型列表页的「AI 可用模型」卡：取消勾选即禁用（从模型选择器与会话列表移除），重新勾选恢复；provider 全部关闭会展开为该 provider 当前每个模型的显式条目。
- combo 成员池与启用/禁用无关：编辑组合时可选全部模型，保存后是显式成员列表；禁用成员在池中带标记但仍可选用。
- 聚合组与虚拟模型都支持**备注（note）**：在聚合编辑器里填写，会显示在模型选择器对应行（自动生成的 free 聚合组自带默认备注）。
- free 插件（Freeflow/Bansos/opencode-free 等）安装后自动生成 `<provider>-combo/free`，成员为创建时快照；Free 页可一键同步成员。不想要时直接禁用该 combo 虚拟模型即可（provider 仍存在，不会重建）。
- 历史 `settings.json` 的 `enabledModels` 白名单会在首次加载模型列表时一次性迁移为 `disabledModels`（备份 settings.json + 写迁移报告）；没有该配置则不动作。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-model-wizard.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-model-wizard.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
## Agent skill

skills.sh 生态可单装本扩展的 agent skill（`model-wizard`——搜提供商目录 → 填 token → 测连通 → 写 models.json（多 key 轮转））：

```sh
npx skills add aiti-ai/aiti-ai --skill model-wizard -a claude-code
```

也支持免安装直接用：`npx skills use aiti-ai/aiti-ai@model-wizard`。

## License