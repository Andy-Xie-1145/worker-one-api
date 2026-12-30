import { type Adaptor, type AdaptorContext, type BuiltRequest, type ChatRequest, type InboundRawBody, type StreamState, REASONING_ITEM, UPSTREAM_OUTPUT, joinURL } from './adaptor';
import type { Usage } from '../lib/billing';
import { apiPrefix, normalizeUsage } from './openai';
import { buildDecisionsRequest } from './decisions';
import { openAiServiceTierHeader, reportedServiceTier } from './service-tier';

/** 上游报告的实际服务档位：非流式响应在顶层，流式在 response.completed 等事件的 response 对象上。 */
function servedTier(ctx: AdaptorContext, json: any): string | undefined {
  const raw = json?.response?.service_tier ?? json?.service_tier;
  return reportedServiceTier(ctx?.channel?.type, typeof raw === 'string' && raw ? raw : undefined);
}
const withTier = (tier: string | undefined) => (tier ? { serviceTier: tier } : {});

/**
 * OpenAI Responses API adaptor（渠道类型 `openai-responses`）。
 *
 * 网关的中枢形状是 OpenAI Chat Completion；这个适配器把中枢形状**出站翻译**成
 * Responses（POST /v1/responses），响应和流再翻回来。这样任何 Chat 形状的客户端
 * 都能调用只提供 Responses API 的渠道。
 *
 * 翻译映射（对齐 OpenAI 官方语义）：
 *   - system 消息               → `instructions`
 *   - user / assistant 文本      → `input` 里的 message item
 *   - assistant.tool_calls       → input 里的 `function_call` item
 *   - role:'tool' 的工具结果     → input 里的 `function_call_output` item
 *   - max_tokens/max_completion_tokens → `max_output_tokens`
 *   - tools（嵌套 function）     → 扁平 function 工具
 *   - `stop` / `stream_options`  → Responses 没有，静默丢弃（文档已注明）
 *
 * 有状态参数（`previous_response_id`、`store`）属于入站翻译器的拒绝范围，
 * 出站方向不存在这个问题。
 */
/**
 * 去掉 input 里「只带引用、不带内容」的输入项，返回新 input 和剔除的数量。
 *
 * 哪些算引用：`item_reference` 本身就是引用；`reasoning` 项没有 `encrypted_content`
 * 时只剩 ID + 摘要——上游得靠 ID 去取留档的推理过程。而这条链路是无状态的（DSH
 * 这类客户端固定发 store:false），上游什么都不留，这类项转过去**必然** 404。
 *
 * 真实事故（2026-11-27）：网关重新编码上游的流时，发给客户端的推理项 ID 是自己造的
 * （`rs_<响应ID>_<序号>`，见 responses-inbound.ts 的编码器），且不带 encrypted_content。
 * DSH 把它原样存下、下一轮原样发回，直通又原样转给上游——上游查无此物，而且这个项
 * 一直留在会话历史里，所以之后**每个**请求都 404。翻译路径原本会把推理项丢掉，
 * 这个假 ID 以前从没到过上游。
 *
 * 自带 encrypted_content 的 reasoning 项是自包含的，保留——那正是无状态续接推理的
 * 正确做法，上游认。
 */
function stripReferenceOnlyItems(input: unknown): { input: unknown; removed: number } {
  if (!Array.isArray(input)) return { input, removed: 0 };
  const isReferenceOnly = (item: any) =>
    item?.type === 'item_reference' || (item?.type === 'reasoning' && !item.encrypted_content);
  const kept = input.filter((item) => !isReferenceOnly(item));
  return { input: kept, removed: input.length - kept.length };
}

/** 换渠道后历史密文可能不再可用。丢掉整轮历史中的推理项，不拆散 ID 和密文。 */
export function withoutRejectedReasoning(body: string, failure: unknown): string | undefined {
  const error = (failure as any)?.error ?? failure;
  const code = error?.code ?? error?.type;
  if (code !== 'invalid_encrypted_content' && !/encrypted content item_id did not match the target item id/i.test(String(error?.message ?? ''))) return;
  const request = JSON.parse(body);
  if (!Array.isArray(request.input) || !request.input.some((item: any) => item?.type === 'reasoning' && item.encrypted_content)) return;
  const input = request.input.filter((item: any) => item?.type !== 'reasoning');
  if (!input.length) return;
  return JSON.stringify({ ...request, input });
}

export const openaiResponsesAdaptor: Adaptor = {
  name: 'openai-responses',
  label: 'OpenAI Responses',
  defaultBaseURL: 'https://api.openai.com',
  // Decisions 也是 Bearer + JSON，协议形状上没问题；能不能真打决策接口仍由
  // 渠道的 base_url / config 决定（decisionsSupport()）。
  supportsDecisions: true,

  buildRequest(req: ChatRequest, ctx: AdaptorContext) {
    const base = ctx.channel.base_url || ctx.config.base_url || openaiResponsesAdaptor.defaultBaseURL;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.channel.key}`,
    };
    if (ctx.config.organization) headers['OpenAI-Organization'] = ctx.config.organization;
    if (ctx.config.extra_headers && typeof ctx.config.extra_headers === 'object') {
      Object.assign(headers, ctx.config.extra_headers);
    }
    // OpenAI 的 fast / ultrafast 同时带 OpenAI-Service-Tier（官方：可选，带了必须与请求体一致）。
    const tierHeader = openAiServiceTierHeader(ctx.serviceTier);
    if (tierHeader) headers['OpenAI-Service-Tier'] = tierHeader;

    // Decisions 不在 /responses 下也不是 chat 形状——整条构造让给 decisions.ts。
    if (ctx.mode === 'decisions') return buildDecisionsRequest(req, ctx, base, headers);

    const body: Record<string, unknown> = { model: ctx.upstreamModel, input: toResponsesInput(req) };
    const instructions = systemText(req);
    if (instructions) body.instructions = instructions;
    const maxOut = req.max_tokens ?? req.max_completion_tokens;
    if (maxOut !== undefined) body.max_output_tokens = maxOut;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.top_p !== undefined) body.top_p = req.top_p;
    if (Array.isArray(req.tools) && req.tools.length) body.tools = req.tools.map(flattenTool);
    if (req.tool_choice !== undefined) body.tool_choice = flattenToolChoice(req.tool_choice);
    if (req.stream) body.stream = true;
    // 服务档位（中继已按渠道方言换算过；见 relay/service-tier.ts）。
    if (ctx.serviceTier) body.service_tier = ctx.serviceTier;
    // 结构化输出：chat 的 response_format → Responses 的 text.format。
    // 不映射的话，同一份请求走 chat 渠道有 JSON schema、走 Responses 渠道就没有了。
    const rf = (req as any).response_format;
    if (rf && typeof rf === 'object') {
      if (rf.type === 'json_object') body.text = { format: { type: 'json_object' } };
      else if (rf.type === 'json_schema') {
        const spec = rf.json_schema ?? {};
        body.text = {
          format: {
            type: 'json_schema',
            name: String(spec.name ?? 'response'),
            schema: spec.schema ?? rf.schema,
            ...(spec.strict !== undefined ? { strict: !!spec.strict } : {}),
          },
        };
      }
    }
    // reasoning_effort → reasoning.effort（推理模型在 Responses 侧叫这个）。
    const effort = (req as any).reasoning_effort;
    if (typeof effort === 'string' && effort) body.reasoning = { effort };
    // `stop` 与 `stream_options` 在 Responses 里没有对应物，丢弃而不是报错——
    // 绝大多数调用方只是把 Chat 形状的参数原样带来了，语义上没有也成立。

    return { url: joinURL(base, `${apiPrefix(base, ctx)}responses`), headers, body: JSON.stringify(body) };
  },

  /**
   * 同方言直通（Responses 入站 → openai-responses 渠道）：原样发客户端 body。
   *
   * 只替换 model、按我们判定的 stream 归一，并剔除网关承担不了的东西：
   *   - `previous_response_id`：本网关无状态（入站翻译层已 400，这里防御性再删一次）
   *   - `background`：异步响应会绕过中继的流式/结算路径
   *   - 只带引用的输入项（见 stripReferenceOnlyItems）：上游不留档，转过去必然 404
   * 其余 `include` / `store` / `metadata` / `truncation` / `reasoning` 等一律原样保留——
   * 它们在 chat 形状里没有位置，翻译一圈就丢（同 cache_control 的问题）。
   */
  passthrough(inbound: InboundRawBody, req: ChatRequest, ctx: AdaptorContext): BuiltRequest | null {
    if (inbound.dialect !== 'responses') return null;
    const base = ctx.channel.base_url || ctx.config.base_url || openaiResponsesAdaptor.defaultBaseURL;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.channel.key}`,
    };
    if (ctx.config.organization) headers['OpenAI-Organization'] = ctx.config.organization;
    if (ctx.config.extra_headers && typeof ctx.config.extra_headers === 'object') {
      Object.assign(headers, ctx.config.extra_headers);
    }
    // 直通时请求体里的 service_tier 由中继按渠道配置改写过（注入默认档位 / 剔除不允许的），这里只管请求头。
    const tierHeader = openAiServiceTierHeader(ctx.serviceTier);
    if (tierHeader) headers['OpenAI-Service-Tier'] = tierHeader;

    const body: Record<string, any> = { ...((inbound.body ?? {}) as Record<string, any>), model: ctx.upstreamModel };
    delete body.previous_response_id;
    delete body.background;
    // 无状态链路上解析不了的引用项（见 stripReferenceOnlyItems）。客户端显式 store:true 时不碰。
    if (body.store !== true) {
      const { input, removed } = stripReferenceOnlyItems(body.input);
      if (removed) {
        body.input = input;
        console.log(`[passthrough] 已剔除 ${removed} 个只带引用的输入项（上游不留档，转过去必然 404）`);
      }
    }
    if (req.stream) body.stream = true;
    else delete body.stream;

    return { url: joinURL(base, `${apiPrefix(base, ctx)}responses`), headers, body: JSON.stringify(body) };
  },

  convertResponse(json: any, ctx: AdaptorContext) {
    const outputs: any[] = Array.isArray(json?.output) ? json.output : [];
    let text = '';
    const reasoning: string[] = [];
    const toolCalls: any[] = [];
    for (const item of outputs) {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string') text += part.text;
        }
      } else if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
        for (const s of item.summary) if (typeof s?.text === 'string') reasoning.push(s.text);
      } else if (item?.type === 'function_call') {
        toolCalls.push({ id: String(item.call_id ?? item.id ?? ''), type: 'function', function: { name: String(item.name ?? ''), arguments: String(item.arguments ?? '{}') } });
      }
    }

    const message: Record<string, unknown> = { role: 'assistant' };
    if (text) message.content = text;
    if (reasoning.length) message.reasoning_content = reasoning.join('\n');
    if (toolCalls.length) message.tool_calls = toolCalls;

    const body = {
      id: String(json?.id ?? ''),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: ctx.requestedModel,
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
      usage: responsesUsage(json?.usage),
    };
    // 上游原样的 output 挂在符号键上（JSON 看不见）：Responses 入站的客户端拿它，见 chatResponseToResponses。
    if (ctx.inboundDialect === 'responses' && Array.isArray(json?.output) && json.output.length) (body as any)[UPSTREAM_OUTPUT] = json.output;
    return { body, usage: normalizeUsage(responsesUsage(json?.usage)), ...withTier(servedTier(ctx, json)) };
  },

  convertStreamEvent(event, ctx, state: StreamState) {
    if (event.data === '[DONE]') return { chunks: [], done: true };
    let json: any;
    try {
      json = JSON.parse(event.data);
    } catch {
      return { chunks: [] };
    }
    const type = json?.type ?? event.event;
    const chunk = (delta: any, finish?: string) => ({
      id: state.id,
      object: 'chat.completion.chunk',
      created: state.created,
      model: ctx.requestedModel,
      choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    });

    switch (type) {
      case 'response.created': {
        if (json.response?.id) state.id = String(json.response.id);
        // 首个 chunk 带 role，客户端（含 Anthropic 入站翻译）靠它开口。
        if (state.roleSent) return { chunks: [] };
        state.roleSent = true;
        return { chunks: [chunk({ role: 'assistant', content: '' })] };
      }
      case 'response.output_item.added': {
        const item = json.item;
        if (item?.type === 'reasoning') {
          // 记下上游开的是哪一项：后面的推理增量带着这个真 ID 去开客户端那边的项。
          state.reasoningItemId = String(item.id ?? '');
          return { chunks: [], outputStarted: true };
        }
        if (item?.type === 'function_call') {
          const itemId = String(item.id ?? '');
          const index = Number(state.toolIndex ?? 0);
          state.toolIndex = index + 1;
          // 并行工具调用按 item_id（及 call_id）建档——后续参数增量按它路由，
          // 否则两个工具的参数会互相串线。
          state.callByItem = { ...(state.callByItem ?? {}), [itemId]: index, [String(item.call_id ?? '')]: index };
          return {
            chunks: [chunk({ tool_calls: [{ index, id: String(item.call_id ?? itemId), type: 'function', function: { name: String(item.name ?? ''), arguments: '' } }] })],
            outputStarted: true,
          };
        }
        // 第一个输出项一开（正文消息等），上游就算开始产出了：哪怕之后才失败，状态码也改不了。
        return { chunks: [], outputStarted: true };
      }
      case 'response.output_text.delta': {
        const delta = typeof json.delta === 'string' ? json.delta : '';
        if (!delta) return { chunks: [] };
        state.textAcc += delta;
        return { chunks: [chunk({ content: delta })] };
      }
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta': {
        const delta = typeof json.delta === 'string' ? json.delta : '';
        if (!delta) return { chunks: [] };
        const c: any = chunk({ reasoning_content: delta });
        // 带上这一项在上游那边的真 ID（见 REASONING_ITEM）。
        const itemId = String(json.item_id ?? state.reasoningItemId ?? '');
        if (itemId && ctx.inboundDialect === 'responses') c[REASONING_ITEM] = { id: itemId };
        return { chunks: [c] };
      }
      case 'response.output_item.done': {
        // 推理项收口：把上游原样的整项（真 ID + encrypted_content）交给编码器。
        const item = json.item;
        // 只有 Responses 客户端消费它：别的方言不必多收一个空增量的中枢 chunk。
        if (ctx.inboundDialect !== 'responses' || item?.type !== 'reasoning' || !item?.id) return { chunks: [] };
        const c: any = chunk({});
        c[REASONING_ITEM] = item;
        return { chunks: [c] };
      }
      case 'response.function_call_arguments.delta': {
        if (typeof json.delta !== 'string' || !json.delta) return { chunks: [] };
        // 并行工具调用的参数增量按上游标注的 item_id 归位；缺标注才退回「最近一个」。
        const byItem = (state.callByItem ?? {}) as Record<string, number>;
        const index = byItem[String(json.item_id ?? '')] ?? Math.max(0, Number(state.toolIndex ?? 1) - 1);
        return { chunks: [chunk({ tool_calls: [{ index, function: { arguments: json.delta } }] })] };
      }
      case 'response.completed': {
        const usage = responsesUsage(json.response?.usage);
        const tier = servedTier(ctx, json);
        /*
         * Responses 事件流**没有 finish_reason 字段**——官方 spec 里它被 status /
         * incomplete_details.reason 取代，流以 response.completed 收尾。chat 客户端
         * 要的是 finish_reason，所以由翻译器按最终 output 判定：
         *   有 function_call item → tool_calls；否则 → stop。
         * 判据与非流式 convertResponse（第 110 行）完全一致——这正是「同一请求改
         * 非流式就正常、流式却缺结束标记」的原因（2026-11-15 定位：问题在网关
         * 翻译器，不在上游）。
         *
         * 顺序遵循 chat 规范：先 delta:{} + finish_reason，再 usage-only 尾块。
         */
        const outputs: any[] = Array.isArray(json.response?.output) ? json.response.output : [];
        const hasFunctionCall = outputs.some((i) => i?.type === 'function_call') || Number(state.toolIndex ?? 0) > 0;
        // 上游最终响应的 output 挂在收尾 chunk 上（符号键，见 UPSTREAM_OUTPUT）：编码器收尾时校准 reasoning 项。
        const finalChunk: any = chunk({}, hasFunctionCall ? 'tool_calls' : 'stop');
        if (outputs.length && ctx.inboundDialect === 'responses') finalChunk[UPSTREAM_OUTPUT] = outputs;
        return {
          chunks: [
            finalChunk,
            { id: state.id, object: 'chat.completion.chunk', created: state.created, model: ctx.requestedModel, choices: [], usage },
          ],
          usage,
          done: true,
          ...withTier(tier),
        };
      }
      /*
       * response.incomplete：截断不是成功。给 chat 客户端诚实的
       * finish_reason='length'（Responses 入站据此生成 response.incomplete），
       * usage 照带。
       */
      case 'response.incomplete': {
        const usage = responsesUsage(json.response?.usage);
        const finalChunk: any = { id: state.id, object: 'chat.completion.chunk', created: state.created, model: ctx.requestedModel, choices: [{ index: 0, delta: {}, finish_reason: 'length' }], ...(usage ? { usage } : {}) };
        // 截断的响应同理：已经生成的 reasoning 项也要是上游原样的。
        if (ctx.inboundDialect === 'responses' && Array.isArray(json.response?.output) && json.response.output.length) finalChunk[UPSTREAM_OUTPUT] = json.response.output;
        return {
          chunks: [finalChunk],
          usage,
          done: true,
          ...withTier(servedTier(ctx, json)),
        };
      }
      /*
       * response.failed：上游明确报告失败。绝不能伪装成正常收尾——错误作为
       * chunk 的 error 字段透传（chat 协议没有标准的流内错误形状），失败前
       * 消耗的 token 照计（usage 有就带），done 结束本次流。
       */
      case 'response.failed': {
        const err = json.response?.error ?? json.error;
        const message = String(err?.message ?? json.response?.status ?? 'Upstream response failed');
        const usage = json.response?.usage ? responsesUsage(json.response.usage) : undefined;
        return {
          chunks: [{ id: state.id, object: 'chat.completion.chunk', created: state.created, model: ctx.requestedModel, choices: [], error: { message, type: 'upstream_error', code: err?.code ?? null }, ...(usage ? { usage } : {}) }],
          ...(usage ? { usage } : {}),
          done: true,
          ...withTier(servedTier(ctx, json)),
        };
      }
      default:
        return { chunks: [] };
    }
  },
};

// ---------------------------------------------------------------- 请求翻译

/** 提取全部 system 消息的文本，作为 Responses 的 instructions。 */
function systemText(req: ChatRequest): string {
  return (req.messages ?? [])
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : contentText(m.content)))
    .filter(Boolean)
    .join('\n\n');
}

/** 非系统消息 → Responses `input` items（含工具调用往返）。 */
function toResponsesInput(req: ChatRequest): unknown[] {
  const input: unknown[] = [];
  for (const m of req.messages ?? []) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(m.tool_call_id ?? ''), output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      if (typeof m.content === 'string' && m.content) {
        input.push({ role: 'assistant', content: m.content });
      }
      for (const tc of m.tool_calls) {
        input.push({
          type: 'function_call',
          call_id: String(tc.id ?? ''),
          name: String(tc.function?.name ?? ''),
          arguments: String(tc.function?.arguments ?? '{}'),
        });
      }
      continue;
    }
    if (m.role === 'user' && Array.isArray(m.content)) {
      // 多模态：text 部分拼进 input_text，图片部分映射 input_image。
      const parts = m.content.map((p: any) => {
        if (p?.type === 'text') return { type: 'input_text', text: String(p.text ?? '') };
        if (p?.type === 'image_url') {
          const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
          return { type: 'input_image', image_url: url, detail: p.image_url?.detail };
        }
        return null;
      }).filter(Boolean);
      input.push({ role: 'user', content: parts });
      continue;
    }
    input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: typeof m.content === 'string' ? m.content : contentText(m.content) });
  }
  return input;
}

function contentText(content: any): string {
  if (Array.isArray(content)) {
    return content.map((p) => (p?.type === 'text' ? String(p.text ?? '') : '')).filter(Boolean).join('');
  }
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
}

/** Chat 的嵌套 function 工具 → Responses 的扁平 function 工具。 */
function flattenTool(t: any): unknown {
  if (t?.type === 'function' && t.function) {
    return { type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters };
  }
  return t;
}

function flattenToolChoice(tc: any): unknown {
  if (tc && typeof tc === 'object' && tc.type === 'function' && tc.function?.name) {
    return { type: 'function', name: tc.function.name };
  }
  return tc;
}

// ---------------------------------------------------------------- 响应翻译

/** Responses usage → Chat usage 形状（缓存明细换名字），供 normalizeUsage 消费。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function responsesUsage(u: any): any {
  const input = Number(u?.input_tokens ?? 0) || 0;
  const output = Number(u?.output_tokens ?? 0) || 0;
  const details = u?.input_tokens_details && typeof u.input_tokens_details === 'object'
    ? Object.fromEntries(Object.entries(u.input_tokens_details).map(([k, v]) => [k, Number(v) || 0]))
    : undefined;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: Number(u?.total_tokens ?? input + output) || input + output,
    ...(details && Object.keys(details).length ? { prompt_tokens_details: details } : {}),
  };
}
