# one-api on Cloudflare Workers

[![License: AGPLNC-1.0](https://img.shields.io/badge/license-AGPLNC--1.0-blue.svg)](./LICENSE)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/runtime-Cloudflare%20Workers-f6821f)](https://workers.cloudflare.com/)
[![Language: TypeScript](https://img.shields.io/badge/lang-TypeScript-3178c6)](https://www.typescriptlang.org/)
[![Framework: Hono](https://img.shields.io/badge/framework-Hono-e36002)](https://hono.dev/)
[![Tests](https://img.shields.io/badge/tests-32%20suites-brightgreen)](#开发)
[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

[English](./README.md) | **简体中文**

跑在单个 Cloudflare Worker 上的个人 LLM API 网关：不需要服务器、容器、常驻进程。
D1 存储、KV 缓存、内置 SPA 与命令行管理，一把 `ADMIN_KEY` 代替整套用户体系。
它把各平台的 API Key 聚合成一个入口，客户端从此只认一个域名。

## 特性

- **Workers 原生，极低运维**——部署就是 `wrangler deploy`，之后没有任何要保活的东西。
  免费额度足够轻度个人使用（重度流量建议 Workers Paid 换 CPU 余量）。
- **协议翻译矩阵**——LLM 的 4 种入站协议 × 5 种上游渠道类型任意组合：Anthropic SDK 的客户端可以落到
  `openai-responses` 渠道上而毫无感知。入站：OpenAI Chat、OpenAI Responses、
  Anthropic Messages、Gemini，外加两个别家不中转的决策协议（TypeSafe System One、
  OpenAI Decisions）。流式与工具参数增量逐事件翻译。
- **价签即价格**——每个价格字段都是直接的「美元 / 百万 tokens」费率，按四桶拆分
  （新鲜输入、缓存读、缓存写 5m/1h、输出）。分档/时段定价用普通算术写，不搞倍率迷宫：
  `"in": "4 * (context > 272k ? 2 : 1)"`。严格模式下未定价模型直接
  `503 model_price_not_configured`，不发上游、不预扣，绝不偷偷按兜底价记账。
- **模型别名系统**——厂商前缀（`openai/`、`zai/` …）、拼写变体（`claude-opus-5.5` →
  `claude-opus-5-5`）、日期快照后缀、别名分组，全是同一个模型的互通名字——选路、令牌
  白名单、上游名字翻译、计价一视同仁。别名不携带任何计费语义。
- **渠道标签**——渠道带标签，令牌带白/黑名单 ACL（渠道 ID 与标签混用，空白名单 = 全禁），
  以此取代 one-api 的分组体系；权限拒绝是诚实的 `403 permission_error`，
  绝不伪装成 `503 no channel`。
- **可观测、可排查**——各渠道成功率与延迟分位；失败事件保留上游错误原文；每个回给
  客户端的错误都是网关写的壳子，先说清是谁的锅（上游/渠道/状态码）再附上游原话；
  路由缺口告警与恢复通知（企业微信）；进行中请求的实时面板。请求日志可用
  `X-OneAPI-Request-ID` 查看渠道尝试、响应结果及结算记录，三者分开显示。

## 设计：比 one-api 少了什么

语义灵感来自 [songquanpeng/one-api](https://github.com/songquanpeng/one-api)（MIT）；
本项目是独立的 TypeScript 重写，刻意删掉了单人网关用不上的复杂度：

| | 本网关 | one-api / NewAPI |
|---|---|---|
| 部署 | 单个 Worker + D1 + KV——`wrangler deploy`，免费额度可轻度使用 | Go 服务器 + MySQL（Redis 可选） |
| 管理面 | 一把 `ADMIN_KEY`，无会话 | 注册、登录、用户角色 |
| 渠道管控 | 渠道标签 + 令牌级白/黑名单 ACL | 用户分组 × 分组倍率 |
| 定价表示 | 按桶直标 USD / 百万 tokens；分档/时段用普通算术 | 模型倍率 × 补全倍率 × 分组倍率 |
| 余额完整性 | 每笔变动都是账本条目；每日自检 + `reconcile` 对账 | quota 字段原地增减 |
| 协议覆盖 | LLM：4 种入站（Chat / Responses / Messages / Gemini）× 5 种渠道（前四种 + Azure）任意组合；另有 Decision Model：2 种入站（Decisions / System One）× 2 种渠道 | 固定几种入站，无决策协议 |
| 客户端可见的错误 | 网关写的壳子：谁的锅 + 渠道 + 上游原话 | 原样透传 |
| 长流 | 上游缺 `finish_reason` 时网关合成；无总时长上限 | 原样透传 |

两者都是无状态代理：`previous_response_id` → 400，请携带完整上下文。

## 快速开始

前置：Cloudflare 账号、Node.js 18+、`wrangler`。

```bash
npm install

# 1. 建资源（把返回的 id 填进 wrangler.jsonc）
wrangler d1 create oneapi
wrangler kv namespace create CACHE

# 2. 在新建的空数据库上应用全量迁移一次（使用 Bash）
npm run db:migrate

# 3. 设置管理钥匙（vars.ADMIN_KEY，或 wrangler secret put ADMIN_KEY）
#    ——管理面的唯一凭据，用长随机串

# 4. 部署
npm run deploy
```

打开站点，用 `ADMIN_KEY` 解锁后台 → 「渠道」页添加上游 → 「令牌」页创建 `sk-` Key
（直接进剪贴板）→ 客户端调用：

```bash
curl https://<你的站点>/v1/chat/completions \
  -H "Authorization: Bearer sk-xxxxx" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

老库升级：部署前按顺序只执行尚未应用的迁移，不重放全量脚本。请求追踪要求先应用
[`0024_request_tracing.sql`](./migrations/0024_request_tracing.sql) 一次，再部署新版 Worker。
具体见[请求追踪接口与上线顺序](./docs/request-tracing-research.md#接入与上线顺序)。

## 渠道类型

| 类型 | 上游协议 | 说明 |
|---|---|---|
| `openai` | OpenAI Chat Completions | 任意兼容接口：OpenAI、DeepSeek、Moonshot、Groq、智谱、DashScope、SiliconFlow、OpenRouter、xAI、NVIDIA NIM … |
| `openai-responses` | OpenAI Responses | 上游只提供 `/v1/responses` 时使用 |
| `anthropic` | Anthropic Messages | 原生 Messages API，支持 tool_use、图片、thinking |
| `gemini` | Google Gemini | `generateContent` / `streamGenerateContent`，functionCall、inlineData |
| `azure` | Azure OpenAI | deployment 名即模型名，`api-key` 鉴权 |
| `decisions` | OpenAI Decisions | `{model, input, questions:[]}`，题型 predicate / choice / score |
| `systemone` | TypeSafe System One | `{model, state, questions:{}}`，题型 noul / choice / score |

`decisions` / `systemone` 渠道上的模型自动按「仅决策接口」分诊；其余渠道可经内置规则
或 `options.DecisionOnlyModels` 声明。

## 端点

| 端点 | 客户端协议 | 鉴权 |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI Chat | `Authorization: Bearer sk-…` |
| `POST /v1/responses` | OpenAI Responses | 同上 |
| `POST /v1/images/generations` | OpenAI 生图（非流式） | 同上 |
| `POST /v1/images/edits` | OpenAI 图片编辑（非流式） | 同上 |
| `POST /v1/messages`、`POST /api/anthropic/v1/messages` | Anthropic Messages | `x-api-key`（也接受 `Authorization`） |
| `POST /gemini/v1beta/models/{model}:generateContent`（`:streamGenerateContent?alt=sse`） | Gemini | `x-goog-api-key` |
| `GET /gemini/v1beta/models`（`pageSize` / `pageToken`） | Gemini 模型列表 | `x-goog-api-key`（也接受 `Authorization: Bearer sk-…`） |
| `POST /v1/decisions`、`POST /v1/systemone` | 决策协议 | `Authorization: Bearer sk-…` |
| `GET /v1/models` | 直接列出当前令牌可见的聊天、生图和决策模型，无需参数 | 同上 |
| `GET /v1/pricing` / `GET /v1/usage` | 当前 Key 的生效价格 / 用量 | 同上 |
| `GET /api/status` · `GET /api/status/public` | 公开状态 | 无 |
| `POST /api/cli` | 内置命令行 | 管理员 |

Anthropic SDK 的 base URL：`https://<站点>` 或 `https://<站点>/api/anthropic`。
决策渠道的出站地址是 `{base_url}/{端点名}`，版本段属于 `base_url`，可用
`config.decisions_path` 覆盖；两个入站决策方言自动识别、互相翻译。

### OpenAI 生图

向 `POST /v1/images/generations` 发送含 `model` 和 `prompt` 的 JSON。`n` 默认 1，可填 1–10；`size`、`quality`、`response_format` 等参数交给上游校验。网关保留上游 JSON 中的图片 Base64 或 URL。

图片编辑使用 [`POST /v1/images/edits`](https://developers.openai.com/api/reference/resources/images/methods/edit/)，复用同一生图渠道、模型映射、权限和计费。请求须显式填写 `model` 和 `prompt`。表单可用 `image` 上传单图、重复 `image[]` 上传多图，`mask` 可选：

```sh
curl "$GATEWAY/v1/images/edits" -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -F 'model=your-image-model' -F 'prompt=把背景改为浅蓝色' \
  -F 'image=@source.png' -F 'mask=@mask.png'
```

也可发送 JSON `images` 引用（`image_url` 或 `file_id`），或用 `previous_request_id` 继续上游已保存的编辑。网关不下载引用图片；文件 ID 和续编辑 ID 必须在所选上游凭据下可用。请求体上限 32 MiB，暂不支持流式或部分图。编辑请求不进入临时抓包。

在渠道类型中选择 **OpenAI Images（生图）**（`openai-images`）。该类型只处理 Images，不承接聊天。`GET /v1/models` 也会列出还未定价的生图模型；实际生成仍需配置价格，并调用 `POST /v1/images/generations`。渠道列表的「测试」需选模型并确认，只向当前渠道生成 1 张图；成功时显示预览和耗时，失败时显示脱敏错误详情。测试不扣网关令牌额度，但上游可能收费。「调用示例」不发送请求。

## 计费

在后台「价格」设置模型的全局价，在「渠道 → 编辑 → 渠道价格覆盖」覆盖。每个请求只使用一种计费方式，不叠加：

| 方式 | 价格配置示例 | 结算 |
|---|---|---|
| 按 Token | `{"in":1.32,"out":3.96}` | 单位为美元／百万 Token，继续支持缓存价及费率表达式 |
| 按请求 | `{"mode":"request","usd":0.02}` | 成功请求收一次，不随 Token 数、`n` 或图片张数变化；失败退款 |
| 按图片 | `{"mode":"image","usd":0.04}` | 仅生图渠道，按请求 `n` 预扣，按实际返回的有效张数结算；不区分尺寸和质量 |

生图按「渠道固定价 → 旧配置 `config.image_generation_prices` → 全局固定价」继承，键为映射后的上游模型名。没有适用固定价就不转发；显式 `0` 表示免费。全局的兜底价仍只用于 Token，生图不继承它。普通调用的 `GET /v1/pricing` 返回基础价，实际渠道覆盖请在后台查看。

账本以美元结算（$1 = 500,000 quota）。价格编辑器支持以 USD、CNY、EUR、HKD、JPY 输入数字，录入时换算为 USD；仅切换显示币种不会改变已保存或未修改的价格。Token 费率表达式和旧版生图价格 JSON 始终使用 USD。参考汇率经 Frankfurter 获取欧洲央行数据；不可用时使用缓存的上次有效汇率或静态估算值（页面会标明来源）。汇率仅供录价参考，不参与实时计费；后续汇率变化不会改写已保存价格或历史账单。

Token 计费公式：

```
quota = ceil( (fresh×in + 缓存读×cached + 写5m×cw5 + 写1h×cw1 + out×out) / 1e6 × 500000 )
fresh = prompt − 缓存读 − 写5m − 写1h                # 500000 quota == $1
```

- 缓存读映射 OpenAI `cached_tokens`、DeepSeek `prompt_cache_hit_tokens`、
  Anthropic `cache_read_input_tokens`；写缓存按 Anthropic 口径分 5m/1h 两档。
- 请求前按估算预扣、结束后按真实 usage 结算；被中断的请求由定时任务清扫回收。
  余额每次变动都走统一记账入口，`reconcile` 随时可对账。

**价格来源，先命中先得**：渠道覆盖（`channels.price_config`）→ 全局覆盖 → 内置
`PRICE_TABLE` → 兜底价。查价键一律是**实际被调用的模型**——`model_mapping` 重定向与
别名解析之后的真名，而不是客户端发来的名字（上游按实际模型收费，重定向不得继承旧名的
价格）。渠道覆盖让同一模型在不同渠道可以有不同价（故障转移换渠道时预扣退旧开新，不会
串账）。清空兜底价即启用严格模式：未定价模型 `503`，不发上游、不预扣。

**模型名解析**：剥厂商前缀 → 拼写别名 → 剥日期快照后缀 → 精确匹配。
不做前缀匹配——名字相近的模型绝不会按错价格计费。

**算术价格**：每个字段可以是数字或表达式，每请求求值一次（钉在预扣上，结算复用）：

```jsonc
{ "in": 1.32, "out": 3.96, "cached_in": 0.044 }
{ "in": "4 * (context > 272k ? 2 : 1)" }                                  // 分档
{ "in": "0.3 * (hour('Asia/Shanghai') >= 1 && hour('Asia/Shanghai') < 5 ? 0.5 : 1)" }
{ "out": "has(header('anthropic-beta'), 'fast-mode') ? 30 : 20" }
{ "in": "service_tier == 'ultrafast' ? 60 : 1.32" }                        // 服务档位
```

变量：`context`/`len`、`n`、`service_tier`；探针：`param()`、`header()`；函数：`min max abs ceil floor
tier hour minute weekday day month`；运算符：`+ - * / %`、比较、`&& || !`、三目、
`k`/`m` 后缀。非法表达式保存时直接拒绝。

**服务档位（service_tier）**：同一个模型可以按不同档位调用——OpenAI 的 `fast`（旧名
`priority`）/ `ultrafast`、Gemini 的 `flex` / `priority`。按「渠道 + 模型」在渠道额外配置
（`channels.config`）里声明允许哪些档位，**没列的模型一个都不支持**：不注入，调用方指定了
直接 `400`。

```jsonc
"service_tier": {
  "gpt-6.1-sol":      { "tiers": ["default", "fast", "ultrafast"], "default": "fast" },
  "gpt-6-astra":      { "tiers": ["ultrafast"], "default": "ultrafast", "force": true },
  "gemini-3.8-flash": "flex"        // 字符串 = { "tiers": ["flex"], "default": "flex" }
}
```

- 页面上也能配：渠道 → 编辑 → 「服务档位」面板，逐模型勾选档位、选「不指定时用」哪个、
  勾「强制」，外加计费口径。保存时合并进上面这段 JSON，其余键原样不动；没动面板就不碰它。
- `tiers` 允许的档位；`default` 调用方没指定时自动注入的；`force` 只用 `default`，
  调用方指定的必须与它相同。调用方要的档位这条渠道不给就换下一条渠道，全都不给才 `400`。
- 各家写法由网关翻译：Anthropic 只认 `auto` / `standard_only`，Gemini 的标准档是不传字段；
  OpenAI 的 `fast` / `ultrafast` 同时带 `OpenAI-Service-Tier` 请求头。
- 计费变量 `service_tier` 默认取**发出去**的档位：有的上游（如 HPD）按请求参数收费——
  `fast` 收 2 倍——回显却是 `default`。渠道 config 写 `"service_tier_billing": "served"`
  可改成取上游**实际报告**的档位（直连 OpenAI 这类会降级的上游：请求 `ultrafast` 被降级成
  `default`，上游按标准价收，这里也按标准价记）；上游没报告时两种都退回发出去的档位。
  OpenAI 方言的 `priority` 归一成 `fast`。`billing_meta` 里 `service_tier` 是计费依据，
  `requested_service_tier` 是发出去的档位，`served_service_tier` 是上游报告的档位
  （与计费依据不同时才记）。

**推理强度（`reasoning_effort`）**：客户端的说法在各方言之间翻译，调用方指定了就以调用方为准。
Responses 的 `reasoning.effort` ⇄ chat 的 `reasoning_effort`；Gemini 渠道翻成
`generationConfig.thinkingConfig.thinkingLevel`，只发该模型支持的档位：要低了落到最低档
（Gemini 4 关不掉思考、也不认 `minimal`），`xhigh` 只有氢和氖有，其余降到 `high`。
调用方没指定才轮到渠道 config 的 `thinking_budget`（只对非 4 系列生效——它在 Gemini 4 上
已废弃，一律不发），再没有才是「非 4 系列默认最低档 `LOW`」。
Anthropic 渠道翻成 Messages API 的顶层 `output_config.effort`（`low` / `medium` / `high` /
`xhigh` / `max`；`minimal` 落到 `low`；`none` 关思考——Sonnet 5.5 用 `between_tools`、
Haiku 5.5 用 `disabled`，关不掉的模型只降到 `low`）。Claude 4.7 起已废弃、带了会 400 的
`thinking.budget_tokens` 不发。
客户端明确要了推理摘要（`reasoning.summary`）才带 `includeThoughts`——思考摘要按输出
token 计费，不默认开。上游回了思考文本，一律经 `reasoning_content` 回给客户端。

## 路由与容错

- 优先级分层、层内加权随机；失败自动走向下一个候选渠道。
- `401` 判定凭据失效自动禁用渠道；`403` 对「渠道 × 模型 × 机房」做 30 分钟软熔断并
  换渠道重试；`429` 进入递增冷却；`408` / `5xx` 重试。
- 其余 4xx（`400` / `404`…）视为调用方的错，立刻停止、原样交给客户端。唯一的例外是渠道
  config 里声明了 `{"retry_on_400": true}` 的渠道：它的 `400` 按 `5xx` 处理——换下一个渠道，
  并和 `5xx` 一样占重试配额（给 Google 官方免费层级这类「对不受支持的地区回 400」的上游用）。
- 上游超时三段式：响应头 60s、流式空闲 300s、非流式体 600s——**流式没有总时长上限**，
  健康长流绝不主动切；上游缺 `finish_reason` 时由网关合成终止 chunk，
  客户端永远能拿到正常的流结束。
- 没有可用渠道 → `503` + 企业微信告警（按模型去重，恢复后自动通知）。

## 管理后台与命令行

页面：总览、令牌、渠道、价格、模型计费、健康、日志、终端、设置。
同一套能力可经 `POST /api/cli` 远程调用：

```bash
curl -X POST https://<你的站点>/api/cli -H "Authorization: Bearer <ADMIN_KEY>" \
  -H "Content-Type: application/json" -d '{"command":"channel list"}'
```

```text
channel list|add|set|show|test|pull|price|on|off|del    token list|new|set|key|on|off|del
price list|get|set|rm|default|aliases                   billing list|get|check
opt list|set                                            status / models / owner / logs / health / reconcile / watchdog
```

渠道测试按渠道类型走各自原生协议——与真实中继同一份适配器代码。
令牌密钥：创建即进剪贴板、不再回显；每次读取明文都记管理日志。

## 运维

- 健康页：各渠道成败、延迟分位、冷却/熔断状态、最近失败事件（含上游原文）。
- 模型计费页：每个模型的生效价格与来源、近 7 天用量、缓存命中率、未定价警告。
- 模型指纹探针（见 [配置说明](./docs/model-probes.md)）：全局开关为 `1`，每个渠道的模型默认关闭。开启后默认仅记录，可选邮件、Webhook 和临时降级。
- 定时任务：每日账本自检（有偏差才告警）；每 5 分钟回收无人认领的预扣、恢复路由缺口。
- 部署前检查：`npm run audit:llm-billing`（启用渠道上有未定价模型即非零退出）；
  `npm run test:d1`（本地迁移与远端一致）。
- 日志写在 D1，长期高频使用需要定期归档。

### 用 Resend 接收模型探针邮件

探针按「渠道 + 模型」独立运行，用专门的测试请求比对模型指纹，不读取用户对话。**配置邮箱不会自动开启检测**。每 5 分钟的定时任务只处理到期模型，默认每 2 小时检测一轮。每轮向上游发 3 次请求，可能产生费用。

首次疑似异常后约 15 分钟复测，连续两轮明确异常才发一封告警。超时或样本不足不算确认。告警发送成功后，首次明确通过再发一封恢复邮件；临时降级到期不等于检测通过。只勾选邮件不会改变选路。

1. **准备网关。** 按[探针部署指南](./docs/model-probes.md#自托管)部署私有评分服务、应用 D1 迁移 `0022` 和 `0023`，确认网关的 `MODEL_PROBE_ENABLED` 为 `1`，并保留五分钟 Cron。
2. **配置发信。** 在 [Resend](https://resend.com/domains) 验证发件域，创建仅有发送权限的 API Key。在项目根目录逐条执行以下命令，按提示分别输入密钥、已验证域下的发件邮箱、默认收件邮箱。若使用命名环境，每条命令都要加上相同的 `--env <环境名>`。

   ```sh
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put MODEL_PROBE_MAIL_FROM
   npx wrangler secret put MODEL_PROBE_MAIL_TO
   ```

   不要把实际值写进命令参数、源码或 `wrangler.jsonc`。用 `npx wrangler secret list` 核对名称即可。
3. **启用邮件。** 后台「渠道 → 降智探针」选择模型，填写参考库中的首要预期模型 ID 和直通阈值，启用探针、勾选邮件并保存。收件地址留空使用全局默认值，也可为该模型指定一个邮箱。两处都没填就不会发送。
4. **验证。** 查看探针页的配置提示、最近结果和邮件状态。手动复测也会请求上游，并非试发邮件；正常通过时不会发告警。若已显示发送成功但未收到，请检查 Resend 投递记录和垃圾邮件。发送失败时网关会重试，首次尝试约 23 小时后停止重试。

## 架构

```
客户端 ──sk-…──▶ Worker
                  ├─ /v1/*、/api/anthropic/*、/gemini/*   中继：鉴权 → 选路 → 翻译 → 计费
                  ├─ /api/*                              管理 API + 内置 CLI
                  └─ /*                                  后台 SPA（静态资源）
                  ├─ D1：users/tokens/channels/abilities/logs/credits/options/relay_events
                  └─ KV：令牌与配置缓存（TTL 60s）
```

`abilities` 是模型 → 渠道的索引表，选路只需一次带索引查询；
余额的每次变动都是一条经账本入口的原子 SQL。

## 已知限制

- 无状态代理：不支持 `previous_response_id`（400）；`store`/`metadata`/`include` 忽略。
- Responses 的推理内容以文本项返回，不提供 `encrypted_content`。
- Anthropic 上游没有 `response_format` 等价物——严格 JSON 输出请用
  OpenAI / Responses / Gemini 渠道。
- Gemini 流式仅支持 `streamGenerateContent?alt=sse`（官方 SDK 默认行为）。
- 决策接口不支持流式（`stream: true` 直接 400）。
- 生图仅支持非流式；未接入图片编辑或 Gemini / Imagen 原生图片输出。
- `/v1/embeddings` 仅对支持该端点的上游有效。

## 开发

```bash
npm install && npm run dev      # 本地 wrangler dev
npm run typecheck
npm test                        # 32 个套件：协议转换、计费、表达式、
                                # 路由、令牌、决策、流式 …
```

## 许可证

本版本采用 [AGPLNC-1.0](LICENSE)（`LicenseRef-PerryLink-AGPLNC-1.0`，详见 [NOTICE](NOTICE)）。该协议基于 AGPL-3.0 保留强传染与网络服务开源义务，并附加 No-Claude 限制条款（排除 Anthropic, PBC 及其关联方）。此前已按 AGPL-3.0 发布的版本仍适用原协议。语义灵感来自
[songquanpeng/one-api](https://github.com/songquanpeng/one-api)（MIT），不含其代码。
