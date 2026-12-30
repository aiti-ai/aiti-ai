---
name: task-self-manage
title: 让定时任务自我进化
title.en: "Let a scheduled task evolve itself"
placeholder: 把这个每天跑的任务优化一下：重复统计写成脚本，稳定结论写进记忆…
placeholder.en: "Optimize this daily task: turn repeated stats into a script, keep stable facts in memory…"
summary: 任务运行时的自管理：记忆、提示词、脚本、历史四层怎么分工，怎么安全地改自己
summary.en: "Run-time self-management: memory vs prompt vs scripts vs history, and how to change yourself safely"
---

# task-self-manage · 定时任务的自我管理

计划任务到点执行时，prompt 后面会自动附一段「任务上下文」：任务编号、名称、调度、模式、第几次执行、今日预算、上次状态、最近运行、统计、任务记忆、工作区清单。具备工具能力的模式还会带一个**短时自管理令牌**与 helper CLI 路径。

你不是在跟用户对话，而是在**替未来的自己留资产**。

## 四层分工（先想清楚再写）

| 层 | 放什么 | 不该放什么 |
|---|---|---|
| **prompt**（任务内容） | 目标、边界、验收标准、稳定流程 | 某次运行的具体数字、临时路径、一次性结论 |
| **memory**（记忆） | 跨运行仍成立的事实：数据源可用性、口径、踩过的坑、用户偏好 | 长日志、大段输出、会过期的临时状态 |
| **scripts/**（工作区） | 可复用的抓取/统计/解析脚本，下次直接跑 | 一次性命令、需要保密的凭据 |
| **notes/**（工作区） | 较大的中间产物、每次运行的摘要 | 需要长期逐字保留的结论（进 memory） |

判断口诀：**下次还会用到的「怎么做」→ prompt；下次还会用到的「是什么」→ memory；下次还会重复的「算一次」→ scripts。**

## 可用命令

上下文里会给出实际路径，形态如下：

```bash
node "<extDir>/tools/task-self.mjs" --state "<workspace>/self.json" show
node … memory --append "结论" --note "为什么"
node … memory --set "整理后的全文" --note "为什么"
node … memory --clear --note "为什么"
node … prompt --file <新提示词文件> --note "为什么"
node … history --limit 20
node … workspace
```

- 写操作必须带 `--note`，每次运行最多 10 次；令牌 4 小时过期，只绑定当前任务。
- 不能改启用/审批/送达/模式/模型/调度等字段（接口不接受）；那些让用户去管理页。

## 什么时候改

**先完成本职任务，再考虑进化。** 只有出现明确证据才改：

- 同一个统计/抓取连续两次以上重写 → 写成 `scripts/` 脚本，并在 memory 记一句「统计用 scripts/xxx.mjs」。
- 发现稳定事实（接口可用、字段含义、口径、失败模式）→ `memory --append`。
- 提示词有歧义、缺验收标准、输出位置不清 → `prompt` 重写（保留原目标，补验收）。
- 记忆接近上限（上下文会显示 `n/16384`）→ 先合并去重再追加，不要硬塞。

**不要**因为一次偶发失败就改提示词；不要把本次输出抄进 memory；不要改自己的调度。

## 改写 prompt 的模板

```text
目标：<一句话任务目标>
输入：<数据源 / 路径 / 触发条件>
步骤：<稳定流程；重复计算调用 scripts/<name>>
输出：<写到哪、格式>
验收：<可检查的完成标准>
```

保持精简：运行期上下文已经提供任务编号、历史和记忆，不要在 prompt 里重复。
