import { type Adaptor, type AdaptorContext, type BuiltRequest, type ChatRequest, type InboundRawBody, type StreamState, joinURL } from './adaptor';
import type { Usage } from '../lib/billing';
import { reportedServiceTier } from './service-tier';

const DEFAULT_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;

/** Anthropic 在 usage.service_tier 里报告实际服务这个请求的档位（standard / priority / batch）。 */
const servedTierOf = (ctx: AdaptorContext, u: any): { serviceTier?: string } => {
  const served = reportedServiceTier(ctx?.channel?.type, typeof u?.service_tier === 'string' && u.service_tier ? u.service_tier : undefined);
  return served ? { serviceTier: served } : {};
};

/**
 * Anthropic usage → 我们的 OpenAI 式 Usage。
 *
 * Anthropic 的 `input_tokens` **不含**缓存部分（cache_read / cache_creation 是独立
 * 计数器），而我们全链路的 prompt_tokens 语义是 OpenAI 式「含缓存命中」——所以
 * 这里把三项相加归一化，并把缓存拆成 cached（读）与 cache_write_5m/1h（写）。
 * 写缓存按 `usage.cache_creation` 的 TTL 分桶（官方 5m=1.25×、1h=2× 输入价）；
 * 上游只报总数 `cache_creation_input_tokens` 时整体归入 5m 桶——那是 Claude Code
 * 的历史默认 TTL，1h 写入单独计价时不会误伤。
 */
function anthropicUsage(u: any): Usage {
  const input = Number(u?.input_tokens ?? 0) || 0;
  const cacheRead = Number(u?.cache_read_input_tokens ?? 0) || 0;
  const creation = Number(u?.cache_creation_input_tokens ?? 0) || 0;
  const breakdown = u?.cache_creation;
  const cw5 = Number(breakdown?.ephemeral_5m_input_tokens ?? (breakdown ? 0 : creation)) || 0;
  const cw1 = Number(breakdown?.ephemeral_1h_input_tokens ?? 0) || 0;
  const usage: Usage = {
    prompt_tokens: input + cacheRead + cw5 + cw1,
    completion_tokens: Number(u?.output_tokens ?? 0) || 0,
    cached_tokens: cacheRead,
    cache_write_5m_tokens: cw5,
    cache_write_1h_tokens: cw1,
  };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  return usage;
}

/**
 * 客户端面（chat 形状）的 usage：缓存字段**显式给 0**，并补齐 OpenAI 标准的
 * `prompt_tokens_details`。省略零值会让调用方分不清「这次没命中缓存」和
 * 「网关没把 usage 透传下来」，也过不了「必须返回零值字段」的验收口径。
 */
function chatUsage(u: Usage): Record<string, unknown> {
  const cached = Number(u.cached_tokens ?? 0) || 0;
  const cw5 = Number(u.cache_write_5m_tokens ?? 0) || 0;
  const cw1 = Number(u.cache_write_1h_tokens ?? 0) || 0;
  const cacheWrite = Number(u.cache_write_tokens ?? 0) || cw5 + cw1;
  return {
    ...u,
    cached_tokens: cached,
    cache_write_5m_tokens: cw5,
    cache_write_1h_tokens: cw1,
    cache_write_tokens: cacheWrite,
    prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: cacheWrite },
  };
}

/** Anthropic 只允许把 cache_control 挂在这几种内容块上。 */
const CACHEABLE_BLOCKS = new Set(['text', 'tool_result', 'image', 'document']);

/**
 * 给跨方言（chat / Responses 入站）的请求自动打 **5 分钟档（ephemeral）** 缓存断点。
 *
 * Anthropic 的缓存是显式断点式的：不打点就永远不缓存。而 chat / Responses 方言里
 * 没有这个概念（OpenAI 是上游自动缓存），所以由网关代打。断点按前缀由短到长排：
 *   1. 工具定义尾部（schema 最稳定，命中它等于命中整个前缀）
 *   2. system 尾部
 *   3. 最后一条消息里最后一个可缓存块（对话越长越值钱）
 * 官方上限 4 个断点，这里最多用 3 个。渠道 config.no_auto_cache=true 关闭。
 */
function autoMarkCache(body: Record<string, any>): void {
  const marker = { type: 'ephemeral' };
  let used = 0;
  const room = () => used < 4;

  if (Array.isArray(body.tools) && body.tools.length && room()) {
    const last = body.tools[body.tools.length - 1];
    if (last && !last.cache_control) {
      last.cache_control = marker;
      used++;
    }
  }

  if (body.system && room()) {
    if (typeof body.system === 'string') {
      body.system = [{ type: 'text', text: body.system, cache_control: marker }];
      used++;
    } else if (Array.isArray(body.system) && body.system.length) {
      const last = body.system[body.system.length - 1];
      if (last && !last.cache_control) {
        last.cache_control = marker;
        used++;
      }
    }
  }

  if (room() && Array.isArray(body.messages) && body.messages.length) {
    const msg = body.messages[body.messages.length - 1];
    if (typeof msg?.content === 'string') {
      msg.content = [{ type: 'text', text: msg.content, cache_control: marker }];
      used++;
    } else if (Array.isArray(msg?.content)) {
      for (let i = msg.content.length - 1; i >= 0; i--) {
        const block = msg.content[i];
        if (block && CACHEABLE_BLOCKS.has(block.type) && !block.cache_control) {
          block.cache_control = marker;
          used++;
          break;
        }
      }
    }
  }
}

/** Messages API 现行的推理强度档位（顶层 output_config.effort）。 */
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 调用方的推理强度（OpenAI 的说法）→ Anthropic Messages API 的请求字段。
 *
 * low / medium / high / xhigh / max 原样发；没有 minimal 这一档，落到 low；不认识的值原样发
 * （让上游报错，好过悄悄按默认档跑）。
 *
 * none = 关思考，各模型关法不同（官方 Thinking 文档）：
 *   Sonnet 5.5 → thinking.type: between_tools；Haiku 5.5 → disabled（两者 effort 都必须 ≤ high）；
 *   Opus 5.5、Fable 5.1 关不掉（disabled 直接 400）→ 只降到 low。不认识的模型也按关不掉处理。
 *
 * 绝不发 thinking.type: enabled / budget_tokens：那是 Claude 4.6 及以前的写法，4.7 及以后直接 400。
 */
function effortOf(effort: string, model: string): Record<string, any> {
  const want = String(effort).toLowerCase();
  const name = model.toLowerCase();
  if (want === 'none') {
    if (name.includes('sonnet-5-5')) return { output_config: { effort: 'low' }, thinking: { type: 'between_tools' } };
    if (name.includes('haiku-5-5')) return { output_config: { effort: 'low' }, thinking: { type: 'disabled' } };
    return { output_config: { effort: 'low' } };
  }
  return { output_config: { effort: want === 'minimal' ? 'low' : want } };
}

/** Native Anthropic Messages API <-> OpenAI chat-completions. */
export const anthropicAdaptor: Adaptor = {
  name: 'anthropic',
  label: 'Anthropic Messages',
  defaultBaseURL: 'https://api.anthropic.com',

  buildRequest(req: ChatRequest, ctx: AdaptorContext) {
    const base = ctx.channel.base_url || anthropicAdaptor.defaultBaseURL;
    const { system, messages } = splitSystem(req.messages ?? [], ctx.channel.system_prompt);

    const body: Record<string, any> = {
      model: ctx.upstreamModel,
      messages,
      max_tokens: req.max_tokens ?? req.max_completion_tokens ?? DEFAULT_MAX_TOKENS,
      stream: !!req.stream,
    };
    if (system) body.system = system;
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    if (typeof req.top_p === 'number') body.top_p = req.top_p;
    if (req.stop) body.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
    // 推理强度：调用方指定了就翻成 output_config.effort（见 effortOf）；没指定不带，用模型默认。
    // 2026-12-11：这个字段以前在这条跨方言路径上被静默丢弃——要 high 推理的请求按模型默认档跑。
    if (typeof req.reasoning_effort === 'string' && req.reasoning_effort) Object.assign(body, effortOf(req.reasoning_effort, ctx.upstreamModel));
    if (req.tools?.length) {
      body.tools = req.tools
        .filter((t: any) => t.type === 'function' && t.function)
        .map((t: any) => ({ name: t.function.name, description: t.function.description ?? '', input_schema: t.function.parameters ?? { type: 'object', properties: {} } }));
      if (req.tool_choice === 'required') body.tool_choice = { type: 'any' };
      else if (req.tool_choice === 'none') delete body.tools;
      else if (typeof req.tool_choice === 'object' && req.tool_choice?.function?.name) {
        body.tool_choice = { type: 'tool', name: req.tool_choice.function.name };
      }
    }

    /*
     * 跨方言（chat / Responses 入站）时由网关自动打缓存断点。
     *
     * Anthropic 的缓存必须显式打点，而 chat 形状里没有这个概念——不替客户端打，
     * 这类请求就永远不缓存（模型不变、上下文 35 万 token 的 agent 循环里，
     * 这是最大的一笔浪费）。默认打 5 分钟档（ephemeral），官方上限 4 个断点，
     * 这里最多用 3 个：工具尾部 → system 尾部 → 最后一条消息尾部（前缀由短到长，
     * 后一个断点复用前一个的前缀）。渠道 config.no_auto_cache=true 可关掉。
     *
     * 只在**这条**翻译路径上打：入站本来就是 Messages 的请求走 passthrough，
     * 客户端的 cache_control 原样透传，网关不替它改断点。
     */
    if (!ctx.config.no_auto_cache) autoMarkCache(body);
    // 服务档位：Anthropic 请求里只能写 auto / standard_only（中继已换算，见 relay/service-tier.ts）。
    if (ctx.serviceTier) body.service_tier = ctx.serviceTier;

    return {
      url: joinURL(base, 'v1/messages'),
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ctx.channel.key,
        'anthropic-version': ctx.config.api_version || DEFAULT_VERSION,
      },
      body: JSON.stringify(body),
    };
  },

  /**
   * 同方言直通（Anthropic 入站 → anthropic 渠道）：直接把客户端原始 body 发给上游。
   *
   * 这是**缓存能不能生效**的关键：`cache_control` 断点在中枢（chat 形状）里没有位置，
   * 翻译一圈就丢，上游于是从不缓存（2026-11-23 实测：直连上游第 2 次调用命中
   * 1357 token，经网关则是 0）。直通还顺带保住 thinking 预算、beta 字段、
   * 工具定义里的额外键——这些同样没有 chat 等价物。
   */
  passthrough(inbound: InboundRawBody, req: ChatRequest, ctx: AdaptorContext): BuiltRequest | null {
    if (inbound.dialect !== 'anthropic') return null;
    const base = ctx.channel.base_url || anthropicAdaptor.defaultBaseURL;
    const raw = (inbound.body ?? {}) as Record<string, any>;
    const body: Record<string, any> = { ...raw, model: ctx.upstreamModel };

    // stream 以我们判定的为准（渠道可能强制流式），max_tokens 是 Anthropic 必填项。
    body.stream = !!req.stream;
    if (body.max_tokens === undefined || body.max_tokens === null) {
      body.max_tokens = req.max_tokens ?? req.max_completion_tokens ?? DEFAULT_MAX_TOKENS;
    }
    // 渠道级 system 提示词照旧注入（直通不等于绕过渠道配置）。
    const injected = ctx.channel.system_prompt;
    if (injected) {
      const existing = body.system;
      if (typeof existing === 'string') body.system = `${injected}\n\n${existing}`;
      else if (Array.isArray(existing)) body.system = [{ type: 'text', text: injected }, ...existing];
      else body.system = injected;
    }

    return {
      url: joinURL(base, 'v1/messages'),
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ctx.channel.key,
        'anthropic-version': ctx.config.api_version || DEFAULT_VERSION,
      },
      body: JSON.stringify(body),
    };
  },

  convertResponse(json: any, ctx: AdaptorContext) {
    const usage = anthropicUsage(json?.usage);

    // OpenAI 形状的客户端读 prompt_tokens_details.cached_tokens（嵌套），不是顶层
    // cached_tokens；缓存字段一律显式给 0（见 chatUsage 的注释）。
    const bodyUsage = chatUsage(usage);

    let text = '';
    const toolCalls: any[] = [];
    for (const block of json?.content ?? []) {
      if (block.type === 'text') text += block.text;
      else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        });
      }
    }

    const message: Record<string, any> = { role: 'assistant', content: text || null };
    if (toolCalls.length) message.tool_calls = toolCalls;

    return {
      body: {
        id: json?.id ?? `chatcmpl-${crypto.randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: ctx.requestedModel,
        choices: [{ index: 0, message, finish_reason: mapStopReason(json?.stop_reason) }],
        usage: bodyUsage,
      },
      usage,
      ...servedTierOf(ctx, json?.usage),
    };
  },

  convertStreamEvent(event, ctx, state: StreamState) {
    let json: any;
    try {
      json = JSON.parse(event.data);
    } catch {
      return { chunks: [] };
    }
    const type = json.type ?? event.event;
    const base = { id: state.id, object: 'chat.completion.chunk', created: state.created, model: ctx.requestedModel };

    switch (type) {
      case 'message_start': {
        const usage = anthropicUsage(json.message?.usage);
        state.promptTokens = usage.prompt_tokens;
        state.cacheReadTokens = usage.cached_tokens ?? 0;
        state.cacheWrite5mTokens = usage.cache_write_5m_tokens ?? 0;
        state.cacheWrite1hTokens = usage.cache_write_1h_tokens ?? 0;
        return { chunks: [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }], ...servedTierOf(ctx, json.message?.usage) };
      }
      case 'content_block_start': {
        const block = json.content_block;
        if (block?.type === 'tool_use') {
          state.toolIndex = (state.toolIndex ?? -1) + 1;
          return {
            chunks: [
              {
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: { tool_calls: [{ index: state.toolIndex, id: block.id, type: 'function', function: { name: block.name, arguments: '' } }] },
                    finish_reason: null,
                  },
                ],
              },
            ],
          };
        }
        return { chunks: [] };
      }
      case 'content_block_delta': {
        const d = json.delta;
        if (d?.type === 'text_delta') {
          state.textAcc += d.text;
          return { chunks: [{ ...base, choices: [{ index: 0, delta: { content: d.text }, finish_reason: null }] }] };
        }
        if (d?.type === 'thinking_delta') {
          return { chunks: [{ ...base, choices: [{ index: 0, delta: { reasoning_content: d.thinking }, finish_reason: null }] }] };
        }
        if (d?.type === 'input_json_delta') {
          return {
            chunks: [
              {
                ...base,
                choices: [{ index: 0, delta: { tool_calls: [{ index: state.toolIndex ?? 0, function: { arguments: d.partial_json } }] }, finish_reason: null }],
              },
            ],
          };
        }
        return { chunks: [] };
      }
      case 'message_delta': {
        // 缓存字段显式给 0：流式收尾时客户端要能区分「没命中」与「没透传」。
        const usage: Usage = {
          prompt_tokens: state.promptTokens,
          completion_tokens: json.usage?.output_tokens ?? 0,
          cached_tokens: state.cacheReadTokens ?? 0,
          cache_write_5m_tokens: state.cacheWrite5mTokens ?? 0,
          cache_write_1h_tokens: state.cacheWrite1hTokens ?? 0,
        };
        usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
        return {
          chunks: [{ ...base, choices: [{ index: 0, delta: {}, finish_reason: mapStopReason(json.delta?.stop_reason) }] }],
          usage,
        };
      }
      case 'message_stop':
        return { chunks: [], done: true };
      case 'error':
        return { chunks: [{ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], error: json.error }], done: true };
      default:
        return { chunks: [] };
    }
  },
};

function mapStopReason(reason: string | undefined | null): string {
  switch (reason) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    default:
      return 'stop';
  }
}

/** Anthropic takes `system` out of band and requires alternating user/assistant turns. */
function splitSystem(messages: any[], channelSystemPrompt: string): { system: string; messages: any[] } {
  const systemParts: string[] = [];
  if (channelSystemPrompt) systemParts.push(channelSystemPrompt);
  const out: any[] = [];

  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      systemParts.push(contentToText(m.content));
      continue;
    }
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: contentToText(m.content) };
      const last = out[out.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const blocks: any[] = [];
      const text = contentToText(m.content);
      if (text) blocks.push({ type: 'text', text });
      for (const tc of m.tool_calls) {
        let input: any = {};
        try {
          input = JSON.parse(tc.function?.arguments || '{}');
        } catch {
          input = {};
        }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name, input });
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: convertContent(m.content) });
  }

  // Anthropic rejects an empty message list and leading assistant turns.
  if (!out.length) out.push({ role: 'user', content: '' });
  while (out.length && out[0].role === 'assistant') out.shift();

  return { system: systemParts.join('\n\n'), messages: out };
}

function convertContent(content: any): any {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  return content.map((part: any) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'image_url') {
      const url: string = part.image_url?.url ?? '';
      const m = url.match(/^data:([^;]+);base64,(.+)$/);
      if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
      return { type: 'image', source: { type: 'url', url } };
    }
    return { type: 'text', text: JSON.stringify(part) };
  });
}

function contentToText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text : '')).join('');
  }
  return String(content ?? '');
}
