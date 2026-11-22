/**
 * chat 入站 → anthropic 渠道：流式 usage 与零值字段的验收契约。
 *
 * 2026-11-23 报障：
 *   1. `stream_options.include_usage=true` 时，流里没有任何 usage 事件——
 *      Anthropic 把 usage 放在 message_delta，翻译层只交给计费，客户端收不到；
 *   2. 首次写缓存时没有 `cached_tokens: 0`，命中时没有零值的写入字段——
 *      省略零值让调用方分不清「没命中」和「没透传」。
 *
 * Run: npm run test:chat-usage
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

function setup() {
  const db = freshDB();
  db.exec(`INSERT INTO users (id, username, password, display_name, role, status, quota, used_quota, request_count, created_time) VALUES (1, 'owner', '', 'Owner', 100, 1, 10000000, 0, 0, 0)`);
  db.exec(`INSERT INTO channels (id, type, key, status, name, weight, priority, base_url, models) VALUES
    (6, 'anthropic', 'k-anthropic', 1, 'claude-ch', 1, 60, 'https://claude.test', 'claude-haiku-5-5')`);
  db.exec(`INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES ('claude-haiku-5-5', 6, 1, 60, 1)`);
  db.prepare(
    `INSERT INTO tokens (user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota, unlimited_quota, used_quota, models, channel_acl)
     VALUES (1, ?, 1, 't', 0, 0, -1, 0, 1, 0, '', '')`,
  ).run('a'.repeat(48));
  const env = { DB: asD1(db), CACHE: kvMock(), ASSETS: { fetch: async () => new Response('spa') }, ADMIN_KEY: 'x' } as never;
  return { db, env: env as never };
}

function mockUpstream(make: () => Response) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => make()) as any;
  return { restore: () => (globalThis.fetch = original) };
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

const enc = new TextEncoder();
/** 一条最小但完整的 Anthropic SSE 流：文本 + message_delta(带 usage) + message_stop。 */
function anthropicSSE(usage: Record<string, number>) {
  const events = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: 'claude-haiku-5-5', usage: { input_tokens: 11, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ];
  return new Response(new ReadableStream({
    start(c) { for (const e of events) c.enqueue(enc.encode(e)); c.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('流式 + include_usage：必须有 usage-only chunk（choices 为空、带 usage 且缓存字段为 0）', async () => {
  const { env } = setup();
  const mock = mockUpstream(() => anthropicSSE({ output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
  try {
    const res = await call(env, '/v1/chat/completions', {
      model: 'claude-haiku-5-5', max_tokens: 32, stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    const chunks = text.split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'))
      .map((l) => JSON.parse(l.slice(6)));
    const usageChunk = chunks.find((c) => Array.isArray(c.choices) && c.choices.length === 0 && c.usage);
    assert.ok(usageChunk, '必须有一个 choices 为空的 usage 尾块');
    assert.equal(usageChunk.usage.cached_tokens, 0, '零值必须显式返回');
    assert.equal(usageChunk.usage.cache_write_5m_tokens, 0);
    assert.equal(usageChunk.usage.prompt_tokens_details.cached_tokens, 0, '嵌套 details 也要有');
    assert.ok(text.trimEnd().endsWith('data: [DONE]'), 'usage 尾块之后才是 [DONE]');
  } finally { mock.restore(); }
});

test('流式未请求 include_usage：不应凭空多出 usage 尾块', async () => {
  const { env } = setup();
  const mock = mockUpstream(() => anthropicSSE({ output_tokens: 5 }));
  try {
    const res = await call(env, '/v1/chat/completions', {
      model: 'claude-haiku-5-5', max_tokens: 32, stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    const chunks = text.split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]'))
      .map((l) => JSON.parse(l.slice(6)));
    assert.equal(chunks.some((c) => Array.isArray(c.choices) && c.choices.length === 0 && c.usage), false);
  } finally { mock.restore(); }
});

test('非流式：首次写缓存也要有 cached_tokens: 0', async () => {
  const { env } = setup();
  const mock = mockUpstream(() => new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn',
    // 首次写缓存：有 cache_creation，没有 cache_read
    usage: { input_tokens: 11, output_tokens: 5, cache_creation_input_tokens: 1357, cache_read_input_tokens: 0 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const res = await call(env, '/v1/chat/completions', {
      model: 'claude-haiku-5-5', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.status, 200);
    const json: any = await res.json();
    assert.equal(json.usage.cached_tokens, 0, '首次写缓存时 cached_tokens 必须是 0（显式）');
    assert.equal(json.usage.cache_write_5m_tokens, 1357);
    assert.equal(json.usage.prompt_tokens_details.cached_tokens, 0);
    assert.equal(json.usage.prompt_tokens_details.cache_write_tokens, 1357);
  } finally { mock.restore(); }
});

test('非流式：命中缓存时零值写入字段也要显式返回', async () => {
  const { env } = setup();
  const mock = mockUpstream(() => new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn',
    usage: { input_tokens: 11, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 1357 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const res = await call(env, '/v1/chat/completions', {
      model: 'claude-haiku-5-5', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.status, 200);
    const json: any = await res.json();
    assert.equal(json.usage.cached_tokens, 1357);
    assert.equal(json.usage.cache_write_5m_tokens, 0, '命中缓存时写入字段必须显式给 0');
    assert.equal(json.usage.cache_write_1h_tokens, 0);
    assert.equal(json.usage.cache_write_tokens, 0);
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
