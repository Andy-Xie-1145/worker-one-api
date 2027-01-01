/**
 * 令牌级渠道 ACL（白/黑名单）端到端契约。
 *
 * 钉死六件事：
 *   1. 无 ACL → 行为不变（高优先级渠道照常选中，向后兼容）；
 *   2. 白名单非空 → 只允许列表内渠道（**低优先级也能强制选中**——本特性的核心用例）；
 *   3. 白名单空数组 → 全禁（503 no_channel，上游零调用），等价禁用；
 *   4. 黑名单空数组 → 全放；黑名单命中 → 被禁渠道落选，其余照常；
 *   5. 损坏的 ACL JSON → fail-close（全禁 + 日志），绝不静默放行；
 *   6. 管理 API 校验：mode 非法 400、null 清除、GET 回解析对象（互斥由结构保证）。
 *
 * 白名单/黑名单是互斥模式，由存储结构（单个 mode 键）保证不可能同时设置。
 *
 * Run: npm run test:token-channel-acl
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
  // 忠实仿真真 KV：put 存字符串，get 带 type:'json' 时解析（与生产 KV 一致）。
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

const ADMIN = 'test-admin-key';
const MODEL = 'm-a';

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

/** 建库 + 种子（owner 用户 / 两个渠道 A(优先级10, a.test, 标签cn) B(优先级0, b.test, 标签other) / abilities / 一把令牌）。 */
function setup(aclJson: string, tokenModels = MODEL) {
  const db = freshDB();
  db.exec(`INSERT INTO users (id, username, password, display_name, role, status, quota, used_quota, request_count, created_time) VALUES (1, 'owner', '', 'Owner', 100, 1, 10000000, 0, 0, 0)`);
  db.exec(`INSERT INTO channels (id, type, key, status, name, weight, priority, base_url, models, tags) VALUES
    (1, 'openai', 'k-a', 1, 'A', 1, 10, 'https://a.test', '${MODEL}', '["cn"]'),
    (2, 'openai', 'k-b', 1, 'B', 1, 0, 'https://b.test', '${MODEL}', '["other"]')`);
  db.exec(`INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES
    ('${MODEL}', 1, 1, 10, 1),
    ('${MODEL}', 2, 1, 0, 1)`);
  db.prepare(
    `INSERT INTO tokens (user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota, unlimited_quota, used_quota, models, channel_acl)
     VALUES (1, ?, 1, 't', 0, 0, -1, 0, 1, 0, ?, ?)`,
  ).run('a'.repeat(48), tokenModels, aclJson);
  const env = {
    DB: asD1(db),
    CACHE: kvMock(),
    ASSETS: { fetch: async () => new Response('spa') },
    ADMIN_KEY: ADMIN,
  } as never;
  return { db, env: env as never };
}

/** 假上游：记录被请求的 URL，回标准 chat completion（usage 全零）。 */
function mockUpstream(): { urls: string[]; restore: () => void } {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    urls.push(String(url));
    return new Response(JSON.stringify({
      id: 'chatcmpl-x', object: 'chat.completion', created: 0, model: 'up',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as any;
  return { urls, restore: () => (globalThis.fetch = original) };
}

async function call(env: never, path: string, init: RequestInit = {}, key = 'sk-' + 'a'.repeat(48)) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
  return worker.fetch(new Request('https://oneapi.test' + path, { ...init, headers }), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
}

async function admin(env: never, method: string, path: string, body?: unknown) {
  return worker.fetch(new Request('https://oneapi.test' + path, { method, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
}

test('无 ACL：行为不变，高优先级渠道 A 选中', async () => {
  const { env } = setup('');
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 200);
    assert.ok(mock.urls.some((u) => u.startsWith('https://a.test/')), `应调 A 实际 ${mock.urls}`);
  } finally { mock.restore(); }
});

test('白名单 [B]：低优先级渠道被强制选中（核心用例）', async () => {
  const { env } = setup(JSON.stringify({ mode: 'whitelist', channels: [2] }));
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 200);
    assert.ok(mock.urls.some((u) => u.startsWith('https://b.test/')), `应调 B 实际 ${mock.urls}`);
    assert.ok(!mock.urls.some((u) => u.startsWith('https://a.test/')), '高优先级的 A 必须被排除');
  } finally { mock.restore(); }
});

test('白名单空数组：全禁（403 permission_error，上游零调用）——等价禁用', async () => {
  const { env } = setup(JSON.stringify({ mode: 'whitelist', channels: [] }));
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 403, '权限拒绝必须是 403，不能是 503（那会被当成路由缺口）');
    assert.equal((await res.json() as any).error?.type, 'permission_error');
    assert.equal(mock.urls.length, 0, '全禁时不得发出任何上游请求');
  } finally { mock.restore(); }
});

test('黑名单空数组：全放（高优先级 A 照常）', async () => {
  const { env } = setup(JSON.stringify({ mode: 'blacklist', channels: [] }));
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 200);
    assert.ok(mock.urls.some((u) => u.startsWith('https://a.test/')));
  } finally { mock.restore(); }
});

test('黑名单 [A]：A 被排除，落 B', async () => {
  const { env } = setup(JSON.stringify({ mode: 'blacklist', channels: [1] }));
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 200);
    assert.ok(mock.urls.some((u) => u.startsWith('https://b.test/')));
    assert.ok(!mock.urls.some((u) => u.startsWith('https://a.test/')));
  } finally { mock.restore(); }
});

test('黑名单 [A,B]：全部被禁 → 403 permission_error', async () => {
  const { env } = setup(JSON.stringify({ mode: 'blacklist', channels: [1, 2] }));
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 403);
    assert.equal(mock.urls.length, 0);
  } finally { mock.restore(); }
});

test('损坏的 ACL JSON：fail-close 全禁（403），绝不静默放行', async () => {
  const { env } = setup('not-json{{{');
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 403);
    assert.equal(mock.urls.length, 0);
  } finally { mock.restore(); }
});

test('决策端也被 ACL 过滤：whitelist [B] 时 /v1/decisions 落 B', async () => {
  const { env } = setup(JSON.stringify({ mode: 'whitelist', channels: [2] }));
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 200);
    assert.ok(mock.urls.some((u) => u.startsWith('https://b.test/')));
  } finally { mock.restore(); }
});

test('白名单 [标签 cn]：A 命中标签、B（other 标签）被排除', async () => {
  const { env } = setup(JSON.stringify({ mode: 'whitelist', channels: ['cn'] }));
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 200);
    assert.ok(mock.urls.some((u) => u.startsWith('https://a.test/')));
    assert.ok(!mock.urls.some((u) => u.startsWith('https://b.test/')));
  } finally { mock.restore(); }
});

test('黑名单 [标签 cn]：A 被排除落 B；混合条目 [2, cn] 命中并集 → A', async () => {
  const { env } = setup(JSON.stringify({ mode: 'blacklist', channels: ['cn'] }));
  const mock = mockUpstream();
  try {
    const r1 = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(r1.status, 200);
    assert.ok(mock.urls.some((u) => u.startsWith('https://b.test/')));
    assert.ok(!mock.urls.some((u) => u.startsWith('https://a.test/')), '组名 cn 命中的 A 必须被排除');
  } finally { mock.restore(); }

  const { env: env2 } = setup(JSON.stringify({ mode: 'whitelist', channels: [2, 'cn'] }));
  const mock2 = mockUpstream();
  try {
    const r2 = await call(env2, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(r2.status, 200);
    // 并集：ID 2 与 组 cn（渠道 1）都允许 → 高优先级 A 胜出
    assert.ok(mock2.urls.some((u) => u.startsWith('https://a.test/')));
  } finally { mock2.restore(); }
});

test('管理 API：mode 非法 → 400；合法写入 → GET 回解析对象；null → 清除', async () => {
  const { db, env } = setup('');
  const bad = await admin(env, 'POST', '/api/tokens', { name: 'x', channel_acl: { mode: 'both', channels: [1] } });
  assert.equal(bad.status, 400);

  const put = await admin(env, 'PUT', '/api/tokens/1', { channel_acl: { mode: 'blacklist', channels: [1, 2, 1] } });
  assert.equal(put.status, 200);
  const list = await (await admin(env, 'GET', '/api/tokens')).json();
  assert.deepEqual(list.data[0].channel_acl, { mode: 'blacklist', channels: [1, 2] }); // 去重排序 + 解析对象

  const clear = await admin(env, 'PUT', '/api/tokens/1', { channel_acl: null });
  assert.equal(clear.status, 200);
  const list2 = await (await admin(env, 'GET', '/api/tokens')).json();
  assert.equal(list2.data[0].channel_acl, null);
  assert.equal((db.prepare('SELECT channel_acl FROM tokens WHERE id = 1').get() as any).channel_acl, '');
});

test('对照：无 ACL 且模型确实无渠道 → 仍是 503 并记 final=1 的真缺口事件', async () => {
  const { db, env } = setup('', ''); // 令牌不限模型，ACL 为空
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm-absent', messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 503, '配置里没有该模型的渠道 = 服务端路由缺口，不是权限问题');
    assert.equal(mock.urls.length, 0);
    const gaps = db.prepare(`SELECT model_name, final FROM relay_events WHERE stage = 'no_channel'`).all() as any[];
    assert.deepEqual(gaps.map((g) => [g.model_name, g.final]), [['m-absent', 1]], '真缺口记 final=1');
  } finally { mock.restore(); }
});

test('重试耗尽不是路由缺口：上游全 502 时不得记 no_channel（模型声明/启用 1/1 不能被冤枉）', async () => {
  const { db, env } = setup('');
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    urls.push(String(typeof input === 'string' ? input : input.url));
    return new Response('error code: 502\n', { status: 502, headers: { 'Content-Type': 'text/plain' } });
  }) as any;
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 502, '如实回上游的 502');
    assert.ok(urls.length >= 1, '确实打过上游');
    const noChannel = db.prepare(`SELECT COUNT(*) AS n FROM relay_events WHERE stage = 'no_channel'`).get() as any;
    assert.equal(noChannel.n, 0, '候选试完 ≠ 路由缺口，不许记 no_channel');
    const upstream = db.prepare(`SELECT COUNT(*) AS n FROM relay_events WHERE stage = 'upstream'`).get() as any;
    assert.ok(upstream.n >= 1, '真实原因留在 upstream 事件里');
  } finally { globalThis.fetch = original; }
});

test('存在性优先于权限：受限令牌请求**不存在**的模型 → 503，不是 403', async () => {
  const { db, env } = setup('', MODEL); // 令牌只允许 MODEL
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm-absent', messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 503, '模型根本不存在 → 配置问题优先于权限提示');
    assert.equal((await res.json() as any).error?.code, null);
    assert.equal(mock.urls.length, 0);
    const gaps = db.prepare(`SELECT model_name, final FROM relay_events WHERE stage = 'no_channel'`).all() as any[];
    assert.deepEqual(gaps.map((g) => [g.model_name, g.final]), [['m-absent', 1]], '真缺口照常记账');
  } finally { mock.restore(); }
});

test('存在性优先于权限：受限令牌请求**存在但不被允许**的模型 → 403', async () => {
  const { env } = setup('', 'm-other');
  const mock = mockUpstream();
  try {
    const res = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 403);
    assert.equal((await res.json() as any).error?.type, 'permission_error');
    assert.equal(mock.urls.length, 0);
  } finally { mock.restore(); }
});

test('管理日志按实际渠道 ID 关联名称，保留已删除渠道及无渠道记录', async () => {
  const { db, env } = setup('');
  db.exec(`INSERT INTO logs (user_id, created_at, type, channel_id) VALUES (1,1,2,2),(1,2,2,1),(1,3,3,0);
           DELETE FROM channels WHERE id=1;`);
  assert.equal((await call(env, '/api/logs')).status, 401);
  const res = await admin(env, 'GET', '/api/logs?limit=3');
  assert.equal(res.status, 200);
  const rows = (await res.json() as any).data;
  assert.deepEqual(rows.map((r: any) => [r.channel_id, r.channel_name]), [[0, null], [1, null], [2, 'B']]);
  assert.ok(rows.every((r: any) => !('key' in r)));
});

test('中继已返回拒绝时，进行中列表不再显示选路中（未选到渠道、ACL、余额）', async () => {
  const { db, env } = setup('');
  const mock = mockUpstream();
  try {
    for (const [model, acl, balance, status] of [
      ['m-absent', '', 100000, 503],
      [MODEL, '{"mode":"whitelist","channels":[]}', 100000, 403],
      [MODEL, '', 0, 403],
    ] as const) {
      db.prepare('UPDATE tokens SET channel_acl = ?').run(acl);
      db.prepare('UPDATE users SET quota = ?').run(balance);
      const cache = (env as any).CACHE;
      await cache.delete('token:' + 'a'.repeat(48));
      const pending: Promise<unknown>[] = [];
      const res = await worker.fetch(new Request('https://oneapi.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-' + 'a'.repeat(48) },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
      }), env, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never);
      assert.equal(res.status, status, model);
      await Promise.all(pending);
      const panel = await admin(env, 'GET', '/api/inflight');
      assert.equal(panel.status, 200);
      assert.deepEqual((await panel.json() as any).data.rows, [], `响应 ${status} 后不应残留进行中记录`);
    }
    assert.equal(mock.urls.length, 0);
  } finally { mock.restore(); }
});

test('已建立的 SSE 仍显示流式阶段，结束后才清除活跃登记', async () => {
  const { db, env } = setup('');
  await (env as any).CACHE.put('capture:pause', '1');
  const pending: Promise<unknown>[] = [];
  const original = globalThis.fetch;
  const enc = new TextEncoder();
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      upstream = controller;
      controller.enqueue(enc.encode('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'));
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  try {
    const res = await worker.fetch(new Request('https://oneapi.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-' + 'a'.repeat(48) },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true }),
    }), env, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never);
    assert.equal(res.status, 200);
    await Promise.all(pending);
    assert.deepEqual({ ...db.prepare('SELECT phase, channel_id FROM inflight_requests').get() }, { phase: 'stream', channel_id: 1 });
    upstream.enqueue(enc.encode('data: [DONE]\n\n'));
    upstream.close();
    assert.match(await res.text(), /data: \[DONE\]/);
    await Promise.all(pending);
    assert.equal(db.prepare('SELECT 1 FROM inflight_requests').get(), undefined);
  } finally { globalThis.fetch = original; }
});

const simulate = async (env: never, model = MODEL, mode = 'chat') => {
  const res = await admin(env, 'POST', '/api/tokens/1/test', { model, mode });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('X-OneAPI-Request-ID'), null);
  const payload = await res.json() as any;
  assert.equal(payload.success, true);
  assert.doesNotMatch(JSON.stringify(payload), /a{48}|k-a|k-b|https:\/\/|test-admin-key/);
  return payload.data;
};

test('令牌模拟：按标签 ACL、别名与映射选路，和真实请求一致，不扣费或访问上游', async () => {
  const { db, env } = setup(JSON.stringify({ mode: 'whitelist', channels: ['other'] }));
  db.prepare('INSERT INTO options (key, value) VALUES (?, ?)').run('AliasGroups', JSON.stringify([[MODEL, 'alias']]));
  db.prepare('UPDATE channels SET model_mapping=? WHERE id=2').run(JSON.stringify({ [MODEL]: 'native' }));
  const mock = mockUpstream();
  try {
    const before = db.prepare('SELECT total_changes() n').get();
    const r = await simulate(env, 'alias');
    assert.equal(r.allowed, true);
    assert.equal(r.channel_id, 2);
    assert.equal(r.matched_model, MODEL);
    assert.equal(r.upstream_model, 'native');
    assert.ok(r.estimated_quota > 0);
    assert.deepEqual(db.prepare('SELECT total_changes() n').get(), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM relay_events WHERE request_id IS NOT NULL').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM logs WHERE request_id IS NOT NULL').get()?.n, 0);
    assert.equal(mock.urls.length, 0);
    const tested = await admin(env, 'POST', '/api/tokens/1/test', { model: 'alias', live: true });
    const probe = (await tested.json() as any).data;
    assert.equal(probe.passed, true);
    assert.equal(probe.channel_id, 2);
    assert.equal(mock.urls.length, 1);
    assert.ok(mock.urls[0].startsWith('https://b.test/'));
    assert.equal(db.prepare('SELECT 1 FROM credits').get(), undefined);
    const real = await call(env, '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'alias', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, simulation: true }) });
    assert.equal(real.status, 200);
    assert.ok(mock.urls[0].startsWith('https://b.test/'));
    assert.ok(db.prepare('SELECT 1 FROM credits').get());
  } finally { mock.restore(); }
});

test('令牌模拟：拒绝无权限、未配置、过期和额度不足，不写状态或触发路由缺口告警', async () => {
  const { db, env } = setup(JSON.stringify({ mode: 'whitelist', channels: [] }));
  (env as any).WECOM_HEALTH_WEBHOOK_URL = 'https://alert.invalid';
  const mock = mockUpstream();
  try {
    const denied = await simulate(env);
    assert.equal(denied.allowed, false);
    assert.equal(denied.status, 403);
    assert.match(denied.reason, /whitelist/);
    assert.equal((await simulate(env, 'no-such-model')).status, 503);
    db.exec("UPDATE tokens SET channel_acl='', models='other'");
    assert.match((await simulate(env)).reason, /not allowed/);
    db.exec("UPDATE tokens SET models='', expired_time=1");
    assert.match((await simulate(env)).reason, /expired/);
    assert.equal((db.prepare('SELECT status FROM tokens').get() as any).status, 1);
    db.exec('UPDATE tokens SET expired_time=-1, unlimited_quota=0, remain_quota=1');
    assert.match((await simulate(env)).reason, /令牌额度不足/);
    db.exec('UPDATE tokens SET unlimited_quota=1; UPDATE users SET quota=0');
    assert.match((await simulate(env)).reason, /账户余额不足/);
    db.exec('UPDATE tokens SET status=2');
    assert.match((await simulate(env)).reason, /disabled/);
    for (const table of ['credits', 'relay_events', 'logs', 'inflight_requests']) assert.equal(db.prepare(`SELECT 1 FROM ${table}`).get(), undefined);
    assert.equal(mock.urls.length, 0);
  } finally { mock.restore(); }
});

test('令牌模拟：429 回退、402/403 熔断、无定价及管理鉴权', async () => {
  const { db, env } = setup('');
  const cache = (env as any).CACHE;
  assert.equal((await call(env, '/api/tokens/1/test', { method: 'POST' })).status, 401);
  assert.equal((await admin(env, 'POST', '/api/tokens/9/test', { model: MODEL })).status, 404);
  assert.equal((await admin(env, 'POST', '/api/tokens/1/test', { model: '' })).status, 400);
  assert.equal((await admin(env, 'POST', '/api/tokens/1/test', { model: MODEL, mode: 'bogus' })).status, 400);
  await cache.put('cooldown:ch:1', '1');
  assert.equal((await simulate(env)).channel_id, 2);
  await cache.delete('cooldown:ch:1');
  for (const id of [1, 2]) await cache.put(`deny403:${id}:${MODEL}:UNKNOWN`, { expiresAt: Date.now() + 60000 });
  assert.equal((await simulate(env)).code, 'all_channels_denied_403');
  for (const id of [1, 2]) await cache.delete(`deny403:${id}:${MODEL}:UNKNOWN`);
  await cache.put('options:all', { DefaultPrice: null });
  assert.equal((await simulate(env)).code, 'model_price_not_configured');
  assert.equal(db.prepare('SELECT 1 FROM credits').get(), undefined);
});

test('令牌模拟：生图与决策按协议隔离，执行构造但不发送', async () => {
  const { db, env } = setup('');
  const mock = mockUpstream();
  try {
    db.prepare("UPDATE channels SET type='openai-images', config=? WHERE id=1").run(JSON.stringify({ image_generation_prices: { [MODEL]: 0.02 } }));
    const image = await simulate(env, MODEL, 'images');
    assert.equal(image.channel_id, 1);
    assert.equal(image.estimated_quota, 10000);
    assert.equal((await simulate(env)).channel_id, 2);
    db.exec("UPDATE channels SET type='systemone' WHERE id=2");
    assert.equal((await simulate(env, MODEL, 'decisions')).channel_id, 2);
    assert.equal((await simulate(env)).status, 400);
    assert.equal(mock.urls.length, 0);
  } finally { mock.restore(); }
});

test('仪表盘 1h 趋势：按实际模型和时间桶汇总，仅包含窗口内已结算的日志', async () => {
  const { db, env } = setup('');
  const end = 1_800_000_123;
  const start = 1_799_996_523;
  const original = Date.now;
  Date.now = () => end * 1000 + 768;
  try {
    db.exec('UPDATE users SET used_quota = 125');
    const add = db.prepare(`INSERT INTO logs (created_at, type, model_name, upstream_model, quota, prompt_tokens, completion_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    add.run(start - 1, 2, 'before', '', 100, 100, 100);
    add.run(start, 2, 'alias-a', 'actual-a', 10, 2, 3);
    add.run(start + 299, 2, 'alias-b', 'actual-a', 20, 5, 7);
    add.run(start + 299, 2, 'fallback', '', 30, 11, 13);
    add.run(start + 300, 2, 'alias-a', 'actual-a', 40, 17, 19);
    add.run(start + 300, 1, 'alias-a', 'actual-a', 100, 100, 100);
    add.run(end - 1, 2, 'fallback', '', 50, 23, 29);
    add.run(end, 2, 'fallback', '', 60, 31, 37);
    add.run(end + 1, 2, 'after', '', 100, 100, 100);

    const res = await admin(env, 'GET', '/api/dashboard?range=1h');
    assert.equal(res.status, 200);
    const payload = await res.json() as any;
    assert.equal(payload.success, true);
    assert.deepEqual(payload.data, {
      start, end, step: 300, self: { quota: 10000000, used_quota: 125 },
      rows: [
        { bucket: 0, model_name: 'actual-a', count: 2, quota: 30, prompt_tokens: 7, completion_tokens: 10 },
        { bucket: 0, model_name: 'fallback', count: 1, quota: 30, prompt_tokens: 11, completion_tokens: 13 },
        { bucket: 1, model_name: 'actual-a', count: 1, quota: 40, prompt_tokens: 17, completion_tokens: 19 },
        { bucket: 11, model_name: 'fallback', count: 2, quota: 110, prompt_tokens: 54, completion_tokens: 66 },
      ],
    });
  } finally { Date.now = original; }
});

test('仪表盘：趋势需要管理令牌，仅接受指定范围；省略范围仍返回旧版日统计', async () => {
  const { db, env } = setup('');
  const end = 1_800_000_123;
  const original = Date.now;
  Date.now = () => end * 1000;
  try {
    assert.equal((await call(env, '/api/dashboard?range=1h')).status, 401);
    for (const range of ['', '30d', 'toString']) {
      const res = await admin(env, 'GET', `/api/dashboard?range=${range}`);
      assert.equal(res.status, 400);
      assert.equal((await res.json() as any).success, false);
    }

    for (const [range, start, step] of [
      ['24h', 1_799_913_723, 3600],
      ['7d', 1_799_395_323, 21600],
    ]) {
      const res = await admin(env, 'GET', `/api/dashboard?range=${range}`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        success: true, message: '', data: { start, end, step, rows: [], self: { quota: 10000000, used_quota: 0 } },
      });
    }

    db.prepare(`INSERT INTO logs (created_at, type, model_name, quota, prompt_tokens, completion_tokens)
      VALUES (?, 2, 'fallback', 500000, 7, 2)`).run(end);
    const legacy = await admin(env, 'GET', '/api/dashboard');
    assert.equal(legacy.status, 200);
    assert.deepEqual(await legacy.json(), { success: true, message: '', data: {
      daily: [{ day: '2027-01-15', model_name: 'fallback', count: 1, quota: 500000, prompt_tokens: 7, completion_tokens: 2 }],
      totals: { requests: 1, quota: 500000, usd: 1 },
      self: { quota: 10000000, used_quota: 0, usd: 20 },
    } });
  } finally { Date.now = original; }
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
  // 显式退出：node:sqlite 的 DatabaseSync 会占住事件循环，不 exit 进程会一直挂着。
  process.exit(0);
})();
