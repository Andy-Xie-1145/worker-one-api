/**
 * Gemini 入站翻译测试：generateContent ⇄ 中枢 chat。
 *
 * Run: npm run test:gemini
 */
import assert from 'node:assert/strict';
import {
  geminiToChatRequest, chatResponseToGemini, newGeminiEncoder, encodeGeminiChunk, finishGeminiStream,
} from '../src/relay/gemini-inbound';
import { geminiAdaptor } from '../src/relay/gemini';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test('入站：contents/systemInstruction/generationConfig/tools 全量映射', () => {
  const chat = geminiToChatRequest(
    {
      systemInstruction: { parts: [{ text: 'be brief' }] },
      contents: [
        { role: 'user', parts: [{ text: 'hi' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }] },
        { role: 'model', parts: [{ functionCall: { name: 'get', args: { q: 1 } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'get', response: { r: 2 } } }] },
      ],
      generationConfig: { maxOutputTokens: 77, temperature: 0.5, stopSequences: ['\n\n'] },
      tools: [{ functionDeclarations: [{ name: 'get', description: 'd', parameters: { type: 'object' } }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['get'] } },
    },
    'gemini-2.5-flash',
  );
  assert.equal(chat.model, 'gemini-2.5-flash');
  assert.deepEqual(chat.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'get', type: 'function', function: { name: 'get', arguments: '{"q":1}' } }] },
    { role: 'tool', tool_call_id: 'get', name: 'get', content: '{"r":2}' },
  ]);
  assert.equal(chat.max_tokens, 77);
  assert.equal(chat.temperature, 0.5);
  assert.deepEqual(chat.stop, ['\n\n']);
  assert.deepEqual(chat.tools, [{ type: 'function', function: { name: 'get', description: 'd', parameters: { type: 'object' } } }]);
  assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: 'get' } });
});

test('入站：toolConfig 的 NONE/AUTO 映射', () => {
  assert.equal(geminiToChatRequest({ toolConfig: { functionCallingConfig: { mode: 'NONE' } } }, 'm').tool_choice, 'none');
  assert.equal(geminiToChatRequest({ toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }, 'm').tool_choice, 'auto');
});

test('出站：chat 响应 → Gemini JSON（文本 / functionCall / usageMetadata）', () => {
  const gem = chatResponseToGemini(
    {
      id: 'ch_1', created: 1700000000,
      choices: [{ message: { role: 'assistant', content: 'yo', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get', arguments: '{"q":1}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13, prompt_tokens_details: { cached_tokens: 3 } },
    },
    'gemini-2.5-flash',
  );
  assert.equal(gem.candidates[0].finishReason, 'STOP');
  assert.deepEqual(gem.candidates[0].content.parts, [{ text: 'yo' }, { functionCall: { name: 'get', args: { q: 1 } } }]);
  assert.equal(gem.usageMetadata.promptTokenCount, 9);
  assert.equal(gem.usageMetadata.cachedContentTokenCount, 3);
  assert.equal(gem.modelVersion, 'gemini-2.5-flash');
});

test('出站：finishReason 的 length → MAX_TOKENS', () => {
  const gem = chatResponseToGemini({ choices: [{ message: { role: 'assistant', content: 'x' }, finish_reason: 'length' }], usage: {} }, 'm');
  assert.equal(gem.candidates[0].finishReason, 'MAX_TOKENS');
});

test('出站：流——文本增量直通，工具参数累积到 finish 才整块吐出', () => {
  const enc = newGeminiEncoder();
  const c1 = encodeGeminiChunk(enc, { choices: [{ delta: { role: 'assistant', content: 'he' } }] }, 'm');
  assert.match(c1, /"text":"he"/);
  assert.equal(encodeGeminiChunk(enc, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'get', arguments: '{"q"' } }] } }] }, 'm'), '', '工具增量不落流');
  assert.equal(encodeGeminiChunk(enc, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }] }, 'm'), '');
  const c2 = encodeGeminiChunk(enc, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }, 'm');
  assert.match(c2, /"functionCall":\{"name":"get","args":\{"q":1\}\}/);
  assert.match(c2, /"finishReason":"STOP"/);
  const c3 = finishGeminiStream(enc, 'm', { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 });
  assert.match(c3, /"promptTokenCount":2/);
});

test('入站：同一条消息的多个 functionResponse 全部保留', () => {
  const chat = geminiToChatRequest(
    { contents: [{ role: 'user', parts: [{ functionResponse: { name: 'a', response: { r: 1 } } }, { functionResponse: { name: 'b', response: { r: 2 } } }] }] },
    'm',
  );
  assert.equal(chat.messages.length, 2, '两个结果都必须进上下文');
  assert.deepEqual(chat.messages.map((x) => x.tool_call_id), ['a', 'b']);
});

test('出站：tool 结果按 call_id 从历史 tool_calls 找回函数名', () => {
  const built = geminiAdaptor.buildRequest(
    {
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'weather', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_9', content: '{"r":1}' },
      ],
    },
    {
      channel: { id: 1, type: 'gemini', key: 'k', status: 1, name: 'g', weight: 1, priority: 0, created_time: 0, test_time: 0, response_time: 0, base_url: 'https://g.test', balance: 0, models: '', used_quota: 0, model_mapping: '', config: '', system_prompt: '' } as any,
      upstreamModel: 'm',
      requestedModel: 'm',
      mode: 'chat',
      path: 'chat/completions',
      config: {},
    },
  );
  const body = JSON.parse(built.body);
  const last = body.contents.at(-1);
  assert.equal(last.role, 'user');
  assert.equal(last.parts[0].functionResponse.name, 'weather', 'tool_call_id 要映射回函数名');
});

test('出站：response_format → responseMimeType/responseSchema，tool_choice → toolConfig', () => {
  const ctx = {
    channel: { id: 1, type: 'gemini', key: 'k', status: 1, name: 'g', weight: 1, priority: 0, created_time: 0, test_time: 0, response_time: 0, base_url: 'https://g.test', balance: 0, models: '', used_quota: 0, model_mapping: '', config: '', system_prompt: '' } as any,
    upstreamModel: 'm', requestedModel: 'm', mode: 'chat' as const, path: 'chat/completions', config: {},
  };
  // json_schema → 结构化输出（否则客户端要的 JSON 会被静默降级成自由文本）
  const schemaBody = JSON.parse(geminiAdaptor.buildRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, strict: true } },
  } as any, ctx).body);
  assert.equal(schemaBody.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(schemaBody.generationConfig.responseSchema, { type: 'object', properties: { ok: { type: 'boolean' } } });

  const jsonBody = JSON.parse(geminiAdaptor.buildRequest({
    model: 'm', messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' },
  } as any, ctx).body);
  assert.equal(jsonBody.generationConfig.responseMimeType, 'application/json');

  // tool_choice：required / 指定函数 / none
  const tools = [{ type: 'function', function: { name: 'get', description: 'd', parameters: { type: 'object', properties: {} } } }];
  const required = JSON.parse(geminiAdaptor.buildRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: 'required' } as any, ctx).body);
  assert.deepEqual(required.toolConfig, { functionCallingConfig: { mode: 'ANY' } });
  const named = JSON.parse(geminiAdaptor.buildRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: { type: 'function', function: { name: 'get' } } } as any, ctx).body);
  assert.deepEqual(named.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['get'] } });
  const none = JSON.parse(geminiAdaptor.buildRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: 'none' } as any, ctx).body);
  assert.deepEqual(none.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
});

test('出站用量：cachedContentTokenCount → cached_tokens（缓存命中不能丢）；没报就不带；越界截到输入量', () => {
  const ctx = { channel: { type: 'gemini' }, requestedModel: 'gemini-4-hydrogen' } as any;
  // 2026-12-11 线上实测：HPD 报 30,267 输入里 27,818 命中缓存（只收 0.048，没缓存是 0.374），
  // 网关却记成 cached_tokens=0——promptTokenCount 包含缓存部分，不读它 = 命中的 token 全按全价记。
  const hit = geminiAdaptor.convertResponse(
    { candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 30267, candidatesTokenCount: 38, cachedContentTokenCount: 27818, totalTokenCount: 30305 } },
    ctx,
  );
  assert.deepEqual(hit.usage, { prompt_tokens: 30267, completion_tokens: 38, total_tokens: 30305, cached_tokens: 27818 });
  assert.equal(hit.body.usage.cached_tokens, 27818, '回给客户端的用量里也要有');

  const miss = geminiAdaptor.convertResponse({ candidates: [], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 } }, ctx);
  assert.deepEqual(miss.usage, { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }, '上游没报缓存就不带这个字段（缺字段和 0 是两种结论）');

  const bogus = geminiAdaptor.convertResponse({ candidates: [], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1, cachedContentTokenCount: 500 } }, ctx);
  assert.equal(bogus.usage.cached_tokens, 100, '缓存量不可能超过输入量');
});

test('入站：thinkingConfig.thinkingLevel → reasoning_effort；thinkingBudget: 0 → minimal；动态预算不产生档位', () => {
  // 用 Gemini SDK 的客户端给的思考档位以前在读请求时就丢了（generationConfig 只认了四个字段）。
  const body = (thinkingConfig: object) => ({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig } });
  assert.equal(geminiToChatRequest(body({ thinkingLevel: 'high' }), 'gemini-4-hydrogen').reasoning_effort, 'high');
  assert.equal(geminiToChatRequest(body({ thinking_budget: 0 }), 'gemini-4-hydrogen').reasoning_effort, 'minimal', 'snake_case 写法也认；预算 0 = 关思考');
  assert.equal(geminiToChatRequest(body({ thinkingBudget: -1 }), 'gemini-4-hydrogen').reasoning_effort, undefined, '动态预算 = 模型默认，不该变成一个档位');
  assert.equal(geminiToChatRequest({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'gemini-4-hydrogen').reasoning_effort, undefined);
});

const gctx = (config: object = {}) => ({
  channel: { id: 1, type: 'gemini', key: 'k', status: 1, name: 'g', weight: 1, priority: 0, created_time: 0, test_time: 0, response_time: 0, base_url: 'https://g.test', balance: 0, models: '', used_quota: 0, model_mapping: '', config: '', system_prompt: '' } as any,
  upstreamModel: 'gemini-4-hydrogen', requestedModel: 'gemini-4-hydrogen', mode: 'chat' as const, path: 'chat/completions', config,
});
const thinkingOfRequest = (req: object, ctx = gctx()) => JSON.parse(geminiAdaptor.buildRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...req } as any, ctx).body).generationConfig?.thinkingConfig;

test('出站思考：调用方的 reasoning_effort → thinkingLevel，不再被「默认关思考」吃掉（2026-12-11 线上事故）', () => {
  // DSH 走 Responses 明确要 high：以前这里不读 reasoning_effort，还给名字不含 pro 的模型强塞 thinkingBudget: 0。
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'high' }), { thinkingLevel: 'high' });
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'HIGH' }), { thinkingLevel: 'high' }, '不分大小写');
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'high' }, gctx({ thinking_budget: 0 })), { thinkingLevel: 'high' }, '调用方说了算，压过渠道默认');
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'medium' }), { thinkingLevel: 'medium' });
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'low' }), { thinkingLevel: 'low' });
});

test('出站思考：xhigh 只给支持的模型，其余降到 high；none / minimal 在关不掉思考的模型上落到最低档', () => {
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'xhigh' }), { thinkingLevel: 'xhigh' }, '氢支持 xhigh');
  const on = (model: string, req: object) => thinkingOfRequest(req, { ...gctx(), upstreamModel: model });
  assert.deepEqual(on('gemini-4-carbon', { reasoning_effort: 'xhigh' }), { thinkingLevel: 'high' }, '碳不支持 xhigh，降一档');
  assert.deepEqual(on('gemini-4-argon', { reasoning_effort: 'xhigh' }), { thinkingLevel: 'high' });
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'minimal' }), { thinkingLevel: 'low' }, '氢关不掉思考，最低就是 low');
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'none' }), { thinkingLevel: 'low' });
  // 表外的模型：low / medium / high 各家通用，原样发；xhigh 保守降档；关思考用老办法（预算 0）。
  assert.deepEqual(on('gemini-3.8-flash', { reasoning_effort: 'medium' }), { thinkingLevel: 'medium' });
  assert.deepEqual(on('gemini-3.8-flash', { reasoning_effort: 'xhigh' }), { thinkingLevel: 'high' });
  assert.deepEqual(on('gemini-3.8-flash', { reasoning_effort: 'minimal' }), { thinkingBudget: 0 });
});

test('出站思考：调用方没指定时——渠道 thinking_budget 优先；Gemini 4 系列交给模型默认，不再强关', () => {
  assert.deepEqual(thinkingOfRequest({}, gctx({ thinking_budget: -1 })), { thinkingBudget: -1 }, '渠道显式配置仍然生效');
  assert.deepEqual(thinkingOfRequest({}, gctx({ thinking_budget: 2048 })), { thinkingBudget: 2048 });
  assert.equal(thinkingOfRequest({}), undefined, '氢：不传 = 模型默认（以前是 thinkingBudget: 0）');
  const on = (model: string) => thinkingOfRequest({}, { ...gctx(), upstreamModel: model });
  assert.equal(on('gemini-4-neon'), undefined);
  assert.deepEqual(on('gemini-3.8-flash'), { thinkingBudget: 0 }, '非 4 系列沿用「默认关」：那是给字幕翻译这类场景定的');
  assert.equal(on('gemini-3.1-pro'), undefined, 'Pro 系列不自动关（预算有下限，塞 0 会被上游 400）');
});

test('往返：原生 Gemini 客户端给的 thinkingLevel，经中枢再发回 Gemini 不变', () => {
  const chat = geminiToChatRequest({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig: { thinkingLevel: 'medium' } } }, 'gemini-4-hydrogen');
  assert.equal(thinkingOfRequest({ reasoning_effort: chat.reasoning_effort })?.thinkingLevel, 'medium');
});

// ---------------------------------------------------------------- runner

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}`);
    console.log(error);
  }
}
if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log(`\ngemini: ${tests.length} passed`);
