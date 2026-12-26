# Argo 兼容、工程包与步骤表

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

## Argo scenes.json 兼容

可以直接吃 Argo 的 `.scenes.json`（manifest）与其覆盖层/特效字段：

- **导入**：
  - API `POST .../scene/import-argo` `{project, manifest, config?, mode:"merge"|"append"|"replace"}`；
    `manifest` 为 Argo 数组（或 `{scenes:[...]}`）。`merge` 先按 `scene` 匹配步骤 `id`，
    再按旁白文案匹配，匹配不到的追加为 `wait` 步（旁白/覆盖层保留，动作后续补）。
  - 也支持 `POST .../projects/import` 直接传裸 Argo 数组 → 规范化为可运行的 scene
    （所有条目变成 wait 步；需要你补 click/type 等动作）。
- **导出**：`GET .../scene/export-argo?project=`（或面板「导出 Argo」）→ 裸 Argo 数组；
  `badge` 导出为 `callout`，`custom` HTML block 不带出（warning）。
- **字段**：`scene/text/voice/model/playbackSpeed/overlay.type/placement/motion/autoBackground`
  与 Argo 一致；12 个 block 名称一致；`badge`/`custom` 是我们的扩展。
- **motion**：`none|fade-in|slide-in` 原样；Argo 的 GSAP 对象会映射为
  `slide-in`（声明了位移）或 `fade-in`（warning，不执行原始 GSAP）。
- **hf-component / hf-block**：无等价物，导入时丢弃并 warning。
- **guard / expect / checks**：Argo 没有等价物，导出时丢弃并 warning（scene 级 `checks` 同样丢弃）。
- **config 快照**（JSON 形式的 argo.config 片段）：`video`/`tts`/`export`/`overlays`
  映射到本扩展的 `target/capture/cursor/tts/output`（shader 转场 → flash-white）。

## 工程包 zip 与 Excel/CSV 步骤表

场景面板的「导入 ▾ / 导出 ▾」默认格式是**工程包 zip**（我们的格式：scene.json + scripts/ + assets/ + blocks，
`GET .../projects/bundle?project=` / `POST .../projects/bundle-import`）；下拉可切换到 Argo 或步骤表。

**步骤表**（Excel .xlsx / CSV，中文表头：步骤/动作/说明/旁白/目标/覆盖层/运镜/特效/时长ms/备注）
是给人看、也可改的流程描述文档：

- **导出**：`GET .../scene/export-sheet?project=&format=xlsx|csv`（面板「导出 ▾」→ Excel/CSV）。
  每步一行；动作字段溢出到「备注」JSON 列。
- **导入（AI 识别）**：`POST .../scene/import-sheet?project=&mode=merge|append|replace`（body = xlsx/csv 原始字节；
  面板「导入 ▾」→ Excel/CSV）。服务端解析表格后交给宿主 AI 通道，把行描述转换成真实 scene 步骤
  （选择最接近的真实 action、补齐必填字段、旁白逐字保留；仅旁白/覆盖层的行变成 `wait` 步），
  再走 validateScene 校验后写入。需要宿主 invokeAI（同 script-patch/subtitle-translate），否则 503。
  上限 400 行 / 20MB；`save=0` 可只试转换不落盘。
- 修改表里描述后重新导入（merge）即可让 AI 更新对应步骤；整体重写用 replace。
