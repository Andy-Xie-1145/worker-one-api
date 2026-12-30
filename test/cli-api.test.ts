/** POST /api/cli — use the actual worker, authentication and migrations. Only outbound I/O is mocked. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import worker from '../src/index';
import type { Env } from '../src/types';

const admin = 'cli-admin-secret';
const token = 'b'.repeat(48);
const upstreamKey = 'cli-upstream-secret';
const model = 'chat-public';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  }
  db.exec(`INSERT INTO users (id, username, password, display_name, role, status, quota, used_quota, request_count, created_time)
           VALUES (1, 'owner', '', 'Owner', 100, 1, 10000000, 0, 0, 0);
           INSERT INTO channels (id, type, key, status, name, weight, priority, base_url, models, model_mapping)
           VALUES (7, 'openai', '${upstreamKey}', 1, 'cli-primary', 1, 10, 'https://upstream.test', '${model},chat-alt', '{"${model}":"chat-native"}');
           INSERT INTO abilities (model, channel_id, enabled, priority, weight) VALUES ('${model}', 7, 1, 10, 1);
           INSERT INTO tokens (id, user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota, unlimited_quota, used_quota, models)
           VALUES (3, 1, '${token}', 1, 'cli-token', 0, 0, -1, 0, 1, 0, '${model}')`);

  function prepare(sql: string, args: SQLInputValue[] = []) {
    const all = () => db.prepare(sql).all(...args);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      all: async () => ({ results: all(), success: true, meta: {} }),
      first: async (column?: string) => {
        const row = all()[0];
        return row && column ? row[column] : row ?? null;
      },
      run: async () => ({ results: [], success: true, meta: db.prepare(sql).run(...args) }),
    };
  }
  const cache = new Map<string, string>();
  const requests: { url: string; auth: string | null; model: string }[] = [];
  const scores: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | Request, init?: RequestInit) => {
    const request = new Request(url, init);
    const body = await request.json() as { model: string };
    requests.push({ url: request.url, auth: request.headers.get('authorization'), model: body.model });
    return Response.json({ choices: [{ message: { role: 'assistant', content: '1,2,3' }, finish_reason: 'stop' }] });
  });
  const env = {
    DB: { prepare }, ADMIN_KEY: admin, MODEL_PROBE_ENABLED: '1',
    ASSETS: { fetch: async () => new Response('spa') },
    CACHE: {
      get: async (key: string, type?: string) => {
        const value = cache.get(key) ?? null;
        return value && type === 'json' ? JSON.parse(value) : value;
      },
      put: async (key: string, value: string) => { cache.set(key, value); },
      delete: async (key: string) => { cache.delete(key); },
    },
    LMFPD_SCORER: {
      fetch: async (url: string) => {
        const path = new URL(url).pathname;
        scores.push(path);
        if (path === '/challenges') return Response.json({ challenges: [292, 314, 332].map((expected_count, i) => ({
          id: `probe-${i + 1}-${crypto.randomUUID()}`, prompt: `Test challenge ${i}`, expected_count,
        })) });
        return Response.json({ decision: 'scored', probability_status: 'reference_calibrated', prediction: 'reference-model',
          results: [{ model: 'reference-model', probability: .9 }, { model: 'other', probability: .1 }],
          bank_version: 'test-bank', model_version: 'test-version' });
      },
    },
  } as unknown as Env;
  const post = (command: string, key = admin) => worker.fetch(new Request('https://gateway.test/api/cli', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command }),
  }), env, { waitUntil() {}, passThroughOnException() {} } as never);
  async function cli(command: string, expected = true) {
    const response = await post(command);
    assert.equal(response.status, 200, command);
    const result = await response.json() as { success: boolean; data: { ok: boolean; output: string } };
    assert.equal(result.success, true, command);
    assert.doesNotMatch(result.data.output, new RegExp(`${admin}|${token}|${upstreamKey}`));
    assert.equal(result.data.ok, expected, `${command}: ${result.data.output}`);
    assert.ok(result.data.output.trim(), command);
    return result.data.output;
  }
  const probe = () => db.prepare('SELECT * FROM model_probes WHERE channel_id = 7 AND model = ?').get(model)!;
  return { db, post, cli, requests, scores, probe };
}

test('CLI requires an admin key: a real API token cannot run live tests or edit probes', async t => {
  const { db, post, requests } = fixture(t);
  for (const command of [`token test 3 ${model} --live`, 'channel test 7', 'probe list 7', `probe set 7 ${model} {"enabled":false}`]) {
    assert.equal((await post(command, `sk-${token}`)).status, 401);
  }
  assert.equal((await post('   ')).status, 400);
  assert.equal(requests.length, 0);
  assert.equal(db.prepare('SELECT 1 FROM model_probes').get(), undefined);
});

test('token test simulates by default; only --live visits the selected upstream, without billing', async t => {
  const { db, cli, requests } = fixture(t);
  const output = await cli(`token test 3 ${model}`);
  assert.match(output, /模拟/);
  assert.match(output, /cli-primary/);
  assert.equal(requests.length, 0);
  await cli(`token test 3 ${model} --live`);
  assert.deepEqual(requests, [{ url: 'https://upstream.test/v1/chat/completions', auth: `Bearer ${upstreamKey}`, model: 'chat-native' }]);
  await cli('token test 3 chat-alt --live', false);
  await cli(`token test 999 ${model} --live`, false);
  assert.equal(requests.length, 1);
  assert.equal(db.prepare('SELECT 1 FROM credits').get(), undefined);
  assert.equal(db.prepare('SELECT used_quota FROM tokens WHERE id=3').get()?.used_quota, 0);
});

test('channel test uses the default or explicit model and rejects undeclared models before fetch', async t => {
  const { db, cli, requests } = fixture(t);
  await cli('channel test 7');
  await cli('channel test 7 chat-alt');
  await cli('channel test 7 not-on-channel', false);
  await cli('channel test 999', false);
  assert.deepEqual(requests.map(r => r.model), ['chat-native', 'chat-alt']);
  assert.ok(requests.every(r => r.url === 'https://upstream.test/v1/chat/completions' && r.auth === `Bearer ${upstreamKey}`));
  assert.ok(Number(db.prepare('SELECT test_time FROM channels WHERE id=7').get()?.test_time) > 0);
});

test('probe list/show expose the selected models; set merges patches, validates and preserves existing options', async t => {
  const { db, cli, probe, requests } = fixture(t);
  const list = await cli('probe list 7');
  assert.match(list, /chat-public/);
  assert.match(list, /chat-alt/);
  const set = `probe set 7 ${model}`;
  await cli(`${set} {"enabled":false,"expected_model":"reference-model","direct_min":0.7,"actions":["email"],"mail_to":"ops@example.test"}`);
  await cli(`${set} '{"interval_hours": 6, "enabled": true}'`);
  const saved = probe();
  assert.equal(saved.enabled, 1);
  const config = JSON.parse(String(saved.config_json));
  assert.equal(config.interval_hours, 6);
  assert.equal(config.expected_model, 'reference-model');
  assert.equal(config.direct_min, .7);
  assert.deepEqual(config.actions, ['email']);
  assert.equal(config.mail_to, 'ops@example.test');
  const detail = await cli(`probe show 7 ${model}`);
  assert.match(detail, /reference-model/);
  assert.doesNotMatch(detail, /chat-alt/);
  await cli(`${set} {"interval_hours":1}`, false);
  await cli(`${set} {broken`, false);
  await cli('probe show 7 unknown-model', false);
  await cli('probe list 999', false);
  assert.deepEqual(probe(), saved);
  assert.equal(db.prepare('SELECT count(*) AS n FROM model_probes').get()?.n, 1);
  assert.equal(requests.length, 0);
});

test('probe run requires both enabled config and explicit confirmation before sampling', async t => {
  const { cli, requests, scores, probe } = fixture(t);
  const run = `probe run 7 ${model}`;
  await cli(`probe set 7 ${model} {"enabled":false,"expected_model":"reference-model","direct_min":0.7}`);
  await cli(`${run} --confirm`, false);
  assert.equal(probe().last_started_at, 0);
  await cli(`probe set 7 ${model} {"enabled":true}`);
  await cli(run, false);
  assert.equal(requests.length, 0);
  assert.equal(scores.length, 0);
  await cli(`${run} --confirm`);
  assert.deepEqual(scores, ['/challenges', '/score']);
  assert.deepEqual(requests.map(r => r.model), Array(3).fill('chat-native'));
  assert.equal(JSON.parse(String(probe().last_result_json)).status, 'pass');
  await cli(`${run} --confirm`, false);
  assert.equal(requests.length, 3, '复测冷却期内不能再次收费');
});
