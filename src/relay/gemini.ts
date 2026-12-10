import { type Adaptor, type AdaptorContext, type ChatRequest, type StreamState, joinURL } from './adaptor';
import type { Usage } from '../lib/billing';

/** Google Gemini generateContent API <-> OpenAI chat-completions. */
export const geminiAdaptor: Adaptor = {
  name: 'gemini',
  label: 'Google Gemini',
  defaultBaseURL: 'https://generativelanguage.googleapis.com',

  buildRequest(req: ChatRequest, ctx: AdaptorContext) {
    const base = ctx.channel.base_url || geminiAdaptor.defaultBaseURL;
    const version = ctx.config.api_version || 'v1beta';
    const action = req.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';

    const { systemInstruction, contents } = toGeminiContents(req.messages ?? [], ctx.channel.system_prompt);
    const generationConfig: Record<string, any> = {};
    if (typeof req.temperature === 'number') generationConfig.temperature = req.temperature;
    if (typeof req.top_p === 'number') generationConfig.topP = req.top_p;
    const maxTokens = req.max_tokens ?? req.max_completion_tokens;
    if (typeof maxTokens === 'number') generationConfig.maxOutputTokens = maxTokens;
    if (req.stop) generationConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];

    /*
     * 思考（推理档位）。调用方说了算：reasoning_effort → thinkingLevel（见 thinkingOf）。
     * 调用方没指定，才轮到渠道默认 config.thinking_budget；再没有，才看要不要「默认关」。
     *
     * 为什么调用方必须优先（2026-12-11 线上事故）：这里以前既不读 reasoning_effort，
     * 又给名字不含 pro 的模型强塞 thinkingBudget: 0——DSH 走 Responses 明确要 high 推理，
     * 实际发出去的却是「关掉思考」。要推理的请求被反着关了。
     *
     * 「默认关」只留给非 4 系列：那是给字幕翻译定的（Gemini 3 系列默认 dynamic thinking，
     * 思考 token 计进 candidatesTokenCount + thoughtsTokenCount，见 usageFrom；实测同一批字幕
     * gpt-4o-mini 用 11.6s，gemini 要 22–36s，调用方 45s 就 abort）。**Pro 系列不自动关**：
     * 它们的思考预算有下限，硬塞 0 会被上游直接 400。**Gemini 4 系列也不自动关**：
     * 它们用 thinkingLevel 表达档位、关不掉思考，不传才是模型默认。要关就在渠道 config 里显式写。
     */
    const effort = typeof req.reasoning_effort === 'string' ? req.reasoning_effort : undefined;
    const budget = ctx.config.thinking_budget;
    if (effort) {
      generationConfig.thinkingConfig = thinkingOf(effort, ctx.upstreamModel);
    } else if (typeof budget === 'number') {
      generationConfig.thinkingConfig = { thinkingBudget: budget };
    } else if (!/pro/i.test(ctx.upstreamModel) && !GEMINI_4.test(ctx.upstreamModel)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const body: Record<string, any> = { contents };
    if (systemInstruction) body.systemInstruction = { parts: [{ text: systemInstruction }] };
    // 结构化输出：chat 的 response_format → Gemini 的 responseMimeType/responseSchema。
    // 不映射的话，客户端要的 JSON 输出会被上游静默降级成自由文本。
    const rf = (req as any).response_format;
    if (rf && typeof rf === 'object') {
      if (rf.type === 'json_object') generationConfig.responseMimeType = 'application/json';
      else if (rf.type === 'json_schema') {
        generationConfig.responseMimeType = 'application/json';
        const schema = rf.json_schema?.schema ?? rf.schema;
        if (schema) generationConfig.responseSchema = cleanSchema(schema);
      }
    }
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
    // 服务档位（flex / priority）是 generateContent 请求体的顶层字段；不传 = 标准档。
    if (ctx.serviceTier) body.service_tier = ctx.serviceTier;
    if (req.tools?.length) {
      const decls = req.tools
        .filter((t: any) => t.type === 'function' && t.function)
        .map((t: any) => ({ name: t.function.name, description: t.function.description ?? '', parameters: cleanSchema(t.function.parameters) }));
      if (decls.length) body.tools = [{ functionDeclarations: decls }];
      // tool_choice 也有等价物：强制任一/禁用/指定函数（否则客户端要求必须调用时，
      // Gemini 可能只回一段文本，客户端拿不到 function_call 就会一直空转）。
      const choice: any = req.tool_choice;
      if (choice === 'required') body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
      else if (choice === 'none') body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      else if (choice && typeof choice === 'object' && choice.function?.name) {
        body.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.function.name] } };
      }
    }
    // Gemini blocks a lot by default; relay traffic should pass through untouched.
    body.safetySettings = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT'].map(
      (category) => ({ category, threshold: ctx.config.safety_threshold || 'BLOCK_NONE' }),
    );

    return {
      url: joinURL(base, `${version}/models/${ctx.upstreamModel}:${action}`),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': ctx.channel.key },
      body: JSON.stringify(body),
    };
  },

  convertResponse(json: any, ctx: AdaptorContext) {
    const usage = usageFrom(json?.usageMetadata);
    const candidate = json?.candidates?.[0];
    const { text, toolCalls } = partsToOpenAI(candidate?.content?.parts ?? []);
    const message: Record<string, any> = { role: 'assistant', content: text || null };
    if (toolCalls.length) message.tool_calls = toolCalls;

    return {
      body: {
        id: `chatcmpl-${crypto.randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: ctx.requestedModel,
        choices: [{ index: 0, message, finish_reason: mapFinish(candidate?.finishReason, toolCalls.length > 0) }],
        usage,
      },
      usage,
    };
  },

  convertStreamEvent(event, ctx, state: StreamState) {
    if (event.data === '[DONE]') return { chunks: [], done: true };
    let json: any;
    try {
      json = JSON.parse(event.data);
    } catch {
      return { chunks: [] };
    }
    const base = { id: state.id, object: 'chat.completion.chunk', created: state.created, model: ctx.requestedModel };
    const candidate = json?.candidates?.[0];
    const { text, toolCalls } = partsToOpenAI(candidate?.content?.parts ?? []);
    const usage = json.usageMetadata ? usageFrom(json.usageMetadata) : undefined;

    const delta: Record<string, any> = {};
    if (text) {
      state.textAcc += text;
      delta.content = text;
    }
    if (toolCalls.length) {
      delta.tool_calls = toolCalls.map((tc, i) => ({ index: (state.toolIndex = (state.toolIndex ?? -1) + 1), ...tc }));
    }

    const finish = candidate?.finishReason ? mapFinish(candidate.finishReason, toolCalls.length > 0) : null;
    if (!Object.keys(delta).length && !finish) return { chunks: [], usage };
    return { chunks: [{ ...base, choices: [{ index: 0, delta, finish_reason: finish }] }], usage };
  },
};

const GEMINI_4 = /gemini-4/i;
/** Gemini 4 系列：名字 → 支持的推理档位（从低到高）。它们关不掉思考，所以没有「预算 0」这种写法。 */
const THINKING_LEVELS: Record<string, string[]> = {
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-argon': ['low', 'medium', 'high'],
};
const LEVEL_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/**
 * 调用方的推理强度（OpenAI 的说法）→ Gemini 的 thinkingConfig。
 *
 * 表里的模型只发它支持的档位：要高了降一档（xhigh → high），要关降到最低档。
 * 表外的模型：low / medium / high 原样发（各家通用）；xhigh 保守降到 high；
 * 要关思考用老办法（预算 0）。
 */
function thinkingOf(effort: string, model: string): Record<string, any> {
  const want = String(effort).toLowerCase();
  const supported = Object.entries(THINKING_LEVELS).find(([name]) => model.toLowerCase().includes(name))?.[1];
  if (!supported) return LEVEL_ORDER.indexOf(want) >= LEVEL_ORDER.indexOf('low') && want !== 'xhigh' ? { thinkingLevel: want } : want === 'xhigh' ? { thinkingLevel: 'high' } : { thinkingBudget: 0 };
  const rank = (x: string) => LEVEL_ORDER.indexOf(x);
  return { thinkingLevel: supported.find((l) => rank(l) >= rank(want)) ?? supported[supported.length - 1] };
}

function usageFrom(meta: any): Usage {
  const prompt = meta?.promptTokenCount ?? 0;
  // Gemini reports thoughts separately; bill them as output.
  const completion = (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0);
  // promptTokenCount **包含**缓存命中的部分（cachedContentTokenCount）；计费公式按「普通输入 = prompt − cached」
  // 拆桶。不读它 = 命中的 token 被按全价记（2026-12-11 线上实测：HPD 命中 27,818，账本记成 0）。
  const cached = Math.min(Number(meta?.cachedContentTokenCount ?? 0) || 0, prompt);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached > 0 ? { cached_tokens: cached } : {}),
  };
}

function partsToOpenAI(parts: any[]): { text: string; toolCalls: any[] } {
  let text = '';
  const toolCalls: any[] = [];
  for (const part of parts) {
    if (typeof part.text === 'string' && !part.thought) text += part.text;
    else if (part.functionCall) {
      toolCalls.push({
        id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        type: 'function',
        function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
      });
    }
  }
  return { text, toolCalls };
}

function mapFinish(reason: string | undefined, hasTools: boolean): string {
  if (hasTools) return 'tool_calls';
  switch (reason) {
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
      return 'content_filter';
    default:
      return 'stop';
  }
}

function toGeminiContents(messages: any[], channelSystemPrompt: string): { systemInstruction: string; contents: any[] } {
  const systemParts: string[] = [];
  if (channelSystemPrompt) systemParts.push(channelSystemPrompt);
  const contents: any[] = [];

  // Gemini 的 functionResponse 用**函数名**配对，而中枢的工具结果只有
  // tool_call_id——先扫一遍历史里的 assistant.tool_calls，建 call_id → 函数名
  // 的映射，工具结果就能找回自己的函数名（找不到才退回用 id 顶名）。
  const nameByCallId = new Map<string, string>();
  for (const m of messages) {
    for (const tc of m.tool_calls ?? []) {
      if (tc?.id && tc.function?.name) nameByCallId.set(String(tc.id), String(tc.function.name));
    }
  }

  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      systemParts.push(textOf(m.content));
      continue;
    }
    if (m.role === 'tool') {
      const name = nameByCallId.get(String(m.tool_call_id)) ?? m.name ?? String(m.tool_call_id);
      contents.push({ role: 'user', parts: [{ functionResponse: { name, response: { result: textOf(m.content) } } }] });
      continue;
    }
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const parts: any[] = [];
      const t = textOf(m.content);
      if (t) parts.push({ text: t });
      for (const tc of m.tool_calls) {
        let args: any = {};
        try {
          args = JSON.parse(tc.function?.arguments || '{}');
        } catch {
          args = {};
        }
        parts.push({ functionCall: { name: tc.function?.name, args } });
      }
      contents.push({ role: 'model', parts });
      continue;
    }
    contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: toParts(m.content) });
  }

  if (!contents.length) contents.push({ role: 'user', parts: [{ text: '' }] });
  return { systemInstruction: systemParts.join('\n\n'), contents };
}

function toParts(content: any): any[] {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return [{ text: String(content ?? '') }];
  return content.map((part: any) => {
    if (part.type === 'text') return { text: part.text };
    if (part.type === 'image_url') {
      const url: string = part.image_url?.url ?? '';
      const m = url.match(/^data:([^;]+);base64,(.+)$/);
      if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
      return { fileData: { fileUri: url } };
    }
    return { text: JSON.stringify(part) };
  });
}

function textOf(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p: any) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text : '')).join('');
  return String(content ?? '');
}

/** Gemini rejects JSON Schema keywords it does not implement. */
function cleanSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const drop = new Set(['$schema', 'additionalProperties', 'exclusiveMinimum', 'exclusiveMaximum', 'const', 'examples', 'default']);
  const walk = (node: any): any => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(node)) {
      if (drop.has(k)) continue;
      out[k] = walk(v);
    }
    return out;
  };
  return walk(schema);
}
