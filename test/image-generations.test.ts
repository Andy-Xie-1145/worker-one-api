import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../src/index';
import { ADAPTORS } from '../src/relay';
import { buildProbeRequest } from '../src/lib/channel-probe';

const key = 'i'.repeat(48);
const path = '/v1/images/generations';
const request = { model: 'image-alias', prompt: 'A blue circle', n: 2, size: '1024x1024', quality: 'low' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZRkAAAAASUVORK5CYII=';
const reply = { created: 1735689600, data: [{ b64_json: png }, { b64_json: png }] };

function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const migration of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(`migrations/${migration}`, 'utf8'));
  }
  db.exec(`INSERT INTO users (id, username, password, role, status, quota) VALUES (1, 'owner', '', 100, 1, 1000000);
           INSERT INTO channels (id, type, key, status, name, priority, base_url, models, model_mapping, config)
             VALUES (1, 'openai-images', 'upstream-key', 1, 'Images', 10, 'https://images.test/v1', 'image-alias',
                     '{"image-alias":"gpt-image-2"}', '{"image_generation_prices":{"gpt-image-2":0.04}}');
           INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES ('image-alias', 1, 1, 10, 1);`);
  db.prepare("INSERT INTO tokens (user_id, key, status, name, expired_time, remain_quota) VALUES (1, ?, 1, 'image-test', -1, 1000000)").run(key);
  const result = (rows: unknown[]) => ({ results: rows, success: true, meta: {} });
  const stmt = (sql: string, binds: SQLInputValue[] = []) => {
    const exec = () => db.prepare(sql).all(...binds);
    return {
      bind: (...args: SQLInputValue[]) => stmt(sql, args), exec,
      first: async (column?: string) => {
        const row = exec()[0];
        return row ? (column ? row[column] : row) : null;
      },
      all: async () => result(exec()), run: async () => result(exec()),
    };
  };
  const cache = new Map<string, string>([['capture:pause', '1']]);
  const env = {
    DB: {
      prepare: stmt,
      batch: async (statements: ReturnType<typeof stmt>[]) => {
        db.exec('BEGIN');
        try {
          const out = statements.map((s) => result(s.exec()));
          db.exec('COMMIT');
          return out;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      },
    },
    CACHE: {
      get: async (k: string, type?: string) => !cache.has(k) ? null : type === 'json' ? JSON.parse(cache.get(k)!) : cache.get(k),
      put: async (k: string, value: string) => { cache.set(k, value); },
      delete: async (k: string) => { cache.delete(k); },
    },
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    ADMIN_KEY: 'trace-test-admin',
  };
  async function call(body: unknown = request, auth = true, endpoint = path, method = 'POST', extraHeaders: Record<string, string> = {}) {
    const tasks: Promise<unknown>[] = [];
    const headers: Record<string, string> = { ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...extraHeaders };
    if (auth) headers.Authorization = `Bearer sk-${key}`;
    const req = new Request('https://gateway.test' + endpoint, {
      method, headers, body: method === 'GET' ? undefined : body instanceof FormData || body instanceof ReadableStream ? body : JSON.stringify(body),
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    });
    const response = await worker.fetch(req, env as never, { waitUntil: (task: Promise<unknown>) => { tasks.push(task); } } as never);
    // Consume SSE before waiting for all deferred settlement spawned at stream end.
    const copy = response.headers.get('content-type')?.includes('text/event-stream')
      ? new Response(await response.text(), { headers: response.headers, status: response.status }) : response;
    await Promise.all(tasks);
    return copy;
  }
  const balance = () => db.prepare('SELECT remain_quota FROM tokens WHERE user_id = 1').get()?.remain_quota;
  const trace = async (id: string) => {
    const response = await worker.fetch(new Request(`https://gateway.test/api/request-traces/${id}`, {
      headers: { Authorization: 'Bearer trace-test-admin' },
    }), env as never, { waitUntil: () => {} } as never);
    assert.equal(response.status, 200);
    return (await response.json() as any).data;
  };
  return { db, call, balance, cache, trace };
}

test('生图入口使用映射后的模型调用 OpenAI Images，原样返回图片', async (t) => {
  const { db, call } = fixture();
  t.after(() => db.close());
  const upstream: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    upstream.push(new Request(input, init));
    return Response.json(reply);
  });
  const res = await call();
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0].url, 'https://images.test/v1/images/generations');
  assert.equal(upstream[0].headers.get('authorization'), 'Bearer upstream-key');
  assert.deepEqual(await upstream[0].json(), { ...request, model: 'gpt-image-2' });
  assert.deepEqual(await res.json(), reply);
});

test('429 重试的图片响应保留上游 ID，并通过网关 ID 关联追踪与结算', async (t) => {
  const { db, call, balance, trace } = fixture();
  t.after(() => db.close());
  db.exec(`INSERT INTO channels (id, type, key, name, status, priority, base_url, models, model_mapping, config) VALUES
    (2, 'openai-images', 'fallback-key', 'Fallback', 1, 5, 'https://fallback.test', 'image-alias', '{"image-alias":"gpt-image-2"}', '{"image_generation_prices":{"gpt-image-2":0.06}}');
    INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES ('image-alias', 2, 1, 5, 1);`);
  const attempts: Array<[string, unknown]> = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    attempts.push([url, balance()]);
    return attempts.length === 1
      ? Response.json({ error: { message: 'rate limited' } }, { status: 429 })
      : Response.json(reply, { headers: { 'x-request-id': 'upstream-image-id' } });
  });
  const res = await call(request, true, path, 'POST', { Origin: 'https://client.test', 'X-OneAPI-Request-ID': 'client-supplied' });
  assert.equal(res.status, 200, await res.clone().text());
  const id = res.headers.get('X-OneAPI-Request-ID');
  assert.match(id ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(res.headers.get('x-request-id'), 'upstream-image-id');
  assert.match(res.headers.get('access-control-expose-headers') ?? '', /\bX-OneAPI-Request-ID\b/i);
  assert.deepEqual(attempts, [['https://images.test/v1/images/generations', 960_000], ['https://fallback.test/v1/images/generations', 940_000]]);
  assert.equal(balance(), 940_000);
  const logs = db.prepare('SELECT request_id, trace_protocol, trace_attempt, trace_outcome, quota FROM logs WHERE request_id = ? AND type = 2').all(id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].trace_attempt, 1);
  assert.equal(logs[0].trace_outcome, 'gateway_finished');
  assert.equal(logs[0].quota, 60_000);
  const events = db.prepare('SELECT trace_kind, attempt FROM relay_events WHERE request_id = ? ORDER BY id').all(id);
  assert.ok(events.some(e => e.trace_kind === 'attempt' && e.attempt === 0));
  const data = await trace(id!);
  assert.equal(data.request_id, id);
  assert.equal(data.model_name, 'image-alias');
  assert.equal(data.protocol, logs[0].trace_protocol);
  assert.equal(data.active, false);
  assert.equal(data.outcome.kind, 'gateway_finished');
  assert.equal(data.settlement.quota, 60_000);
  assert.equal(data.settlement.cost_usd, 0.12);
  assert.equal(data.settlement.attempt, 1);
  assert.equal(data.attempts_truncated, false);
  assert.ok(data.attempts.some((event: any) => event.kind === 'attempt' && event.attempt === 0 && event.status === 429));
});

test('没有有效令牌或请求体不合法时，不调用生图上游', async (t) => {
  const { db, call, balance } = fixture();
  t.after(() => db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  const unauthenticated = await call(request, false);
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get('X-OneAPI-Request-ID'), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM relay_events WHERE request_id IS NOT NULL').get()?.count, 0);
  for (const body of [null, { ...request, model: '' }, { ...request, prompt: ' ' }, { ...request, n: null }, { ...request, n: 11 }, { ...request, stream: true }]) {
    assert.equal((await call(body)).status, 400);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(balance(), 1_000_000);
});

test('流已输出后上游报错：HTTP 200、失败追踪与按 token 结算共存', async (t) => {
  const { db, call, balance, trace } = fixture();
  t.after(() => db.close());
  db.exec(`UPDATE channels SET type='openai', price_config='{"gpt-image-2":{"in":1,"out":2}}'`);
  t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n' +
    'data: {"error":{"message":"upstream failed","code":"inband_upstream_error"}}\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ));
  const res = await call({ model: 'image-alias', messages: [{ role: 'user', content: 'hello' }], stream: true }, true, '/v1/chat/completions');
  assert.equal(res.status, 200);
  const id = res.headers.get('X-OneAPI-Request-ID');
  assert.match(id ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const text = await res.text();
  assert.match(text, /hello/);
  assert.match(text, /upstream failed/);
  const log = db.prepare('SELECT request_id, trace_protocol, trace_attempt, trace_outcome, quota FROM logs WHERE request_id = ? AND type = 2').get(id);
  assert.ok(log);
  assert.equal(log.trace_outcome, 'stream_failed');
  assert.equal(log.trace_attempt, 0);
  assert.ok(Number(log.quota) > 0);
  assert.equal(balance(), 1_000_000 - Number(log.quota));
  const events = db.prepare('SELECT trace_kind, attempt FROM relay_events WHERE request_id = ?').all(id);
  assert.ok(events.some(e => e.trace_kind === 'stream' && e.attempt === 0));
  const data = await trace(id!);
  assert.equal(data.request_id, id);
  assert.equal(data.outcome.kind, 'stream_failed');
  assert.equal(data.settlement.quota, log.quota);
  assert.equal(data.settlement.attempt, 0);
  assert.ok(data.attempts.some((event: any) => event.kind === 'stream' && event.attempt === 0));
});

test('生图遵守令牌的模型白名单', async (t) => {
  const { db, call, balance } = fixture();
  t.after(() => db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  db.exec("UPDATE tokens SET models = 'other-model'");
  assert.equal((await call()).status, 403);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(balance(), 1_000_000);
});

test('渠道 ACL 禁止生图渠道时，不调用上游', async (t) => {
  const { db, call } = fixture();
  t.after(() => db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  db.prepare('UPDATE tokens SET channel_acl = ?').run(JSON.stringify({ mode: 'whitelist', channels: [99] }));
  assert.equal((await call()).status, 403);
  assert.equal(fetch.mock.callCount(), 0);
});

test('未明确配置映射后模型的按张价时，不预扣或发送上游', async (t) => {
  const { db, call, balance } = fixture();
  t.after(() => db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  db.exec(`UPDATE channels SET config = '{"image_generation_prices":{"image-alias":0.04}}'`);
  const res = await call();
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'model_price_not_configured');
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(balance(), 1_000_000);
});

test('全局按张价可启用生图；渠道按请求价覆盖旧按张价且不乘 n', async (t) => {
  const { db, call, balance } = fixture(); t.after(() => db.close());
  db.exec(`UPDATE channels SET config=''; INSERT INTO options (key,value) VALUES ('ModelPriceOverride','{"gpt-image-2":{"mode":"image","usd":0.05}}');`);
  const reserved: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async () => {
    reserved.push(balance());
    return Response.json({ data: [{ url: 'https://images.test/one.png' }] });
  });
  const catalogue = await call({}, true, '/v1/models', 'GET');
  assert.deepEqual((await catalogue.json()).data.map((m: any) => m.id), ['image-alias']);
  assert.equal((await call()).status, 200);
  assert.equal(balance(), 975_000);
  db.exec(`UPDATE channels SET price_config='{"gpt-image-2":{"mode":"request","usd":0.03}}', config='{"image_generation_prices":{"gpt-image-2":0.10}}'`);
  assert.equal((await call()).status, 200);
  assert.deepEqual(reserved, [950_000, 960_000]);
  assert.equal(balance(), 960_000);
});

test('Chat 每成功请求只扣一次；流中显式失败退款', async (t) => {
  const { db, call, balance } = fixture(); t.after(() => db.close());
  db.exec(`UPDATE channels SET type='openai', price_config='{"gpt-image-2":{"mode":"request","usd":0.02}}'`);
  const attempts: unknown[] = [];
  let result: 'json' | 'stream' | 'failed' = 'json';
  t.mock.method(globalThis, 'fetch', async () => {
    attempts.push(balance());
    if (result === 'json') return Response.json({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100000, completion_tokens: 100000 } });
    const content = 'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n';
    const ending = result === 'stream'
      ? 'data: {"id":"ok","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      : 'data: {"error":{"message":"upstream failed","code":"upstream_error"}}\n\n';
    return new Response(content + ending, { headers: { 'content-type': 'text/event-stream' } });
  });
  const chat = { model: 'image-alias', messages: [{ role: 'user', content: 'hello' }], n: 3 };
  const endpoint = '/v1/chat/completions';
  assert.equal((await call(chat, true, endpoint)).status, 200);
  assert.equal(balance(), 990_000);
  result = 'stream';
  assert.match(await (await call({ ...chat, stream: true }, true, endpoint)).text(), /\[DONE\]/);
  assert.equal(balance(), 980_000);
  result = 'failed';
  assert.match(await (await call({ ...chat, stream: true }, true, endpoint)).text(), /upstream failed/);
  assert.equal(balance(), 980_000);
  assert.deepEqual(attempts, [990_000, 980_000, 970_000]);
  const metadatas = db.prepare('SELECT billing_meta FROM logs WHERE type=2').all().map((row) => JSON.parse(String(row.billing_meta)));
  assert.deepEqual(metadatas.map((m) => [m.billing_mode, m.request_count, m.request_unit_quota]), [['request', 1, 10_000], ['request', 1, 10_000]]);
});

test('按请求张数预扣，按实际返回张数结算，并保留 URL 响应', async (t) => {
  const { db, call, balance } = fixture();
  t.after(() => db.close());
  const urlReply = { ...reply, data: [{ url: 'https://images.test/result.png' }] };
  const observed: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async () => { observed.push(balance()); return Response.json(urlReply); });
  const res = await call();
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), urlReply);
  assert.deepEqual(observed, [960_000]);
  assert.equal(balance(), 980_000);
});

test('余额不足以预扣请求张数时拒绝；无有效图片时退款', async (t) => {
  const { db, call, balance } = fixture();
  t.after(() => db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ created: reply.created, data: [] }));
  db.exec('UPDATE tokens SET remain_quota = 20000');
  assert.equal((await call()).status, 403);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(balance(), 20_000);
  assert.equal((await call({ ...request, n: 1 })).status, 502);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(balance(), 20_000);
});

test('跳过非 OpenAI 渠道，并在上游失败时按下一条渠道的新价格重开预扣', async (t) => {
  const { db, call, balance } = fixture();
  t.after(() => db.close());
  db.exec(`INSERT INTO channels (id, type, key, name, status, priority, base_url, models, model_mapping, config) VALUES
    (2, 'gemini', 'gemini-key', 'Gemini', 1, 30, 'https://gemini.test', 'image-alias', '{"image-alias":"gpt-image-2"}', '{"image_generation_prices":{"gpt-image-2":0.01}}'),
    (3, 'openai-images', 'fallback-key', 'Fallback', 1, 5, 'https://fallback.test', 'image-alias', '{"image-alias":"gpt-image-2"}', '{"image_generation_prices":{"gpt-image-2":0.06}}');
    INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES ('image-alias', 2, 1, 30, 1), ('image-alias', 3, 1, 5, 1);`);
  const attempts: Array<[string, unknown]> = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    attempts.push([input, balance()]);
    return attempts.length === 1 ? Response.json({ error: { message: 'Unavailable' } }, { status: 502 }) : Response.json(reply);
  });
  const res = await call();
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(attempts, [['https://images.test/v1/images/generations', 960_000], ['https://fallback.test/v1/images/generations', 940_000]]);
  assert.deepEqual(await res.json(), reply);
  assert.equal(balance(), 940_000);
});

test('Images 是独立平级类型：元数据、目录和常规测试无生图副作用', async (t) => {
  const { db, call } = fixture(); t.after(() => db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upstream'); });
  assert.equal(ADAPTORS['openai-images'].label, 'OpenAI Images（生图）');
  const probe = buildProbeRequest(db.prepare('SELECT * FROM channels WHERE id=1').get() as any, 'gpt-image-2');
  assert.equal(probe.ok, false);
  const normal = await call({}, true, '/v1/models', 'GET');
  assert.deepEqual((await normal.json()).data.map((m: any) => m.id), ['image-alias']);
  const chat = await call({ model: 'image-alias', messages: [{ role: 'user', content: 'hi' }] }, true, '/v1/chat/completions');
  assert.equal(chat.status, 503);
  db.exec(`UPDATE channels SET type='openai'`);
  assert.equal((await call()).status, 503);
  assert.equal(fetch.mock.callCount(), 0);
});

test('统一目录遵守令牌渠道限制，但不因缺少价格而隐藏生图模型', async (t) => {
  const denied = fixture(); t.after(() => denied.db.close());
  const unpriced = fixture(); t.after(() => unpriced.db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upstream'); });
  denied.db.exec(`UPDATE tokens SET channel_acl='{"mode":"whitelist","channels":[99]}'`);
  const blockedList = await denied.call({}, true, '/v1/models', 'GET');
  assert.deepEqual((await blockedList.json()).data, []);
  unpriced.db.exec(`UPDATE channels SET config=''`);
  const unpricedList = await unpriced.call({}, true, '/v1/models', 'GET');
  assert.deepEqual((await unpricedList.json()).data.map((m: any) => m.id), ['image-alias']);
  assert.equal(fetch.mock.callCount(), 0);
});

const edits = '/v1/images/edits';
function editForm() {
  const form = new FormData();
  form.set('model', 'image-alias');
  form.set('prompt', 'keep the shape');
  form.set('n', '2');
  form.append('image[]', new Blob([Uint8Array.of(0, 1, 250)], { type: 'image/png' }), 'first.png');
  form.append('image[]', new Blob([Uint8Array.of(2, 3, 251)], { type: 'image/webp' }), 'second.webp');
  form.set('mask', new Blob([Uint8Array.of(0, 2, 255)], { type: 'image/png' }), 'mask.png');
  form.set('quality', 'high');
  return form;
}

test('图片编辑重新编码表单，重试保留文件字节和顺序，按实际交付结算', async (t) => {
  const { db, call, balance, cache } = fixture(); t.after(() => db.close());
  cache.delete('capture:pause');
  db.exec(`UPDATE channels SET config=json_set(config,'$.extra_headers',json('{"content-type":"application/json","Content-Length":"1"}')) WHERE id=1;
    INSERT INTO channels (id, type, key, name, status, priority, base_url, models, model_mapping, config) VALUES
    (2, 'openai-images', 'fallback-key', 'Fallback', 1, 5, 'https://fallback.test', 'image-alias', '{"image-alias":"fallback-image"}', '{"image_generation_prices":{"fallback-image":0.06}}');
    INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES ('image-alias', 2, 1, 5, 1);`);
  const attempts: unknown[] = [];
  const output = { created: 1, data: [{ b64_json: png, encrypted_edit_state: 'state-from-upstream' }] };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    assert.equal(init.redirect, 'manual');
    assert.match(req.headers.get('content-type')!, /^multipart\/form-data; boundary=/);
    assert.equal(req.headers.get('content-length'), null);
    const form = await req.formData();
    const files = await Promise.all([...form.getAll('image[]'), form.get('mask')].map(async part => {
      assert.ok(part instanceof File);
      return [part.name, part.type, [...new Uint8Array(await part.arrayBuffer())]];
    }));
    assert.deepEqual(files, [['first.png','image/png',[0,1,250]], ['second.webp','image/webp',[2,3,251]], ['mask.png','image/png',[0,2,255]]]);
    assert.deepEqual([form.get('prompt'), form.get('n'), form.get('quality')], ['keep the shape', '2', 'high']);
    attempts.push([url, req.headers.get('Authorization'), form.get('model'), balance()]);
    return attempts.length === 1 ? Response.json({ error: { message: 'Unavailable' } }, { status: 502 })
      : Response.json(output, { headers: { 'x-request-id': 'req-edit' } });
  });
  const form = editForm();
  const res = await call(form, true, edits);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get('x-request-id'), 'req-edit');
  assert.deepEqual(await res.json(), output);
  assert.deepEqual(attempts, [
    ['https://images.test/v1/images/edits', 'Bearer upstream-key', 'gpt-image-2', 960_000],
    ['https://fallback.test/v1/images/edits', 'Bearer fallback-key', 'fallback-image', 940_000],
  ]);
  assert.equal(balance(), 970_000);
  assert.equal(form.get('model'), 'image-alias');
});

test('图片编辑 JSON 引用交由上游处理，不从网关下载；单文件字段也可透传', async (t) => {
  const { db, call } = fixture(); t.after(() => db.close());
  const reference = { model: 'image-alias', prompt: 'keep the shape', images: [{ image_url: 'https://input.test/image.png' }, { file_id: 'file-example' }], mask: { image_url: 'https://input.test/mask.png' }, output_format: 'webp' };
  const previous = { model: 'image-alias', prompt: 'continue', previous_request_id: 'req-edit' };
  const seen: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://images.test/v1/images/edits');
    const req = new Request(url, init);
    if (req.headers.get('content-type')?.startsWith('multipart/form-data')) {
      const form = await req.formData();
      const part = form.get('image');
      assert.ok(part instanceof File);
      seen.push([form.get('model'), part.name]);
    } else seen.push(await req.json());
    return Response.json({ data: [{ url: 'https://output.test/edit.webp' }] });
  });
  const single = editForm();
  single.delete('image[]');
  single.append('image', new Blob(['foo'], { type: 'image/png' }), 'single.png');
  for (const body of [reference, previous, single]) assert.equal((await call(body, true, edits)).status, 200);
  assert.deepEqual(seen, [{ ...reference, model: 'gpt-image-2' }, { ...previous, model: 'gpt-image-2' }, ['gpt-image-2', 'single.png']]);
});

test('图片编辑拒绝未鉴权、无效上传、流式和超限请求，权限不变', async (t) => {
  const { db, call, balance } = fixture(); t.after(() => db.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upstream'); });
  assert.equal((await call(editForm(), false, edits)).status, 401);
  assert.equal((await call({}, true, edits, 'POST', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await call({}, true, edits, 'POST', { 'Content-Type': 'multipart/form-data' })).status, 400);
  assert.equal((await call(editForm(), true, edits, 'POST', { 'Content-Length': String(33 * 1024 * 1024) })).status, 413);
  let chunks = 0;
  const block = new Uint8Array(1024 * 1024);
  const large = new ReadableStream({ pull(c) { if (chunks++ === 33) c.close(); else c.enqueue(block); } });
  assert.equal((await call(large, true, edits)).status, 413);
  const n = editForm(); n.set('n', '11');
  const stream = editForm(); stream.set('stream', 'true');
  const noFile = editForm(); noFile.delete('image[]'); noFile.set('image', 'not-a-file');
  const duplicate = editForm(); duplicate.append('model', 'other-model');
  for (const body of [n, stream, noFile, duplicate, { model: 'image-alias', prompt: 'edit' }]) {
    assert.equal((await call(body, true, edits)).status, 400);
  }
  // Use a fresh token cache after changing test fixtures behind the API.
  const blocked = fixture(); t.after(() => blocked.db.close());
  blocked.db.exec(`UPDATE tokens SET channel_acl='{"mode":"whitelist","channels":[99]}'`);
  assert.equal((await blocked.call(editForm(), true, edits)).status, 403);
  assert.equal(balance(), 1_000_000);
  assert.equal(fetch.mock.callCount(), 0);
});
