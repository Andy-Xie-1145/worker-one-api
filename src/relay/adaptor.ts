import type { ChannelRow } from '../types';
import type { Usage } from '../lib/billing';

/** Minimal shape of the OpenAI chat-completions request we route on. */
export interface ChatRequest {
  model: string;
  messages?: Array<{ role: string; content: any; name?: string; tool_calls?: any; tool_call_id?: string }>;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  tools?: any[];
  tool_choice?: any;
  n?: number;
  input?: any;
  [k: string]: any;
}

export interface BuiltRequest {
  url: string;
  headers: Record<string, string>;
  body: string | FormData;
}

/**
 * 入站原始请求体（按客户端方言），用于**同方言直通**。
 *
 * 挂在 ChatRequest 上的符号键：出站请求体一律经 JSON.stringify，而它忽略符号键，
 * 所以原始请求体不会漏进上游请求体。（对象展开其实会带上符号键，但带过去也序列化不出去。）
 *
 * 为什么需要它：中枢（chat 形状）表达不了方言特有的东西——Anthropic 的
 * `cache_control` 缓存断点、Responses 的 `include`/`store`/`metadata` 等。
 * 入站方言与渠道方言相同时，翻译一圈只会把这些丢掉（2026-11-23 实测：
 * 带 cache_control 的请求经网关后完全不走缓存，直连上游则命中 1357 token）。
 */
export const INBOUND_RAW = Symbol('inbound_raw');

/**
 * 客户端明确要了推理摘要（如 Responses 的 `reasoning.summary`）：挂在 ChatRequest 上的符号键。
 *
 * 只有需要为此做点什么的出站适配器读它——Gemini 默认不回思考文本，要显式打开
 * `thinkingConfig.includeThoughts`。出站请求体一律是 JSON.stringify 出来的，它忽略符号键，
 * 所以 OpenAI 形状出站的 `{ ...req }` 虽然会把这个键展开过去，也不会让它成为上游的未知参数。
 */
export const WANT_REASONING_SUMMARY = Symbol('want_reasoning_summary');

export interface InboundRawBody {
  dialect: 'openai' | 'anthropic' | 'responses' | 'gemini';
  body: any;
}

/**
 * 上游**原样的** reasoning 输出项：Responses 适配器把它挂在 hub chunk 上，编码器取用。
 *
 * 符号键（同 INBOUND_RAW）：JSON.stringify 与对象展开都会忽略，不会漏进 chat 客户端的
 * 响应。值有两种：
 *   - `{ id }`：上游刚开了 reasoning 项（output_item.added）——编码器用**上游的真 ID** 开项；
 *   - 完整的上游 item：上游收口了这一项（output_item.done）——编码器**原样**交给客户端。
 *
 * 为什么需要：客户端（如 DSH）会把收到的 reasoning 项原样发回来，上游靠 ID +
 * encrypted_content 接着上一轮想。以前网关只给客户端「自己编的 ID + 摘要」，上游
 * 查无此物（2026-11-27：DSH 从第二轮起每个请求都 404）。
 */
export const REASONING_ITEM = Symbol('reasoning_item');

/**
 * 上游最终响应里的 output 数组（非流式响应体上，或带 finish_reason 的收尾 chunk 上）。
 * 编码器收尾时用它把 reasoning 项校准成上游原样：见 responses-inbound.ts。
 */
export const UPSTREAM_OUTPUT = Symbol('upstream_output');

/**
 * 'decisions' 是 OpenRouter 的 Decisions API（见 relay/decisions.ts）：请求体和
 * 响应都不是 chat 形状，只有选路/计费/重试和其它模式共用。
 */
export type RelayMode = 'chat' | 'embeddings' | 'completions' | 'passthrough' | 'decisions' | 'images';

export interface AdaptorContext {
  channel: ChannelRow;
  /** Model name after model_mapping is applied — what the upstream should see. */
  upstreamModel: string;
  /** Model name the client asked for — what gets billed and echoed back. */
  requestedModel: string;
  mode: RelayMode;
  /**
   * 客户端说的是哪种方言（relay 填）。只有 Responses 客户端消费「上游原样的推理项」
   * （见 REASONING_ITEM / UPSTREAM_OUTPUT）；别的方言不该为它多产生中枢 chunk。
   */
  inboundDialect?: 'openai' | 'anthropic' | 'responses' | 'gemini';
  /** Path suffix after /v1, e.g. "chat/completions". */
  path: string;
  config: Record<string, any>;
  /**
   * decisions 方言三元组（mode='decisions' 时由 relay 填，adaptor 消费）：
   * from = 客户端方言，to = 上游方言，keys = 请求翻译记录的问题键序
   * （answers 回翻用）。见 relay/decisions-translate.ts。
   */
  decisionsFrom?: import('./decisions-translate').DecisionsDialect;
  decisionsTo?: import('./decisions-translate').DecisionsDialect;
  decisionsKeys?: string[] | null;
  /**
   * 这个请求发往上游的 service_tier，已是该渠道方言里的写法（见 relay/service-tier.ts）；
   * 空 = 不带档位。由 relay 在**每次尝试前**填——同一次请求换渠道时档位可能不同。
   */
  serviceTier?: string;
}

export interface Adaptor {
  name: string;
  defaultBaseURL: string;
  /** Human-facing label for the admin UI. */
  label: string;
  /**
   * 这个 adaptor 的**协议形状**能不能承载 mode='decisions'（Bearer + JSON body）。
   *
   * 这只是必要条件，不是充分条件：能不能真的打决策接口由**渠道**决定，见
   * relay/decisions.ts 的 decisionsSupport()。少了这个标记，一个 anthropic 渠道
   * 要是被配上了 Jev，buildRequest 会安静地把它当成一次普通 chat 发出去。
   */
  supportsDecisions?: boolean;
  buildRequest(req: ChatRequest, ctx: AdaptorContext): BuiltRequest;
  /**
   * **同方言直通**：入站方言与本渠道方言一致时，直接用客户端的原始请求体出站，
   * 只做 model 映射 / stream 归一 / 渠道 system 提示词注入。
   *
   * 返回 null = 这个 adaptor 不走直通（回落到 buildRequest 的中枢翻译）。
   * 这条规则的目的是「不丢方言特有字段」，不是给某个协议开的特例：
   * 方言一致就没有翻译的必要，翻译一圈只会丢 cache_control / include 这类
   * 中枢表示不了的东西。
   */
  passthrough?(inbound: InboundRawBody, req: ChatRequest, ctx: AdaptorContext): BuiltRequest | null;
  /**
   * Convert a non-streaming upstream response into OpenAI shape.
   * `serviceTier` = 上游报告的**实际**服务档位（和请求的可能不同：Fast 被降级时回 default）；没报告就不带。
   */
  convertResponse(json: any, ctx: AdaptorContext): { body: any; usage: Usage; serviceTier?: string };
  /**
   * Convert one upstream SSE event into zero or more OpenAI-format chunks.
   * Return usage when the event carries it, and `serviceTier` when the event says
   * which tier actually served the request.
   *
   * `outputStarted`：上游已经开始产出输出项（哪怕还没有增量）。中继把流交给客户端之前
   * 会先预读（见 routes/relay.ts 的 primeStream）：预读期间发现流内失败就改成 HTTP 错误
   * 返回；一旦 outputStarted，状态码就改不了了，只能流内转述。
   */
  convertStreamEvent(
    event: { event?: string; data: string },
    ctx: AdaptorContext,
    state: StreamState,
  ): { chunks: any[]; usage?: Usage; done?: boolean; outputStarted?: boolean; serviceTier?: string };
}

export interface StreamState {
  id: string;
  created: number;
  textAcc: string;
  promptTokens: number;
  completionTokens: number;
  /** Anthropic 流式：message_start 报来的缓存读 token（含在 promptTokens 里）。 */
  cacheReadTokens?: number;
  /** Anthropic 流式：缓存写入 5m/1h 分桶（含在 promptTokens 里）。 */
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  [k: string]: any;
}

export function newStreamState(): StreamState {
  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    created: Math.floor(Date.now() / 1000),
    textAcc: '',
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  };
}

export function joinURL(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}
