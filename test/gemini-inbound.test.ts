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
import { responsesToChatRequest } from '../src/relay/responses-inbound';
import { WANT_REASONING_SUMMARY } from '../src/relay/adaptor';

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
  assert.equal(geminiToChatRequest(body({ thinkingLevel: 'HIGH' }), 'gemini-4-hydrogen').reasoning_effort, 'high', 'generateContent 的大写写法归一成小写');
  assert.equal(geminiToChatRequest(body({ thinking_budget: 0 }), 'gemini-4-hydrogen').reasoning_effort, 'minimal', 'snake_case 写法也认；预算 0 = 关思考');
  assert.equal(geminiToChatRequest(body({ thinkingBudget: -1 }), 'gemini-4-hydrogen').reasoning_effort, undefined, '动态预算 = 模型默认，不该变成一个档位');
  assert.equal(geminiToChatRequest({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'gemini-4-hydrogen').reasoning_effort, undefined);
});

const gctx = (config: object = {}) => ({
  channel: { id: 1, type: 'gemini', key: 'k', status: 1, name: 'g', weight: 1, priority: 0, created_time: 0, test_time: 0, response_time: 0, base_url: 'https://g.test', balance: 0, models: '', used_quota: 0, model_mapping: '', config: '', system_prompt: '' } as any,
  upstreamModel: 'gemini-4-hydrogen', requestedModel: 'gemini-4-hydrogen', mode: 'chat' as const, path: 'chat/completions', config,
});
const thinkingOfRequest = (req: object, ctx = gctx()) => JSON.parse(geminiAdaptor.buildRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...req } as any, ctx).body).generationConfig?.thinkingConfig;

/*
 * 档位表与大小写的依据（2026-12-12 核对官方文档）：
 *   https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking  各模型支持的 thinkingLevel 与默认值
 *   https://docs.cloud.google.com/gemini/platform/models/guides/gemini-4-hydrogen  GenerateContent 上写大写 LOW/MEDIUM/HIGH/XHIGH
 *   https://ai.google.dev/gemini-api/docs/openai  reasoning_effort → thinking_level 的官方对照（minimal → low）
 */
test('出站思考：调用方的 reasoning_effort → thinkingLevel，不再被「默认关思考」吃掉（2026-12-11 线上事故）', () => {
  // DSH 走 Responses 明确要 high：以前这里不读 reasoning_effort，还给名字不含 pro 的模型强塞 thinkingBudget: 0。
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'high' }), { thinkingLevel: 'HIGH' }, 'generateContent 的 REST 枚举值是大写');
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'HIGH' }), { thinkingLevel: 'HIGH' }, '不分大小写');
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'high' }, gctx({ thinking_budget: 0 })), { thinkingLevel: 'HIGH' }, '调用方说了算，压过渠道默认');
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'medium' }), { thinkingLevel: 'MEDIUM' });
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'low' }), { thinkingLevel: 'LOW' });
});

test('出站思考：xhigh 只给氢和氖，其余降到 high；none / minimal 在关不掉思考的模型上落到 low', () => {
  assert.deepEqual(thinkingOfRequest({ reasoning_effort: 'xhigh' }), { thinkingLevel: 'XHIGH' }, '氢支持 xhigh');
  const on = (model: string, req: object) => thinkingOfRequest(req, { ...gctx(), upstreamModel: model });
  assert.deepEqual(on('gemini-4-neon', { reasoning_effort: 'xhigh' }), { thinkingLevel: 'XHIGH' });
  assert.deepEqual(on('gemini-4-carbon', { reasoning_effort: 'xhigh' }), { thinkingLevel: 'HIGH' }, '碳不支持 xhigh，降一档');
  assert.deepEqual(on('gemini-4-argon', { reasoning_effort: 'xhigh' }), { thinkingLevel: 'HIGH' });
  assert.deepEqual(on('gemini-3.8-flash', { reasoning_effort: 'xhigh' }), { thinkingLevel: 'HIGH' });
  // Gemini 4 关不掉思考、也不认 minimal（发了直接 400）——最低就是 low，Google 自家的对照表也是这么映的。
  for (const m of ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon']) {
    assert.deepEqual(on(m, { reasoning_effort: 'minimal' }), { thinkingLevel: 'LOW' }, m);
    assert.deepEqual(on(m, { reasoning_effort: 'none' }), { thinkingLevel: 'LOW' }, m);
  }
  assert.deepEqual(on('gemini-3.8-flash', { reasoning_effort: 'minimal' }), { thinkingLevel: 'LOW' }, '3.8 Flash 也不认 minimal');
  assert.deepEqual(on('some-future-model', { reasoning_effort: 'medium' }), { thinkingLevel: 'MEDIUM' }, '表外的模型按 low / medium / high 处理');
  assert.deepEqual(on('some-future-model', { reasoning_effort: 'minimal' }), { thinkingLevel: 'LOW' }, '表外也不再用预算 0（那只在已下线的 2.5 上合法）');
});

test('出站思考：调用方没指定时——Gemini 4 交给模型默认且从不发 thinkingBudget；其余渠道 thinking_budget 优先，再没有才发最低档', () => {
  // thinkingBudget 在 Gemini 4 上已废弃（Vertex 端点直接 400），所以渠道里的 thinking_budget 对它们不生效。
  assert.equal(thinkingOfRequest({}), undefined, '氢：不传 = 模型默认');
  assert.equal(thinkingOfRequest({}, gctx({ thinking_budget: -1 })), undefined);
  assert.equal(thinkingOfRequest({}, gctx({ thinking_budget: 2048 })), undefined);
  const on = (model: string, config: object = {}) => thinkingOfRequest({}, { ...gctx(), upstreamModel: model, config });
  assert.equal(on('gemini-4-neon'), undefined);
  // 非 4 系列：渠道显式配置仍然生效。
  assert.deepEqual(on('gemini-3.8-flash', { thinking_budget: -1 }), { thinkingBudget: -1 });
  assert.deepEqual(on('gemini-3.8-flash', { thinking_budget: 2048 }), { thinkingBudget: 2048 });
  // 「默认关」：预算 0 在 Gemini 3 上已废弃、会间歇性 400，改发最低档 LOW。
  assert.deepEqual(on('gemini-3.8-flash'), { thinkingLevel: 'LOW' }, '非 4 系列沿用「默认关」：那是给字幕翻译这类场景定的');
  assert.equal(on('gemini-3.1-pro'), undefined, 'Pro 系列不自动关（预算有下限，塞 0 会被上游 400）');
});

test('往返：原生 Gemini 客户端给的 thinkingLevel（大写或小写），经中枢再发回 Gemini 不变', () => {
  const body = (thinkingConfig: object) => ({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig } });
  for (const given of ['HIGH', 'high']) {
    const chat = geminiToChatRequest(body({ thinkingLevel: given }), 'gemini-4-hydrogen');
    assert.equal(chat.reasoning_effort, 'high', '中枢一律小写（OpenAI 的说法）');
    assert.deepEqual(thinkingOfRequest({ reasoning_effort: chat.reasoning_effort }), { thinkingLevel: 'HIGH' });
  }
});

test('出站响应：带 thought 标记的思考文本 → reasoning_content（非流式和流式），不再被丢掉', () => {
  // 中枢的推理文本统一走 reasoning_content（Anthropic 的 thinking、Responses 的摘要都在这儿），
  // 以前只有 Gemini 把思考部分直接扔了——Responses 客户端因此永远收不到氢的推理过程。
  const r = geminiAdaptor.convertResponse(
    { candidates: [{ content: { parts: [{ text: '先想一下', thought: true }, { text: 'hi' }] }, finishReason: 'STOP' }] },
    gctx(),
  );
  assert.equal(r.body.choices[0].message.content, 'hi');
  assert.equal(r.body.choices[0].message.reasoning_content, '先想一下');
  const plain = geminiAdaptor.convertResponse({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }, gctx());
  assert.equal(plain.body.choices[0].message.reasoning_content, undefined, '没有思考文本就不带这个字段');

  const raw = `data: {"candidates":[{"content":{"parts":[{"text":"先想一下","thought":true}]}}]}\n\n` +
    `data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":3,"thoughtsTokenCount":5}}\n\n`;
  const events = raw.split('\n\n').filter(Boolean).map((d) => ({ data: d.slice(6) }));
  const first = geminiAdaptor.convertStreamEvent(events[0], gctx(), { id: 'c', created: 0, textAcc: '', promptTokens: 0 } as any);
  assert.equal(first.chunks[0].choices[0].delta.reasoning_content, '先想一下');
  assert.equal(first.chunks[0].choices[0].delta.content, undefined);
  const second = geminiAdaptor.convertStreamEvent(events[1], gctx(), { id: 'c', created: 0, textAcc: '', promptTokens: 0 } as any);
  assert.equal(second.chunks[0].choices[0].delta.content, 'hi');
  assert.equal(second.chunks[0].choices[0].delta.reasoning_content, undefined);
});

test('出站请求：客户端明确要了推理摘要才打开 includeThoughts（思考摘要按输出 token 计费，不默认开）', () => {
  const body = (extra: object) => JSON.parse(geminiAdaptor.buildRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...extra } as any, gctx()).body);
  assert.equal(body({ reasoning_effort: 'high' }).generationConfig.thinkingConfig.includeThoughts, undefined, '只要了强度、没要摘要：不开');
  assert.deepEqual(body({ reasoning_effort: 'high', [WANT_REASONING_SUMMARY]: true }).generationConfig.thinkingConfig, { thinkingLevel: 'HIGH', includeThoughts: true });
  assert.deepEqual(body({ [WANT_REASONING_SUMMARY]: true }).generationConfig.thinkingConfig, { includeThoughts: true }, '没指定强度也能只要摘要');
});

test('入站（Responses）：reasoning.summary 明确给了才标记「要推理摘要」；标记不会被展开或序列化带走', () => {
  const want: any = responsesToChatRequest({ model: 'm', input: 'hi', reasoning: { effort: 'high', summary: 'auto' } });
  assert.equal(want[WANT_REASONING_SUMMARY], true);
  assert.equal(responsesToChatRequest({ model: 'm', input: 'hi', reasoning: { effort: 'high' } })[WANT_REASONING_SUMMARY], undefined);
  assert.equal(responsesToChatRequest({ model: 'm', input: 'hi', reasoning: { effort: 'high', summary: null } })[WANT_REASONING_SUMMARY], undefined);
  // 对象展开其实会带上符号键，靠的是出站请求体一律 JSON.stringify（它忽略符号键）——
  // OpenAI 形状的出站是 `{ ...req, model }` 再序列化，这个标记不会变成上游眼里的未知参数。
  assert.equal(JSON.stringify({ ...want }).includes('reasoning_summary'), false);
});

test('给原生 Gemini 客户端：中枢的推理文本编码成 thought 部分，不当正文吐', () => {
  const enc = newGeminiEncoder();
  const c = encodeGeminiChunk(enc, { choices: [{ delta: { content: 'a', reasoning_content: '先想' } }] }, 'm');
  assert.deepEqual(JSON.parse(c.slice(6)).candidates[0].content.parts, [{ text: '先想', thought: true }, { text: 'a' }], '思考在前，正文在后');
  const g = chatResponseToGemini({ choices: [{ message: { role: 'assistant', content: 'hi', reasoning_content: '先想' } }], usage: {} }, 'm');
  assert.deepEqual(g.candidates[0].content.parts, [{ text: '先想', thought: true }, { text: 'hi' }]);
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
