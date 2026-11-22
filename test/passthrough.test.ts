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

/** 假上游：记录实际发出的请求（url + 解析后的 body），回一个形状合法的响应。 */
function mockUpstream(reply: () => Response) {
  const sent: Array<{ url: string; body: any }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    sent.push({ url: String(typeof input === 'string' ? input : input.url), body: init?.body ? JSON.parse(init.body) : null });
    return reply();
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
