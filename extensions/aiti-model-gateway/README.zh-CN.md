# @aiti-ai/aiti-model-gateway

> 把 pi-web 里**已配置好的模型**导出为 OpenAI 兼容 API（chat completions / Anthropic messages / OpenAI responses / Gemini generateContent——流式 + tools——外加模型列表与图像生成），外部 agent CLI 即插即用，全程接触不到真实 provider 与其凭据。

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

## 工作原理

- 模型的唯一事实源：`~/.pi/agent/models.json`（或 `PI_MODELS_JSON`）。
- 线路协议：OpenAI chat completions（流式、tools）、Anthropic messages、OpenAI responses、Gemini `v1beta` generateContent、模型列表、图像。
- 认证：网关签发的 token（`aigw_*`），落盘只存 `sha256(salt:token)`。
- 注意：本地两个实例都以 `API_ALLOW_ORIGINS=*` 运行（devtools 桥历史遗留），宿主 CORS/origin 门不保护此端点——一旦暴露到 localhost 之外，网关 token 才是真正的防线。

```
外部 agent ──Bearer aigw_…──▶ pi-web 扩展 ──▶ pi ModelRuntime ──▶ provider
                       （网关 token 校验）      （复用已配置的凭据）
```

## 端点

Base URL：`http://<host>:<port><basePath>/api/extensions/aiti-model-gateway/v1`
（不带 `v1/` 段的路径同样接受）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活 + 认证模式；无需 token |
| GET | `/models` | 有可用凭据的 chat 模型（`id = provider/modelId`）+ 图像模型；`?all=1` 列全量目录 |
| POST | `/chat/completions` | 流式（`stream:true`）与非流式；支持 `tools` |
| POST | `/images/generations` | OpenAI 形态；`response_format: b64_json`（默认）或 `url` |
| GET | `/files/images/<name>` | `response_format:"url"` 的文件输出（不可猜测的能力 URL，token 不进查询串） |
| POST | `/messages` | Anthropic Messages（Claude Code 及一切走 `ANTHROPIC_BASE_URL` 的客户端） |
| POST | `/responses` | OpenAI Responses（Codex ≥0.5x 线路协议，含 function_call 往返） |
| POST | `/v1beta/models/<model>:generateContent` `:streamGenerateContent` | Gemini REST（gemini-cli）；model 段可含 `/`（pi ref 形态） |
| GET | `/v1beta/models` | Gemini 形态的模型列表 |
| GET/POST/DELETE | `/admin/tokens[/<id>]` | 创建（明文仅返回一次）/ 列表 / 吊销 |
| GET/POST | `/admin/config` | 别名、requireToken、并发上限、超时 |
| GET | `/admin/usage` | 网关流量（aiti-ai-usage 维度或 jsonl 兜底尾部） |
| POST | `/embeddings` `/completions` | 501，标准错误信封 |

## 快速开始

```bash
BASE=http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway

# 1) 看看有什么可用（还没有任何 token 时为开放模式）
curl -s $BASE/health
curl -s $BASE/v1/models | head -c 800

# 2) 创建一个 token（引导期：还没有 token 时允许创建）
curl -s -X POST $BASE/admin/tokens -H 'content-type: application/json' -d '{"name":"my-agent"}'
# → {"ok":true,"id":"tk_...","token":"rsec_e86e0cbe","notice":"..."}

# 3) 非流式对话
curl -s -X POST $BASE/v1/chat/completions \
  -H 'authorization: Bearer aigw_YOUR_TOKEN' -H 'content-type: application/json' \
  -d '{"model":"opencode-go/glm-5.3-flash","messages":[{"role":"user","content":"say ok"}],"max_tokens":20}'

# 4) 流式对话
curl -N -X POST $BASE/v1/chat/completions \
  -H 'authorization: Bearer aigw_YOUR_TOKEN' -H 'content-type: application/json' \
  -d '{"model":"opencode-go/glm-5.3-flash","stream":true,"messages":[{"role":"user","content":"count to three"}]}'
```

## 接入外部 agent

```bash
# qodercli / codex 类 CLI 与 openai SDK 只认这两个变量
export OPENAI_BASE_URL="http://127.0.0.1:30142/dev/api/extensions/aiti-model-gateway/v1"
export OPENAI_API_KEY="rsec_ae9e6b91"
# model = GET /v1/models 里的 provider/modelId
```

Python SDK：

```python
from openai import OpenAI
client = OpenAI(base_url=OPENAI_BASE_URL, api_key=OPENAI_API_KEY)
print(client.chat.completions.create(
    model="opencode-go/glm-5.3-flash",
    messages=[{"role": "user", "content": "hello"}],
).choices[0].message.content)
```

工具调用经 `tools` / `tool_calls` / `role:"tool"` 完整往返；网关不执行工具——由外部 agent
执行，与任何 OpenAI 端点的语义一致。

## 模型名与别名

`model` 接受：

1. `provider/modelId` —— 精确匹配（modelId 可含 `/`，如 `openrouter/z-ai/glm-5.2:free`）；
2. 全局唯一的裸 modelId；
3. `<configDir>/gateway.json` 里定义的别名；
4. 留空或 `"auto"` —— 最便宜的非推理模型。

别名示例（给硬编码 `gpt-4o` 的 agent 用）：

```json
{
  "version": 1,
  "aliases": { "gpt-4o": "opencode-go/glm-5.3-flash" },
  "maxConcurrency": 8,
  "timeoutMs": 300000
}
```

`gateway.json` 与扩展配置同目录（pi-web `configDir`）。agent 工具 `model_gateway_alias`
也可编辑它。

## 不支持参数的行为

接受但忽略（警告头 `x-gateway-warnings`）：`stop`、`response_format`、`logprobs`、
`logit_bias`、`user`、`metadata`、`parallel_tool_calls`。

拒绝：`n > 1`（400 `unsupported_parameter`）。`tool_choice: "required"` 或指定具体函数时
降级为 `"auto"`（pi 只支持 `auto`/`none`）。

**默认关闭推理（reasoning）。** agent 把 `max_tokens` 当可见输出预算；具备推理能力的模型
若保持默认思考档位，可能在输出第一个 token 前就把预算花光（实测：`max_tokens: 30` 得到
空回复）。请显式传 `reasoning_effort`，或设 `AITI_MODEL_GATEWAY_REASONING=auto` 保持模型
默认档。空回复会在向下游发送任何内容前重试一次。

远程 `image_url` **不会被拉取**（SSRF 防护）；内联 `data:image/...;base64,...` 可用。

## 认证模型（两个平面）

**管理平面**（`/admin/*`、`/health`）：不需要网关 token——信任宿主层认证（运维者的
代理/隧道登录 + pi-web 的 `isApiRequestAllowed` 门）。这让管理面板零摩擦。

**数据平面**（`/v1/*`——外部 agent 调用的面）：存在 token 时必须携带网关 token。两个
平面相互独立：吊销全部 token 关闭的是数据面，绝不会把面板锁在外面。

| 数据面状态 | 行为 |
|---|---|
| 无 token 文件、无 env token、无 `requireToken` | 开放（本地便利；记 warning 日志） |
| `tokens.json` 里存在任何 token | 必须携带 `Authorization: Bearer` / `x-api-key` / `x-goog-api-key`（仅限请求头；不接受 URL 查询参数凭据） |
| 设置了 `AITI_MODEL_GATEWAY_TOKEN` env | 视为一个有效 token，强制认证 |
| `gateway.json: {"requireToken": true}` | 即使没有任何 token 也强制认证 |
| token 文件存在但全部已吊销 | 仍强制认证；删除 `tokens.json` 才回到开放模式 |

token 通过 `POST admin/tokens`、浏览器面板或 `model_gateway_token_create` agent 工具创建。
明文只返回一次；落盘只有 `sha256(salt:token)`。吊销即时生效。

### 用量记账（token subject）

每个 token 带一个 **subject**，决定其流量如何计入 **AI Usage 面板**（aiti-ai-usage——网关
逐请求推送记账行）：

| subject | 含义 | 总账 | 网关维度 |
|---|---|---|---|
| `external`（默认） | 调用方没有自己的 token 统计（curl / SDK / 不落盘 token 的 CLI，如 qodercli） | 计入（统一口径下 `agent="gateway"`） | 有 |
| `agent` | 落盘 token 的 CLI（claude / zcode / codebuddy）——其自带会话统计已覆盖该流量 | **不计入**（不重复计账） | 有 |

创建时选择 subject（面板下拉 / `subject` 字段 / agent 工具参数）。aiti-ai-usage 不可用时
网关降级写本地 jsonl 尾部——无论哪条路都是单一记账面。

## 数据布局

| 路径 | 内容 |
|---|---|
| `<configDir>/gateway.json` | 别名 / requireToken / 限额 |
| `<configDir>/tokens.json` | token 哈希（永不存明文） |
| `<stateDir>/images/` | `response_format:"url"` 的文件 |
| `<stateDir>/usage.jsonl` | aiti-ai-usage 不可用时的兜底记账 |

## 管理面板（浏览器 UI）

工具条 **Gateway** 按钮（也在右侧 dock 页签与 ⋯ 溢出菜单里）打开浮动面板，四个页签——
概览 / Token / 别名 / 用量。零构建原生 client（`client/src/` → 部署为 `dist/`），
`data-ext-float` 契约（aiti-float 接管拖拽/缩放），服务端 API 不变。

面板里的 token 处理：全新安装显示"开放模式"横幅与 **创建首个 token** 按钮；创建的
token 明文仅显示一次（复制给外部 agent），之后在 Token 页签管理。面板本身从不需要
token——管理路由信任宿主层登录。

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-model-gateway/` 后 reload pi-web。

## 开发

```bash
node tools/deploy.mjs                                    # 构建 + 双实例部署 + reload
node --experimental-strip-types --test tests/*.test.mjs  # 单测
```

## 文档

- 文档（中文）: <https://aiti.pw/extensions/aiti-model-gateway.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-model-gateway.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
