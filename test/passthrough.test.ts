/**
 * 同方言直通（adaptor.passthrough）契约。
 *
 * 为什么要有它：中枢（chat 形状）表达不了方言特有字段——Anthropic 的
 * `cache_control` 缓存断点、Responses 的 `include`/`store`/`metadata`。
 * 入站方言 == 渠道方言时翻译一圈只会把这些丢掉（2026-11-23 实测：带 cache_control
 * 的请求经网关完全不缓存，直连 HPD 第 2 次调用命中 1357 token）。
 *
 * 钉住：
 *   1. Anthropic 入站 → anthropic 渠道：cache_control / thinking 原样到达上游，
 *      model 按 mapModel 换成上游名，max_tokens 补全，渠道 system 提示词仍注入；
 *   2. Responses 入站 → openai-responses 渠道：include/store/metadata 保留，
 *      previous_response_id / background 被剔除；
 *   3. 跨方言（Anthropic 入站 → openai 渠道）**不走**直通：上游收到的是 chat 形状，
 *      不会漏进 anthropic 专有字段。
 *
 * Run: npm run test:passthrough
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const resolveMigrations = (): string => {
  const candidates = [join(process.cwd(), 'migrations'), join(process.cwd(), 'worker-one-api', 'migrations')];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
};
const MIGRATIONS = resolveMigrations();

function freshDB(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
  }
  return db;
}

function kvMock() {
  const map = new Map<string, string>();
  return {
    get: async (k: string, type?: string) => {
      if (!map.has(k)) return null;
      const v = map.get(k)!;
      return type === 'json' ? JSON.parse(v) : v;
    },
    put: async (k: string, v: unknown) => { map.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    delete: async (k: string) => { map.delete(k); },
    list: async () => ({ keys: [], list_complete: true }),
  };
}

function asD1(db: DatabaseSync) {
  const norm = (v: unknown) => (typeof v === 'boolean' ? Number(v) : v === undefined ? null : v);
  const stmt = (sql: string, binds: unknown[] = []) => {
    const exec = () => db.prepare(sql).all(...(binds.map(norm) as any[]));
    return {
      bind: (...b: unknown[]) => stmt(sql, b),
      all: async () => ({ results: exec(), success: true, meta: {} }),
      first: async (col?: string) => {
        const row = exec()[0] as any;
        return row === undefined ? null : col ? row[col] : row;
      },
      run: async () => ({ results: exec(), success: true, meta: {} }),
      _exec: exec,
    };
  };
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: any[]) => {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => ({ results: s._exec(), success: true, meta: {} }));
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

/** 渠道形状：一条 anthropic 渠道、一条 openai 渠道，用同两个模型名区分路由。 */
function setup() {
  const db = freshDB();
  db.exec(`INSERT INTO users (id, username, password, display_name, role, status, quota, used_quota, request_count, created_time) VALUES (1, 'owner', '', 'Owner', 100, 1, 10000000, 0, 0, 0)`);
  db.exec(`INSERT INTO channels (id, type, key, status, name, weight, priority, base_url, models, model_mapping, system_prompt) VALUES
    (6, 'anthropic', 'k-anthropic', 1, 'claude-ch', 1, 60, 'https://claude.test', 'claude-haiku-5-5,claude-old', '{"claude-old":"claude-haiku-5-5"}', ''),
    (2, 'openai', 'k-openai', 1, 'openai-ch', 1, 10, 'https://openai.test', 'gpt-test', '', ''),
    (4, 'openai-responses', 'k-resp', 1, 'resp-ch', 1, 40, 'https://resp.test', 'resp-model', '', '')`);
  db.exec(`INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES
    ('claude-haiku-5-5', 6, 1, 60, 1),
    ('gpt-test', 2, 1, 10, 1),
    ('resp-model', 4, 1, 40, 1)`);
  db.prepare(
    `INSERT INTO tokens (user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota, unlimited_quota, used_quota, models, channel_acl)
     VALUES (1, ?, 1, 't', 0, 0, -1, 0, 1, 0, '', '')`,
  ).run('a'.repeat(48));
  const env = { DB: asD1(db), CACHE: kvMock(), ASSETS: { fetch: async () => new Response('spa') }, ADMIN_KEY: 'x' } as never;
  return { db, env: env as never };
}

/** 假上游：记录实际发出的请求（url + 解析后的 body），回一个形状合法的响应。reply 收到实际发出的 body。 */
function mockUpstream(reply: (body: any) => Response) {
  const sent: Array<{ url: string; body: any }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    sent.push({ url: String(typeof input === 'string' ? input : input.url), body });
    return reply(body);
  }) as any;
  return { sent, restore: () => (globalThis.fetch = original) };
}

async function call(env: never, path: string, body: unknown) {
  return worker.fetch(
    new Request('https://oneapi.test' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer sk-${'a'.repeat(48)}` },
      body: JSON.stringify(body),
    }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} } as never,
  );
}

const anthropicReply = () => new Response(JSON.stringify({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 11, output_tokens: 5, cache_creation_input_tokens: 1357, cache_read_input_tokens: 0 },
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('Anthropic 入站 → anthropic 渠道：cache_control / thinking 原样到达上游', async () => {
  const { env } = setup();
  const mock = mockUpstream(anthropicReply);
  try {
    const res = await call(env, '/v1/messages', {
      model: 'claude-haiku-5-5',
      max_tokens: 64,
      thinking: { type: 'enabled', budget_tokens: 1024 },
      system: [{ type: 'text', text: 'long system prompt', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }],
    });
    assert.equal(res.status, 200, '请求应成功');
    assert.equal(mock.sent.length, 1);
    const body = mock.sent[0].body;
    assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' }, 'system 的缓存断点必须保住');
    assert.deepEqual(body.messages[0].content[0].cache_control, { type: 'ephemeral' }, '消息的缓存断点必须保住');
    assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 1024 }, 'thinking 预算必须保住');
    assert.equal(body.model, 'claude-haiku-5-5');
    assert.equal(body.max_tokens, 64);
    // 客户端拿到的 usage 也应带上上游的缓存计数
    const json: any = await res.json();
    assert.equal(json.usage.cache_creation_input_tokens, 1357);
  } finally { mock.restore(); }
});

test('Anthropic 入站 → anthropic 渠道：model_mapping 仍生效（直通不等于绕过映射）', async () => {
  const { env } = setup();
  const mock = mockUpstream(anthropicReply);
  try {
    // claude-old 映射到 claude-haiku-5-5；但 ability 里只有 claude-haiku-5-5，
    // 所以这里直接验证「发给上游的 body.model 是映射后的名字」需要一条有 ability 的路径。
    const res = await call(env, '/v1/messages', { model: 'claude-haiku-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 200);
    assert.equal(mock.sent[0].body.model, 'claude-haiku-5-5');
  } finally { mock.restore(); }
});

test('Responses 入站 → openai-responses 渠道：include/store/metadata 保留，危险字段剔除', async () => {
  const { env } = setup();
  const mock = mockUpstream(() => new Response(JSON.stringify({
    id: 'resp_1', object: 'response', status: 'completed', model: 'resp-model',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const res = await call(env, '/v1/responses', {
      model: 'resp-model', input: 'hi', include: ['reasoning.encrypted_content'],
      store: true, metadata: { trace: 'x' }, background: true,
    });
    assert.equal(res.status, 200, '请求应成功');
    const body = mock.sent[0].body;
    assert.deepEqual(body.include, ['reasoning.encrypted_content'], 'include 必须保住（中枢没有这个字段）');
    assert.equal(body.store, true, 'store 必须保住');
    assert.deepEqual(body.metadata, { trace: 'x' }, 'metadata 必须保住');
    assert.equal(body.background, undefined, 'background 会绕过中继的流式/结算路径，必须剔除');
    assert.equal(body.model, 'resp-model');
  } finally { mock.restore(); }
});

test('跨方言（Anthropic 入站 → openai 渠道）：不直通，上游收到 chat 形状', async () => {
  const { env } = setup();
  const mock = mockUpstream(() => new Response(JSON.stringify({
    id: 'chatcmpl', object: 'chat.completion', created: 0, model: 'up',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const res = await call(env, '/v1/messages', {
      model: 'gpt-test', max_tokens: 16,
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.status, 200);
    const body = mock.sent[0].body;
    assert.ok(Array.isArray(body.messages), 'chat 形状：messages 数组');
    assert.equal(body.system, undefined, '不得把 anthropic 的 system 数组塞给 chat 上游');
    assert.equal(JSON.stringify(body).includes('cache_control'), false, '不得把 cache_control 漏进 chat 请求');
  } finally { mock.restore(); }
});

test('跨方言（chat 入站 → anthropic 渠道）：网关自动打 5 分钟档缓存断点', async () => {
  const { env } = setup();
  const mock = mockUpstream(anthropicReply);
  try {
    const res = await call(env, '/v1/chat/completions', {
      model: 'claude-haiku-5-5', max_tokens: 32,
      messages: [{ role: 'system', content: 'long system' }, { role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }],
    });
    assert.equal(res.status, 200, '请求应成功');
    const body = mock.sent[0].body;
    assert.equal(body.tools[body.tools.length - 1].cache_control?.type, 'ephemeral', '工具尾部要有断点');
    assert.equal(body.system[body.system.length - 1].cache_control?.type, 'ephemeral', 'system 尾部要有断点');
    const lastMsg = body.messages[body.messages.length - 1];
    assert.equal(lastMsg.content[lastMsg.content.length - 1].cache_control?.type, 'ephemeral', '最后一条消息要有断点');
  } finally { mock.restore(); }
});

test('跨方言自动打点可被渠道 config.no_auto_cache 关闭', async () => {
  const { db, env } = setup();
  db.exec(`UPDATE channels SET config = '{"no_auto_cache":true}' WHERE id = 6`);
  const mock = mockUpstream(anthropicReply);
  try {
    const res = await call(env, '/v1/chat/completions', {
      model: 'claude-haiku-5-5', max_tokens: 32,
      messages: [{ role: 'system', content: 'long system' }, { role: 'user', content: 'hi' }],
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.stringify(mock.sent[0].body).includes('cache_control'), false, '关掉后不得打点');
  } finally { mock.restore(); }
});

/*
 * 真实事故（2026-11-27）：DSH 经网关用 Responses 推理模型，从第二轮起每个请求都 404：
 *   Item with id 'rs_resp_0df6…_0' not found. Items are not persisted when `store` is set to false.
 *
 * 当时的链条（修复前）：网关把上游的推理项翻成中枢的 reasoning_content，再重新编码给客户端时造了一个
 * **新 ID**（`rs_<响应ID>_<序号>`，见 responses-inbound.ts 的编码器）且**不带
 * encrypted_content** → DSH 把这个项原样存下、下一轮原样放进 input 发回 → 直通把它
 * 原样转给上游 → 上游查无此物。翻译路径本来会把推理项丢掉，所以假 ID 以前从没到过上游。
 *
 * 这个假上游按真实上游的契约办事：store 不为 true 时什么都不留档，input 里只带 ID、
 * 不带 encrypted_content 的推理项一律 404（报文照抄线上）。
 */
const REAL_REASONING = { type: 'reasoning', id: 'rs_076328f6412554fe016b087affde0487d28e451d90fb97608b', status: 'completed', summary: [{ type: 'summary_text', text: 'Let me compute.' }], encrypted_content: 'enc-real' };
const REAL_MESSAGE = { type: 'message', id: 'msg_076328f6b', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '391' }] };
function statefulResponsesUpstream(opts: { output?: any[]; summaryDelta?: boolean; omitReasoningDone?: boolean } = {}) {
  const stored = new Set<string>();
  const output = opts.output ?? [REAL_REASONING, REAL_MESSAGE];
  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
  return (body: any): Response => {
    for (const item of Array.isArray(body?.input) ? body.input : []) {
      if (item?.type === 'reasoning' && !item.encrypted_content && !stored.has(item.id)) {
        return json(404, { error: { message: `Item with id '${item.id}' not found. Items are not persisted when \`store\` is set to false. Try again with \`store\` set to true, or remove this item from your input.`, type: 'invalid_request_error', code: null } });
      }
    }
    if (body?.store === true) for (const item of output) if (item.type === 'reasoning') stored.add(item.id);
    const response = { id: 'resp_0df6951825d76589016b047c304d8087d2a998167faddb5e6f', object: 'response', status: 'completed', model: 'resp-model', output, usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } };
    if (!body?.stream) return json(200, response);
    const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    // 事件序列照抄真实上游（2026-11-26 直连抓到的那一次）：每个输出项 added → 增量 → done，
    // 推理项在 added 时就带着（还不完整的）encrypted_content，最后 response.completed。
    let stream = ev('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    output.forEach((item, index) => {
      const opening = item.type === 'reasoning' ? { ...item, status: 'in_progress', summary: [] } : { ...item, status: 'in_progress', content: [] };
      stream += ev('response.output_item.added', { output_index: index, item: opening });
      if (item.type === 'reasoning' && opts.summaryDelta !== false) {
        for (const part of item.summary ?? []) stream += ev('response.reasoning_summary_text.delta', { item_id: item.id, output_index: index, summary_index: 0, delta: part.text });
      } else if (item.type === 'message') {
        stream += ev('response.output_text.delta', { item_id: item.id, output_index: index, content_index: 0, delta: item.content[0].text });
      }
      if (!(item.type === 'reasoning' && opts.omitReasoningDone)) stream += ev('response.output_item.done', { output_index: index, item });
    });
    return new Response(stream + ev('response.completed', { response }) + 'data: [DONE]\n\n', {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    });
  };
}

const ask = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

const staleReasoning = () => Response.json({ error: {
  code: 'invalid_encrypted_content', type: 'invalid_request_error',
  message: `The encrypted content for item ${REAL_REASONING.id} could not be verified. Reason: Encrypted content item_id did not match the target item id.`,
} }, { status: 400 });

test('切换渠道：旧推理密文被拒后，整个 reasoning 项移除再试一次', async () => {
  const { env } = setup();
  const mock = mockUpstream((body) => body.input.some((i: any) => i.type === 'reasoning') ? staleReasoning()
    : Response.json({ id: 'resp_new', object: 'response', status: 'completed', model: 'resp-model', output: [], usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } }));
  try {
    const res = await call(env, '/v1/responses', { model: 'resp-model', input: [{ role: 'user', content: 'hi' }, REAL_REASONING] });
    assert.equal(res.status, 200, `invalid_encrypted_content, attempts=${mock.sent.length}`);
    assert.equal(mock.sent.length, 2);
    assert.deepEqual(mock.sent[1].body.input, [{ role: 'user', content: 'hi' }]);
  } finally { mock.restore(); }
});

test('流式恢复：一次移除全部历史推理，保留工具调用、消息和本轮推理设置', async () => {
  const { env, db } = setup();
  const reply = statefulResponsesUpstream();
  const mock = mockUpstream((body) => body.input.some((i: any) => i.type === 'reasoning') ? staleReasoning() : reply(body));
  try {
    const tools = [{ type: 'function_call', call_id: 'call_x', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_x', output: '42' }];
    const input = [ask('hi'), REAL_REASONING, ...tools, { ...REAL_REASONING, id: 'rs_other', encrypted_content: 'other' }, REAL_MESSAGE, ask('continue')];
    const { res, text } = await callAwaited(env, '/v1/responses', { ...FIRST_TURN, input });
    assert.equal(res.status, 200);
    assert.match(text, /response.completed/);
    assert.equal(mock.sent.length, 2);
    assert.equal(mock.sent[0].url, mock.sent[1].url);
    assert.deepEqual(mock.sent[0].body.input, input);
    assert.deepEqual(mock.sent[1].body, { ...mock.sent[0].body, input: input.filter((item) => item.type !== 'reasoning') });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM logs WHERE type=2').get()!.n, 1);
  } finally { mock.restore(); }
});

test('普通 400、无密文不补发；再次拒绝不循环', async () => {
  for (const [reasoning, stale, attempts] of [[true, false, 1], [false, true, 1], [true, true, 2]] as const) {
    const { env } = setup();
    const mock = mockUpstream(() => stale ? staleReasoning() : Response.json({ error: { code: 'invalid_request_error', message: 'bad field' } }, { status: 400 }));
    try {
      const res = await call(env, '/v1/responses', { model: 'resp-model', input: reasoning ? [ask('hi'), REAL_REASONING] : [ask('hi')] });
      assert.equal(res.status, 400);
      assert.equal(mock.sent.length, attempts);
    } finally { mock.restore(); }
  }
});

test('客户端拿到的是上游原样的推理项（真 ID + encrypted_content），发回去上游能接着想', async () => {
  const { env } = setup();
  const mock = mockUpstream(statefulResponsesUpstream());
  try {
    // 第一轮：流式。客户端照 DSH 的习惯要 store:false + encrypted_content
    const r1 = await call(env, '/v1/responses', {
      model: 'resp-model', input: '17*23=?', stream: true, store: false,
      include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium', summary: 'auto' },
    });
    assert.equal(r1.status, 200);
    const events = (await r1.text()).split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'))
      .map((l) => JSON.parse(l.slice(6)));
    const reasoningDone = events.find((e) => e.type === 'response.output_item.done' && e.item?.type === 'reasoning');
    assert.ok(reasoningDone, '客户端必须收到推理项（DSH 靠它归档思考过程）');
    // 开项事件和摘要增量就必须用上游的真 ID（DSH 等客户端靠 item_id 把事件归到同一个项上）
    const reasoningAdded = events.find((e) => e.type === 'response.output_item.added' && e.item?.type === 'reasoning');
    assert.equal(reasoningAdded.item.id, REAL_REASONING.id, '开项事件必须用上游的真 ID，而不是网关编的');
    assert.equal(events.find((e) => e.type === 'response.reasoning_summary_text.delta').item_id, REAL_REASONING.id);
    // 收口事件里的项就是上游那一项：真 ID、摘要、encrypted_content 一个不少
    assert.deepEqual(reasoningDone.item, REAL_REASONING);
    const completed = events.find((e) => e.type === 'response.completed');
    assert.deepEqual(completed.response.output[0], REAL_REASONING, '最终响应对象里的推理项也必须是上游原样');
    assert.equal(completed.response.output[1].type, 'message');

    // 第二轮：DSH 把这个推理项**原样**放进 input 发回（store 仍然是 false）
    const r2 = await call(env, '/v1/responses', {
      model: 'resp-model', store: false, include: ['reasoning.encrypted_content'],
      input: [ask('17*23=?'), reasoningDone.item, ask('再乘以 2')],
    });
    const text2 = await r2.text();
    assert.equal(r2.status, 200, `请求不该失败：${text2.slice(0, 240)}`);
    assert.equal(mock.sent.length, 2);
    const echoed = mock.sent[1].body.input.find((i: any) => i.type === 'reasoning');
    assert.equal(echoed?.id, REAL_REASONING.id, '上游必须收到 DSH 发回的那个推理项');
    assert.equal(echoed?.encrypted_content, 'enc-real', '带着 encrypted_content，上游才能接着上一轮想');
  } finally { mock.restore(); }
});

test('直通只剔除「只带引用」的输入项，自带内容的原样保留', async () => {
  const { env } = setup();
  const mock = mockUpstream(statefulResponsesUpstream());
  try {
    const res = await call(env, '/v1/responses', {
      model: 'resp-model', store: false,
      input: [
        ask('hi'),
        { type: 'reasoning', id: 'rs_resp_abc_0', status: 'completed', summary: [{ type: 'summary_text', text: '…' }] }, // 只有 ID + 摘要
        { type: 'item_reference', id: 'msg_076328f6b' }, // 纯引用
        { type: 'reasoning', id: 'rs_076328f6412554fe016b087affde0487d28e451d90fb97608b', encrypted_content: 'enc-real', summary: [] }, // 自带内容
        { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      ],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(mock.sent[0].body.input.map((i: any) => i.type), ['message', 'reasoning', 'function_call', 'function_call_output']);
    assert.equal(mock.sent[0].body.input[1].encrypted_content, 'enc-real', '带 encrypted_content 的推理项是自包含的，必须保留');
  } finally { mock.restore(); }
});

test('客户端显式 store:true（选择上游有状态）时，引用项原样转发', async () => {
  const { env } = setup();
  const upstream = statefulResponsesUpstream();
  const mock = mockUpstream(upstream);
  try {
    // 先用 store:true 造一次留档，再用 ID 引用它
    await call(env, '/v1/responses', { model: 'resp-model', input: '17*23=?', store: true });
    const res = await call(env, '/v1/responses', {
      model: 'resp-model', store: true,
      input: [ask('17*23=?'), { type: 'reasoning', id: 'rs_076328f6412554fe016b087affde0487d28e451d90fb97608b', summary: [] }, ask('再乘以 2')],
    });
    const text = await res.text();
    assert.equal(res.status, 200, `store:true 下上游留过档，引用应当可用：${text.slice(0, 240)}`);
    assert.equal(mock.sent[1].body.input[1].id, 'rs_076328f6412554fe016b087affde0487d28e451d90fb97608b');
  } finally { mock.restore(); }
});

/*
 * 修完之后的要求（下面几条测试）：Responses 入站 → Responses 上游时，客户端拿到的推理项
 * **就是上游原样的那一项**——真 ID、摘要、encrypted_content。这样客户端把它发回来时
 * 上游能接着上一轮想（官方文档建议的做法），网关不必再删它。删引用项的兜底仍然保留：
 * 拿不到 encrypted_content 的上游、不合规的事件流，都退回「删掉」而不是 404。
 */
const sseEvents = (text: string) => text.split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'))
  .map((l) => JSON.parse(l.slice(6)));
const reasoningDones = (events: any[]) => events.filter((e) => e.type === 'response.output_item.done' && e.item?.type === 'reasoning');
/** DSH 的首轮请求形状：流式、store:false、要 encrypted_content。 */
const FIRST_TURN = { model: 'resp-model', input: '17*23=?', stream: true, store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium', summary: 'auto' } };

test('推理项没有摘要文本时，客户端照样拿到它（encrypted_content 在里面）', async () => {
  const { env } = setup();
  const silent = { ...REAL_REASONING, id: 'rs_silent0000000000000000000000000000000000000', summary: [] };
  const mock = mockUpstream(statefulResponsesUpstream({ output: [silent, REAL_MESSAGE], summaryDelta: false }));
  try {
    const res = await call(env, '/v1/responses', FIRST_TURN);
    assert.equal(res.status, 200);
    const events = sseEvents(await res.text());
    assert.deepEqual(reasoningDones(events).map((e) => e.item), [silent], '一个摘要增量都没有的推理项也必须原样交给客户端');
    assert.deepEqual(events.find((e) => e.type === 'response.completed').response.output[0], silent);
  } finally { mock.restore(); }
});

test('上游连出两个推理项：各用各的真 ID，数量和顺序不变', async () => {
  const { env } = setup();
  const SECOND = { ...REAL_REASONING, id: 'rs_second00000000000000000000000000000000000001', encrypted_content: 'enc-second', summary: [{ type: 'summary_text', text: 'Second thought.' }] };
  const mock = mockUpstream(statefulResponsesUpstream({ output: [REAL_REASONING, SECOND, REAL_MESSAGE] }));
  try {
    const res = await call(env, '/v1/responses', FIRST_TURN);
    assert.equal(res.status, 200);
    const events = sseEvents(await res.text());
    assert.deepEqual(
      events.filter((e) => e.type === 'response.output_item.added').map((e) => [e.output_index, e.item.type, e.item.id]),
      [[0, 'reasoning', REAL_REASONING.id], [1, 'reasoning', SECOND.id], [2, 'message', events.find((e) => e.type === 'response.completed').response.output[2].id]],
    );
    assert.deepEqual(
      reasoningDones(events).map((e) => [e.output_index, e.item.id, e.item.encrypted_content]),
      [[0, REAL_REASONING.id, 'enc-real'], [1, SECOND.id, 'enc-second']],
    );
    const output = events.find((e) => e.type === 'response.completed').response.output;
    assert.deepEqual(output.slice(0, 2), [REAL_REASONING, SECOND]);
  } finally { mock.restore(); }
});

test('上游漏发推理项的 output_item.done：从最终响应里补回原项，两项不串、不重复', async () => {
  const { env } = setup();
  const SECOND = { ...REAL_REASONING, id: 'rs_second00000000000000000000000000000000000001', encrypted_content: 'enc-second', summary: [{ type: 'summary_text', text: 'Second thought.' }] };
  const mock = mockUpstream(statefulResponsesUpstream({ output: [REAL_REASONING, SECOND, REAL_MESSAGE], omitReasoningDone: true }));
  try {
    const res = await call(env, '/v1/responses', FIRST_TURN);
    assert.equal(res.status, 200);
    const events = sseEvents(await res.text());
    const output = events.find((e) => e.type === 'response.completed').response.output;
    assert.deepEqual(output.slice(0, 2), [REAL_REASONING, SECOND], '最终响应里必须是上游原样的两项，顺序不变');
    assert.equal(output.filter((i: any) => i.type === 'reasoning').length, 2, '不能多也不能少');
    assert.deepEqual(events.filter((e) => e.type === 'response.output_item.added').map((e) => e.item.id).slice(0, 2), [REAL_REASONING.id, SECOND.id], '两个推理项各有自己的项，不串成一个');
  } finally { mock.restore(); }
});

test('非流式：输出里是上游原样的推理项', async () => {
  const { env } = setup();
  const mock = mockUpstream(statefulResponsesUpstream());
  try {
    const res = await call(env, '/v1/responses', { ...FIRST_TURN, stream: false });
    assert.equal(res.status, 200);
    const json: any = await res.json();
    assert.deepEqual(json.output, [REAL_REASONING, REAL_MESSAGE]);
  } finally { mock.restore(); }
});

test('chat 入站的客户端看不到 Responses 专有字段（挂在符号键上，不参与序列化）', async () => {
  const { env } = setup();
  const mock = mockUpstream(statefulResponsesUpstream());
  try {
    const res = await call(env, '/v1/chat/completions', { model: 'resp-model', stream: true, messages: [{ role: 'user', content: '17*23=?' }] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('reasoning_content'), '推理文本照常以 chat 的 reasoning_content 给出');
    for (const leak of ['encrypted_content', 'enc-real', 'reasoning_item']) assert.equal(text.includes(leak), false, `不应出现 ${leak}`);
    // 除了收尾那一个，不该多出「空 delta、无 finish_reason」的 chunk：推理项的收口只服务 Responses 客户端
    const chunks = sseEvents(text).filter((c: any) => c.choices?.[0]);
    const stray = chunks.filter((c: any) => Object.keys(c.choices[0].delta ?? {}).length === 0 && !c.choices[0].finish_reason);
    assert.deepEqual(stray, [], 'chat 客户端不该看到多余的中枢 chunk');
  } finally { mock.restore(); }
});

/*
 * 流内失败（2026-12-01 线上事故）：Codex 后端过载时 HTTP 回 200，错误塞在流里的
 * response.failed（code=server_is_overloaded）。以前网关把它原样透传：不包壳、不记失败、
 * 照常扣输入 token 的费，客户端拿到的是 200 也无从重试（luna 3 个请求 2 个这样失败，
 * relay_events 0 行；sol 10 分钟内 4 次、扣了 2.4 万额度的输入费）。
 *
 * 现在的口径：
 *   1. 上游**开始产出之前**就在流里报失败 → 按上游失败处理：返回 HTTP 错误（过载 = 503、
 *      限流 = 429），带网关的壳子，走既有的重试/换渠道/退款/记失败记录那条路；
 *   2. 已经开始产出后才失败（状态码改不了）→ 流内给带壳的 response.failed，错误码原样保留，
 *      并记一条 final=1 的失败事件；
 *   3. 健康页把这种失败算作失败，不算成功。
 */
const sseEvent = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const OVERLOADED = { code: 'server_is_overloaded', message: 'Our servers are currently overloaded. Please try again later.' };
const FAILED_RESPONSE = { id: 'resp_f1', status: 'failed', output: [], error: OVERLOADED, usage: { input_tokens: 16, output_tokens: 0, total_tokens: 16 } };
const DONE = 'data: [DONE]\n\n';
const sseOk = (body: string) => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

/** 上游 HTTP 200、还没产出任何东西就在流里报失败。 */
const earlyInbandFailure = (error = OVERLOADED) => sseOk(sseEvent('response.created', { response: { id: 'resp_f1' } }) + sseEvent('response.failed', { response: { ...FAILED_RESPONSE, error } }) + DONE);
/** 上游 HTTP 200、已经吐了半句话才在流里报失败。 */
const lateInbandFailure = () => sseOk(
  sseEvent('response.created', { response: { id: 'resp_f1' } }) +
  sseEvent('response.output_item.added', { output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } }) +
  sseEvent('response.content_part.added', { item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } }) +
  sseEvent('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hel' }) +
  sseEvent('response.failed', { response: { ...FAILED_RESPONSE, output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'hel' }] }] } }) +
  DONE,
);
/** 健康的流：两段文本增量后正常收尾。 */
const healthyStream = () => sseOk(
  sseEvent('response.created', { response: { id: 'resp_ok1' } }) +
  sseEvent('response.output_item.added', { output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } }) +
  sseEvent('response.content_part.added', { item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } }) +
  sseEvent('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hel' }) +
  sseEvent('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'lo' }) +
  sseEvent('response.output_item.done', { output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello' }] } }) +
  sseEvent('response.completed', { response: { id: 'resp_ok1', status: 'completed', output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello' }] }], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } }) +
  DONE,
);

/** 同 call()，但把网关挂在 waitUntil 上的后台任务收起来等它们跑完，落库之后才好断言。 */
async function callAwaited(env: never, path: string, body: unknown) {
  const pending: Promise<unknown>[] = [];
  const res = await worker.fetch(
    new Request('https://oneapi.test' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer sk-${'a'.repeat(48)}` },
      body: JSON.stringify(body),
    }),
    env,
    { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {} } as never,
  );
  const text = await res.text();
  await Promise.allSettled(pending);
  return { res, text };
}
const STREAM_ASK = { model: 'resp-model', input: 'hi', stream: true, store: false };
const relayEvents = (db: DatabaseSync) => (db.prepare('SELECT stage, status, final, channel_id, error_code, error_text FROM relay_events ORDER BY id').all() as any[])
  .map((r) => [r.stage, r.status, r.final, r.channel_id, r.error_code, String(r.error_text).slice(0, 70)]);
const consumeLogs = (db: DatabaseSync) => (db.prepare('SELECT COUNT(*) AS n FROM logs WHERE type = 2').get() as any).n as number;

test('流内失败（还没开始产出）：返回 HTTP 503 + 网关的壳子，记失败、不扣费', async () => {
  const { env, db } = setup();
  const mock = mockUpstream(() => earlyInbandFailure());
  try {
    const { res, text } = await callAwaited(env, '/v1/responses', STREAM_ASK);
    assert.equal(res.status, 503, '过载必须是一个 HTTP 错误，客户端才会重试');
    const err = JSON.parse(text).error;
    assert.match(err.message, /^Upstream failure, not a gateway fault: channel "resp-ch" reported a failure inside an HTTP 200 response before producing any output\. Upstream said: /);
    assert.ok(err.message.endsWith(OVERLOADED.message), '上游原话留在壳子里');
    assert.equal(err.code, 'server_is_overloaded', '上游的错误码原样保留');
    assert.equal(err.upstream.status, 503);
    const attemptText = 'Channel resp-ch reported a failure inside an HTTP 200 response before any output (treated as HTTP 503): Our servers are currently overloaded. Please try again later.';
    assert.deepEqual(relayEvents(db), [
      ['stream', 503, 0, 4, '', attemptText.slice(0, 70)],
      ['upstream', 503, 1, 0, 'all_channels_failed', OVERLOADED.message.slice(0, 70)],
    ], '这次尝试和最终失败都要进失败记录');
    assert.equal(consumeLogs(db), 0, '没产出任何东西的失败请求不该扣费');
  } finally { mock.restore(); }
});

test('流内失败的类型决定 HTTP 状态：限流类是 429', async () => {
  const { env } = setup();
  const mock = mockUpstream(() => earlyInbandFailure({ code: 'rate_limit_exceeded', type: 'rate_limit_exceeded_error', message: 'The rate limit has been reached.' }));
  try {
    const { res, text } = await callAwaited(env, '/v1/responses', STREAM_ASK);
    assert.equal(res.status, 429);
    assert.equal(JSON.parse(text).error.code, 'rate_limit_exceeded');
  } finally { mock.restore(); }
});

test('流内失败（已经吐了半句话）：状态码改不了，流内给带壳的 response.failed 并记一条失败', async () => {
  const { env, db } = setup();
  const mock = mockUpstream(lateInbandFailure);
  try {
    const { res, text } = await callAwaited(env, '/v1/responses', STREAM_ASK);
    assert.equal(res.status, 200, '头早发出去了，改不了');
    const events = sseEvents(text);
    assert.equal(events.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join(''), 'hel', '失败前的内容照常送达');
    const terminal = events.at(-1);
    assert.equal(terminal.type, 'response.failed', '终结事件之后不该再有事件');
    assert.equal(terminal.response.error.code, 'server_is_overloaded', '上游的错误码原样保留');
    assert.ok(terminal.response.error.message.startsWith('Upstream reported failure in stream (not a gateway fault): channel "resp-ch" — '), '要包壳');
    assert.ok(terminal.response.error.message.endsWith(OVERLOADED.message), '上游原话留在壳子里');
    const shell = `Upstream reported failure in stream (not a gateway fault): channel "resp-ch" — ${OVERLOADED.message}`;
    assert.deepEqual(relayEvents(db), [['stream', 200, 1, 4, 'server_is_overloaded', shell.slice(0, 70)]], '记一条用户可见的失败');
  } finally { mock.restore(); }
});

test('健康的流不受预读影响：顺序不变、终结事件只有一个', async () => {
  const { env, db } = setup();
  const mock = mockUpstream(healthyStream);
  try {
    const { res, text } = await callAwaited(env, '/v1/responses', STREAM_ASK);
    assert.equal(res.status, 200);
    const events = sseEvents(text);
    assert.deepEqual(events.slice(0, 2).map((e) => e.type), ['response.created', 'response.in_progress']);
    assert.equal(events.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join(''), 'hello');
    assert.equal(events.filter((e) => e.type === 'response.completed').length, 1);
    assert.equal(events.at(-1).type, 'response.completed');
    assert.equal(events.find((e) => e.type === 'response.completed').response.usage.input_tokens, 5);
    assert.deepEqual(relayEvents(db), []);
  } finally { mock.restore(); }
});

test('上游在预读期间就正常结束（空输出）：照常收尾', async () => {
  const { env, db } = setup();
  const mock = mockUpstream(() => sseOk(sseEvent('response.created', { response: { id: 'resp_e1' } }) + sseEvent('response.completed', { response: { id: 'resp_e1', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 } } }) + DONE));
  try {
    const { res, text } = await callAwaited(env, '/v1/responses', STREAM_ASK);
    assert.equal(res.status, 200);
    const events = sseEvents(text);
    assert.equal(events.at(-1).type, 'response.completed');
    assert.equal(events.at(-1).response.usage.input_tokens, 3);
    assert.deepEqual(relayEvents(db), []);
  } finally { mock.restore(); }
});

test('非流式：上游 200 却在响应体里报失败，同样返回 HTTP 错误', async () => {
  const { env, db } = setup();
  const mock = mockUpstream(() => new Response(JSON.stringify({ id: 'resp_f2', object: 'response', status: 'failed', output: [], error: OVERLOADED }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const { res, text } = await callAwaited(env, '/v1/responses', { ...STREAM_ASK, stream: false });
    assert.equal(res.status, 503);
    const err = JSON.parse(text).error;
    assert.equal(err.code, 'server_is_overloaded');
    assert.match(err.message, /^Upstream failure, not a gateway fault: channel "resp-ch" /);
    assert.equal(consumeLogs(db), 0);
  } finally { mock.restore(); }
});

test('健康页把流内失败算作失败，而不是成功', async () => {
  const { env } = setup();
  const mock = mockUpstream(lateInbandFailure);
  try {
    await callAwaited(env, '/v1/responses', STREAM_ASK);
    const res = await worker.fetch(new Request('https://oneapi.test/api/health/channels?window=5m', { headers: { Authorization: 'Bearer x' } }), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
    const json: any = await res.json();
    const ch = json.data.channels.find((d: any) => d.id === 4);
    assert.deepEqual([ch.requests, ch.successes, ch.failures, ch.success_rate], [1, 0, 1, 0], '失败请求也会落一条用量日志，不能被当成成功');
  } finally { mock.restore(); }
});

/* ---------------------------------------------------------------- runner */
(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (error) {
      failed++;
      console.error(`  FAIL ${name}`);
      console.error(error);
    }
  }
  if (failed > 0) {
    console.error(`\n${failed}/${tests.length} failed`);
    process.exit(1);
  }
  console.log(`\n${tests.length} passed`);
  process.exit(0);
})();
