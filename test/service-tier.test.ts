/**
 * service_tier（服务档位）的端到端契约。
 *
 * 需求（2026-12-08）：同一个模型可以按「贵但快」或「慢但便宜」的不同档位调用
 * （OpenAI 的 fast / ultrafast、Gemini 的 flex / priority、Anthropic 的优先容量）。
 * 网关要能做到：
 *   1. 按「渠道 + 模型」配置允许哪些档位；**没配的模型一个档位都不支持**；
 *   2. 调用方指定的档位在清单里就用它的，不在就拒绝（400），不打上游；
 *   3. 调用方没指定时，按配置自动注入默认档位；
 *   4. forced：只用默认档位，调用方指定的必须和它相同；
 *   5. 计费表达式里能用 `service_tier`，取**上游实际报告**的档位（被降级就按降级后的价收）；
 *   6. 各家方言的档位写法不一样，由网关翻译；OpenAI 的 fast / ultrafast 还要带
 *      `OpenAI-Service-Tier` 请求头（官方说明：可选，带了必须和请求体一致）。
 *
 * 用真实的迁移建库（node:sqlite），走完整的 worker；假上游记录实际收到的请求体和请求头。
 *
 * Run: npm run test:service-tier
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index';
import { compileBillingExpr, evaluateRate, validatePriceSpec } from '../src/lib/pricing';
import { decideServiceTier, openAiServiceTierHeader, toUpstreamServiceTier, validateServiceTierConfig } from '../src/relay/service-tier';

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

/**
 * 渠道形状：四家方言各一条；gpt-test 另有一条低优先级的备用渠道（优先级 5），
 * 用来验证「首选渠道拒绝了档位 → 换到备用渠道」和「换渠道后费率按新档位重算」。
 */
function setup() {
  const db = freshDB();
  db.exec(`INSERT INTO users (id, username, password, display_name, role, status, quota, used_quota, request_count, created_time) VALUES (1, 'owner', '', 'Owner', 100, 1, 10000000, 0, 0, 0)`);
  db.exec(`INSERT INTO channels (id, type, key, status, name, weight, priority, base_url, models, model_mapping, system_prompt) VALUES
    (2, 'openai', 'k-oai', 1, 'oai-ch', 1, 10, 'https://openai.test', 'gpt-test', '', ''),
    (3, 'openai', 'k-oai-b', 1, 'oai-backup', 1, 5, 'https://openai-b.test', 'gpt-test', '', ''),
    (4, 'openai-responses', 'k-resp', 1, 'resp-ch', 1, 40, 'https://resp.test', 'resp-model', '', ''),
    (7, 'anthropic', 'k-claude', 1, 'claude-ch', 1, 60, 'https://claude.test', 'claude-haiku-5-5', '', ''),
    (8, 'gemini', 'k-gem', 1, 'gem-ch', 1, 30, 'https://gem.test', 'gemini-3.8-flash', '', '')`);
  db.exec(`INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES
    ('gpt-test', 2, 1, 10, 1),
    ('gpt-test', 3, 1, 5, 1),
    ('resp-model', 4, 1, 40, 1),
    ('claude-haiku-5-5', 7, 1, 60, 1),
    ('gemini-3.8-flash', 8, 1, 30, 1)`);
  db.prepare(
    `INSERT INTO tokens (user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota, unlimited_quota, used_quota, models, channel_acl)
     VALUES (1, ?, 1, 't', 0, 0, -1, 0, 1, 0, '', '')`,
  ).run('a'.repeat(48));
  const env = { DB: asD1(db), CACHE: kvMock(), ASSETS: { fetch: async () => new Response('spa') }, ADMIN_KEY: 'x' } as never;
  return { db, env: env as never };
}

/** 改一条渠道的 config（渠道额外配置）和/或 price_config（按模型的渠道价格覆盖）。 */
function setChannel(db: DatabaseSync, id: number, patch: { config?: unknown; price_config?: unknown }) {
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (patch.config !== undefined) { sets.push('config = ?'); binds.push(JSON.stringify(patch.config)); }
  if (patch.price_config !== undefined) { sets.push('price_config = ?'); binds.push(JSON.stringify(patch.price_config)); }
  db.prepare(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?`).run(...(binds.concat([id]) as any[]));
}

/** 假上游：记录实际发出的请求（url + 请求头 + 解析后的 body）。reply 收到 (body, { url, headers })。 */
function mockUpstream(reply: (body: any, init: { url: string; headers: Record<string, string> }) => Response) {
  const sent: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === 'string' ? input : input.url);
    const body = init?.body ? JSON.parse(init.body) : null;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    sent.push({ url, headers, body });
    return reply(body, { url, headers });
  }) as any;
  return { sent, restore: () => (globalThis.fetch = original) };
}

/** 同步等网关挂在 waitUntil 上的后台任务（落库/结算）跑完再断言。 */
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

const CHAT_ASK = { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] };
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
/** OpenAI chat 非流式响应；served = 上游报告的实际服务档位（不传 = 上游没报告）。 */
const chatReply = (served?: string) => () =>
  json({
    id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'gpt-test',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
    ...(served ? { service_tier: served } : {}),
  });
const responsesReply = (served?: string) => () =>
  json({
    id: 'resp_1', object: 'response', created_at: 0, model: 'resp-model', status: 'completed',
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', index: 0, content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
    ...(served ? { service_tier: served } : {}),
  });
const claudeReply = (served?: string) => () =>
  json({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 100, ...(served ? { service_tier: served } : {}) },
  });
const geminiReply = (servedHeader?: string) => () =>
  json(
    {
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, totalTokenCount: 1100 },
    },
    servedHeader ? { 'x-gemini-service-tier': servedHeader } : {},
  );

const lastConsume = (db: DatabaseSync) =>
  db.prepare('SELECT quota, content, billing_meta FROM logs WHERE type = 2 ORDER BY id DESC LIMIT 1').get() as
    | { quota: number; content: string; billing_meta: string }
    | undefined;

/* ------------------------------------------------------------------ 计费表达式 */

test('计费表达式：service_tier 变量按档位给费率，没有档位时为 null', () => {
  const spec = validatePriceSpec({ in: "service_tier == 'ultrafast' ? 60 : 10", out: 20 });
  assert.ok(spec.ok, spec.ok ? '' : spec.error);
  const compiled = compileBillingExpr(String(spec.spec.in));
  assert.ok(compiled.ok, compiled.ok ? '' : compiled.error);
  const rateAt = (service_tier: string | null) => {
    const r = evaluateRate(compiled.program, { params: { context: 1000, n: 1, service_tier } });
    assert.ok(r.ok, r.ok ? '' : r.error);
    return r.rate;
  };
  assert.equal(rateAt('ultrafast'), 60);
  assert.equal(rateAt('default'), 10);
  assert.equal(rateAt(null), 10, '没走任何档位的请求按标准价');
});

/* ------------------------------------------------------------ 配置：解析与校验 */

test('配置：字符串是「单档位 + 默认」的简写；非法配置在保存时就被拦下', () => {
  const ok = validateServiceTierConfig({
    'gpt-6.1-sol': 'fast',
    'gpt-6-astra': { tiers: ['ultrafast', 'fast'], default: 'ultrafast', force: true },
    'gemini-3.8-flash': { tiers: ['flex', 'priority'] },
  });
  assert.ok(ok.ok, ok.ok ? '' : ok.error);
  assert.deepEqual(ok.rules['gpt-6.1-sol'], { tiers: ['fast'], default: 'fast' });
  assert.deepEqual(ok.rules['gpt-6-astra'], { tiers: ['ultrafast', 'fast'], default: 'ultrafast', force: true });
  assert.deepEqual(ok.rules['gemini-3.8-flash'], { tiers: ['flex', 'priority'] });
  for (const bad of [[], { '': 'fast' }, { m: { tiers: [] } }, { m: { tiers: 'fast' } }, { m: { tiers: ['fast'], default: 'flex' } }, { m: { tiers: ['fast'], force: true } }, { m: 42 }]) {
    const r = validateServiceTierConfig(bad);
    assert.equal(r.ok, false, `应当判非法：${JSON.stringify(bad)}`);
  }
  assert.equal(validateServiceTierConfig(undefined).ok, true, '没配 service_tier 是合法的（= 都不支持）');
});

test('决策：没配的模型不支持任何档位；清单内的放行；默认档位自动注入；forced 只认默认值', () => {
  const rules = { m: { tiers: ['default', 'fast', 'ultrafast'], default: 'fast' } };
  const decide = (r: typeof rules, names: string[], caller?: string) => decideServiceTier(r, names, caller, 'm', 'openai', 'ch');
  const code = (d: ReturnType<typeof decideServiceTier>) => (d.kind === 'refused' ? d.code : d);
  assert.deepEqual(decide({}, ['m']), { kind: 'tier', tier: undefined }, '没配 = 不注入');
  assert.equal(code(decide({}, ['m'], 'flex')), 'service_tier_not_supported', '没配 = 调用方指定了也拒绝');
  assert.deepEqual(decide(rules, ['m']), { kind: 'tier', tier: 'fast' }, '没指定 → 注入默认档位');
  assert.deepEqual(decide(rules, ['m'], 'ultrafast'), { kind: 'tier', tier: 'ultrafast' }, '指定了且在清单里 → 用调用方的');
  assert.equal(decide(rules, ['m'], 'flex').kind, 'refused', '不在清单里 → 拒绝');
  assert.equal(decide(rules, ['other', 'm'], 'fast').kind, 'tier', '按候选模型名依次匹配');
  assert.deepEqual(decide(rules, ['m'], 'priority'), { kind: 'tier', tier: 'priority' }, 'OpenAI 方言里 priority 与 fast 是同一个档位：清单里有 fast 就放行 priority');
  const forced = { m: { tiers: ['ultrafast', 'fast'], default: 'ultrafast', force: true } };
  assert.deepEqual(decide(forced, ['m'], 'ultrafast'), { kind: 'tier', tier: 'ultrafast' }, 'forced：指定的等于默认值 → 放行');
  assert.deepEqual(decide(forced, ['m']), { kind: 'tier', tier: 'ultrafast' }, 'forced：没指定 → 就是默认值');
  assert.equal(code(decide(forced, ['m'], 'fast')), 'service_tier_forced', 'forced：指定的不等于默认值 → 拒绝');
  assert.equal(code(decide(rules, ['m'], 'flex')), 'service_tier_not_supported');
  // Gemini / Anthropic 的 priority 是它们自己的档位，不能和 fast 混为一谈。
  assert.equal(decideServiceTier({ m: { tiers: ['fast'] } }, ['m'], 'priority', 'm', 'gemini', 'ch').kind, 'refused');
});

test('方言映射：各家档位的写法由网关翻译；OpenAI 只有 fast / ultrafast 才带请求头', () => {
  // OpenAI：原样；别家的「标准档」说法换成不带（= 默认档）
  assert.equal(toUpstreamServiceTier('openai', 'ultrafast'), 'ultrafast');
  assert.equal(toUpstreamServiceTier('openai-responses', 'fast'), 'fast');
  assert.equal(toUpstreamServiceTier('openai', 'standard_only'), undefined);
  assert.equal(toUpstreamServiceTier('azure', 'flex'), 'flex');
  // Anthropic：请求里只能写 auto / standard_only
  assert.equal(toUpstreamServiceTier('anthropic', 'fast'), 'auto');
  assert.equal(toUpstreamServiceTier('anthropic', 'priority'), 'auto');
  assert.equal(toUpstreamServiceTier('anthropic', 'ultrafast'), 'auto');
  assert.equal(toUpstreamServiceTier('anthropic', 'default'), 'standard_only');
  assert.equal(toUpstreamServiceTier('anthropic', 'flex'), 'standard_only');
  // Gemini：flex / priority 原样；标准档不传；OpenAI 说法的 fast 对应它的 priority
  assert.equal(toUpstreamServiceTier('gemini', 'flex'), 'flex');
  assert.equal(toUpstreamServiceTier('gemini', 'priority'), 'priority');
  assert.equal(toUpstreamServiceTier('gemini', 'fast'), 'priority');
  assert.equal(toUpstreamServiceTier('gemini', 'default'), undefined);
  assert.equal(toUpstreamServiceTier('gemini', 'standard'), undefined);
  // 请求头（官方：可选值只有 fast / ultrafast，带了必须和请求体一致）
  assert.equal(openAiServiceTierHeader('fast'), 'fast');
  assert.equal(openAiServiceTierHeader('ultrafast'), 'ultrafast');
  assert.equal(openAiServiceTierHeader('priority'), undefined, '旧名 priority 不在头的可选值里，不带');
  assert.equal(openAiServiceTierHeader('flex'), undefined);
});

/* ------------------------------------------------------------ 中继：OpenAI 方言 */

test('chat 入站 → openai 渠道：没指定档位时自动注入默认档位，并带上 OpenAI-Service-Tier 请求头', async () => {
  const { env, db } = setup();
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': { tiers: ['default', 'fast', 'ultrafast'], default: 'fast' } } } });
  const mock = mockUpstream(chatReply('fast'));
  try {
    const { res } = await callAwaited(env, '/v1/chat/completions', CHAT_ASK);
    assert.equal(res.status, 200);
    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].body.service_tier, 'fast', '上游请求体里要有档位');
    assert.equal(mock.sent[0].headers['OpenAI-Service-Tier'], 'fast', 'fast / ultrafast 要带请求头');
    assert.equal(JSON.parse(lastConsume(db)!.billing_meta).service_tier, 'fast', '按上游报告的档位记账');
  } finally { mock.restore(); }
});

test('chat 入站：调用方指定的档位在清单里就用它的（默认档位不生效）', async () => {
  const { env, db } = setup();
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': { tiers: ['fast', 'ultrafast'], default: 'fast' } } } });
  const mock = mockUpstream(chatReply('ultrafast'));
  try {
    const { res } = await callAwaited(env, '/v1/chat/completions', { ...CHAT_ASK, service_tier: 'ultrafast' });
    assert.equal(res.status, 200);
    assert.equal(mock.sent[0].body.service_tier, 'ultrafast');
    assert.equal(mock.sent[0].headers['OpenAI-Service-Tier'], 'ultrafast');
  } finally { mock.restore(); }
});

test('chat 入站：调用方指定的档位不在清单里 → 400 + 错误码，不打上游', async () => {
  const { env, db } = setup();
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': 'fast' } } });
  setChannel(db, 3, { config: { service_tier: { 'gpt-test': 'fast' } } });
  const mock = mockUpstream(chatReply());
  try {
    const { res, text } = await callAwaited(env, '/v1/chat/completions', { ...CHAT_ASK, service_tier: 'flex' });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(text).error.code, 'service_tier_not_supported');
    assert.match(JSON.parse(text).error.message, /service_tier "flex"/);
    assert.equal(mock.sent.length, 0, '不该打上游');
    assert.equal(lastConsume(db), undefined, '不该扣费');
  } finally { mock.restore(); }
});

test('默认不支持：模型没配档位时，指定了就 400，不指定则正常请求且上游收不到档位', async () => {
  const { env } = setup();
  const mock = mockUpstream(chatReply());
  try {
    const refused = await callAwaited(env, '/v1/chat/completions', { ...CHAT_ASK, service_tier: 'flex' });
    assert.equal(refused.res.status, 400);
    assert.equal(JSON.parse(refused.text).error.code, 'service_tier_not_supported');
    assert.equal(mock.sent.length, 0);

    const ok = await callAwaited(env, '/v1/chat/completions', CHAT_ASK);
    assert.equal(ok.res.status, 200);
    assert.ok(!('service_tier' in mock.sent[0].body), '没配档位就不能往上游塞东西');
    assert.equal(mock.sent[0].headers['OpenAI-Service-Tier'], undefined);
  } finally { mock.restore(); }
});

test('forced：指定的档位等于固定值才放行，否则 400', async () => {
  const { env, db } = setup();
  db.exec(`UPDATE abilities SET enabled = 0 WHERE channel_id = 3`);
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': { tiers: ['ultrafast', 'fast'], default: 'ultrafast', force: true } } } });
  const mock = mockUpstream(chatReply('ultrafast'));
  try {
    const same = await callAwaited(env, '/v1/chat/completions', { ...CHAT_ASK, service_tier: 'ultrafast' });
    assert.equal(same.res.status, 200, '指定的就是固定值 → 放行');
    assert.equal(mock.sent[0].body.service_tier, 'ultrafast');

    const other = await callAwaited(env, '/v1/chat/completions', { ...CHAT_ASK, service_tier: 'fast' });
    assert.equal(other.res.status, 400);
    assert.equal(JSON.parse(other.text).error.code, 'service_tier_forced');
    assert.match(JSON.parse(other.text).error.message, /fixed service_tier "ultrafast"/);
    assert.equal(mock.sent.length, 1, '被拒绝的那次不该打上游');
  } finally { mock.restore(); }
});

test('优先级最高的渠道拒绝了档位 → 换到支持它的备用渠道，而不是直接报错', async () => {
  const { env, db } = setup();
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': { tiers: ['ultrafast'], default: 'ultrafast', force: true } } } });
  setChannel(db, 3, { config: { service_tier: { 'gpt-test': { tiers: ['flex', 'default'] } } } });
  const mock = mockUpstream(chatReply());
  try {
    const { res } = await callAwaited(env, '/v1/chat/completions', { ...CHAT_ASK, service_tier: 'flex' });
    assert.equal(res.status, 200);
    assert.equal(mock.sent.length, 1);
    assert.match(mock.sent[0].url, /openai-b\.test/, '应当落到备用渠道');
    assert.equal(mock.sent[0].body.service_tier, 'flex');
  } finally { mock.restore(); }
});

test('Responses 入站（流式）→ openai-responses 渠道：ultrafast 同时带请求体和 OpenAI-Service-Tier 请求头', async () => {
  const { env, db } = setup();
  setChannel(db, 4, { config: { service_tier: { 'resp-model': { tiers: ['fast', 'ultrafast'], default: 'fast' } } } });
  const sse = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', index: 0, content: [{ type: 'output_text', text: 'ok' }] };
  const stream = () =>
    new Response(
      sse('response.created', { response: { id: 'resp_1' } }) +
        sse('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } }) +
        sse('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'ok' }) +
        sse('response.completed', { response: { id: 'resp_1', status: 'completed', service_tier: 'ultrafast', output: [item], usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 } } }) +
        'data: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  const mock = mockUpstream(stream);
  try {
    const { res } = await callAwaited(env, '/v1/responses', { model: 'resp-model', input: 'hi', stream: true, store: false, service_tier: 'ultrafast' });
    assert.equal(res.status, 200);
    assert.equal(mock.sent[0].body.service_tier, 'ultrafast', '请求体里要有档位');
    assert.equal(mock.sent[0].headers['OpenAI-Service-Tier'], 'ultrafast', 'Ultrafast 必须同时带请求头');
    assert.equal(JSON.parse(lastConsume(db)!.billing_meta).service_tier, 'ultrafast', '流式也按上游报告的档位记账');
  } finally { mock.restore(); }
});

test('旧名 priority：请求体原样发、不带请求头；上游回显 priority 时按 fast 归一记账', async () => {
  const { env, db } = setup();
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': { tiers: ['priority'] } } } });
  const mock = mockUpstream(chatReply('priority'));
  try {
    const { res } = await callAwaited(env, '/v1/chat/completions', { ...CHAT_ASK, service_tier: 'priority' });
    assert.equal(res.status, 200);
    assert.equal(mock.sent[0].body.service_tier, 'priority');
    assert.equal(mock.sent[0].headers['OpenAI-Service-Tier'], undefined, '头只接受 fast / ultrafast');
    // OpenAI 官方：priority 与 fast 是同一个档位的两个名字（GPT-5.6 及更早的模型会回显 priority）。
    assert.equal(JSON.parse(lastConsume(db)!.billing_meta).service_tier, 'fast');
  } finally { mock.restore(); }
});

/* ------------------------------------------------------------ 中继：Gemini / Anthropic */

test('Gemini 渠道：flex / priority 写进 generateContent 请求体；标准档不带；实际档位从响应头读', async () => {
  const { env, db } = setup();
  setChannel(db, 8, { config: { service_tier: { 'gemini-3.8-flash': { tiers: ['default', 'flex', 'priority', 'fast'], default: 'flex' } } } });
  const mock = mockUpstream(geminiReply('flex'));
  try {
    const injected = await callAwaited(env, '/v1/chat/completions', { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(injected.res.status, 200);
    assert.match(mock.sent[0].url, /:generateContent/, '必须是 Gemini 原生接口');
    assert.equal(mock.sent[0].body.service_tier, 'flex', '默认档位 flex 注入到请求体顶层');
    assert.equal(JSON.parse(lastConsume(db)!.billing_meta).service_tier, 'flex', '实际档位从 x-gemini-service-tier 响应头读');

    await callAwaited(env, '/v1/chat/completions', { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }], service_tier: 'priority' });
    assert.equal(mock.sent[1].body.service_tier, 'priority');

    await callAwaited(env, '/v1/chat/completions', { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }], service_tier: 'fast' });
    assert.equal(mock.sent[2].body.service_tier, 'priority', 'OpenAI 说法的 fast = Gemini 的 priority');

    await callAwaited(env, '/v1/chat/completions', { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }], service_tier: 'default' });
    assert.ok(!('service_tier' in mock.sent[3].body), 'Gemini 的标准档 = 不传字段');
  } finally { mock.restore(); }
});

test('Anthropic 渠道：档位翻译成 auto / standard_only', async () => {
  const { env, db } = setup();
  setChannel(db, 7, { config: { service_tier: { 'claude-haiku-5-5': { tiers: ['fast', 'default'], default: 'fast' } } } });
  const mock = mockUpstream(claudeReply('standard'));
  const ask = { model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }] };
  try {
    await callAwaited(env, '/v1/chat/completions', ask);
    assert.equal(mock.sent[0].body.service_tier, 'auto', 'fast → auto（有优先容量就用）');
    assert.equal(JSON.parse(lastConsume(db)!.billing_meta).served_service_tier, 'standard', '上游报告的档位来自 usage.service_tier（没排上优先容量）');

    await callAwaited(env, '/v1/chat/completions', { ...ask, service_tier: 'default' });
    assert.equal(mock.sent[1].body.service_tier, 'standard_only');
  } finally { mock.restore(); }
});

/* ---------------------------------------------------------------------- 计费 */

const TIER_PRICE = { 'gpt-test': { in: "service_tier == 'ultrafast' ? 60 : 10", out: 20 } };
/** 1000 输入 + 100 输出，按费率算出的额度（向上取整的美元 × 500000）。 */
const quotaFor = (rateIn: number) => Math.ceil(((1000 * rateIn + 100 * 20) / 1_000_000) * 500_000);

test('计费默认按发出去的档位：HPD 这类上游按请求参数收费，回显 default 却收 fast 的 2 倍', async () => {
  const { env, db } = setup();
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': { tiers: ['default', 'ultrafast'], default: 'ultrafast' } } }, price_config: TIER_PRICE });
  const mock = mockUpstream(chatReply('default'));
  try {
    await callAwaited(env, '/v1/chat/completions', CHAT_ASK);
    const row = lastConsume(db)!;
    assert.equal(row.quota, quotaFor(60), '发出去的是 ultrafast 就按 ultrafast 收，回显的 default 不参与计费');
    const meta = JSON.parse(row.billing_meta);
    assert.equal(meta.service_tier, 'ultrafast');
    assert.equal(meta.requested_service_tier, 'ultrafast');
    assert.equal(meta.served_service_tier, 'default', '上游报告的档位另记一条，审计时看得出「要的 ultrafast、它说给的是 default」');
    assert.match(row.content, /服务档位 ultrafast/);
  } finally { mock.restore(); }
});

test('计费按上游实际服务的档位（渠道显式配 service_tier_billing=served）：请求 ultrafast 被降级成 default，就按标准价收', async () => {
  const { env, db } = setup();
  setChannel(db, 2, {
    config: { service_tier: { 'gpt-test': { tiers: ['default', 'ultrafast'], default: 'ultrafast' } }, service_tier_billing: 'served' },
    price_config: TIER_PRICE,
  });
  const mock = mockUpstream(chatReply('default'));
  try {
    const { res } = await callAwaited(env, '/v1/chat/completions', CHAT_ASK);
    assert.equal(res.status, 200);
    assert.equal(mock.sent[0].body.service_tier, 'ultrafast', '发出去的是 ultrafast');
    const row = lastConsume(db)!;
    assert.equal(row.quota, quotaFor(10), '上游报告 default → 按标准价');
    assert.deepEqual(
      (({ service_tier, requested_service_tier, served_service_tier }) => ({ service_tier, requested_service_tier, served_service_tier }))(JSON.parse(row.billing_meta)),
      { service_tier: 'default', requested_service_tier: 'ultrafast', served_service_tier: undefined },
      '计费依据和发出去的档位都记；报告的档位与计费依据相同就不重复记',
    );
    assert.match(row.content, /服务档位 default/, '用量日志里要看得见档位');
  } finally { mock.restore(); }
});

test('计费：上游真的按 ultrafast 服务 → 按档位价收；上游没报告档位 → 按发出去的档位收', async () => {
  const { env, db } = setup();
  setChannel(db, 2, { config: { service_tier: { 'gpt-test': { tiers: ['default', 'ultrafast'], default: 'ultrafast' } } }, price_config: TIER_PRICE });
  const served = mockUpstream(chatReply('ultrafast'));
  try {
    await callAwaited(env, '/v1/chat/completions', CHAT_ASK);
    assert.equal(lastConsume(db)!.quota, quotaFor(60));
  } finally { served.restore(); }

  const silent = mockUpstream(chatReply());
  try {
    await callAwaited(env, '/v1/chat/completions', CHAT_ASK);
    assert.equal(lastConsume(db)!.quota, quotaFor(60), '上游没报告 → 按发出去的 ultrafast 收');
    assert.equal(JSON.parse(lastConsume(db)!.billing_meta).service_tier, 'ultrafast');
  } finally { silent.restore(); }
});

test('换渠道后费率按新渠道的档位重算：两个渠道模型和价格相同、默认档位不同，不能沿用旧费率', async () => {
  const { env, db } = setup();
  const flexPrice = { 'gpt-test': { in: "service_tier == 'flex' ? 5 : 10", out: 20 } };
  setChannel(db, 2, { price_config: flexPrice });
  setChannel(db, 3, { config: { service_tier: { 'gpt-test': { tiers: ['default', 'flex'], default: 'flex' } } }, price_config: flexPrice });
  const mock = mockUpstream((_body, init) =>
    init.url.includes('openai-b.test') ? chatReply('flex')() : new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 }),
  );
  try {
    const { res } = await callAwaited(env, '/v1/chat/completions', CHAT_ASK);
    assert.equal(res.status, 200);
    assert.match(mock.sent[1].url, /openai-b\.test/, '主渠道 500 后换到备用渠道');
    assert.equal(lastConsume(db)!.quota, quotaFor(5), '备用渠道的默认档位是 flex → 按 flex 价');
  } finally { mock.restore(); }
});

/* ------------------------------------------------------------ 保存渠道时校验 */

test('保存渠道：service_tier 配置非法 → 400 并说明原因；合法 → 保存成功', async () => {
  const { env } = setup();
  const save = (config: unknown) =>
    worker.fetch(
      new Request('https://oneapi.test/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x' },
        body: JSON.stringify({ type: 'openai', name: 'new-ch', key: 'k', base_url: 'https://new.test', models: 'm1', config: JSON.stringify(config) }),
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never,
    );
  const bad = await save({ service_tier: { m1: { tiers: ['fast'], default: 'flex' } } });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as any).message, /service_tier/);
  const badBasis = await save({ service_tier_billing: 'whatever' });
  assert.equal(badBasis.status, 400);
  assert.match(((await badBasis.json()) as any).message, /service_tier_billing/);
  const good = await save({ service_tier: { m1: { tiers: ['fast'], default: 'fast' } }, service_tier_billing: 'served' });
  assert.equal(good.status, 200);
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
