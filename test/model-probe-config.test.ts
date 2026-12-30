import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { Env } from '../src/types';
import api from '../src/routes/api';

function fixture(runtime: Partial<Env> = {}) {
  const db = new DatabaseSync(':memory:');
  for (const name of readdirSync('migrations').filter((file) => file.endsWith('.sql')).sort()) {
    db.exec(readFileSync(`migrations/${name}`, 'utf8'));
  }
  db.exec(`INSERT INTO channels (id, type, key, name, models, model_mapping)
           VALUES (1, 'openai', 'upstream-private-key', 'chat', 'alias, own, jev-latest, mapped-decision, configured',
                   '{"alias":"real-model","mapped-decision":"~typesafe/jev-latest","configured":"custom-decision"}'),
                  (2, 'openai-images', '', 'images', 'own', ''),
                  (3, 'systemone', '', 'decisions', 'own', ''),
                  (4, 'unknown', '', 'unknown', 'own', ''),
                  (5, 'decisions', '', 'decision', 'own', '');
           INSERT INTO options (key, value) VALUES ('DecisionOnlyModels', '["custom-decision"]')`);
  const prepare = (sql: string, values: SQLInputValue[] = []) => ({
    bind: (...params: SQLInputValue[]) => prepare(sql, params),
    first: async () => db.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...values) }),
    run: async () => ({ meta: db.prepare(sql).run(...values) }),
  });
  const env = { ...runtime, DB: { prepare }, ADMIN_KEY: 'admin-test-key' } as unknown as Env;
  const request = (id: number, method = 'GET', body?: unknown, admin = true) => api.request(`/channels/${id}/model-probes`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(admin ? { Authorization: 'Bearer admin-test-key' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, env);
  return { request, db };
}

test('only admins can see probe capabilities for exactly the listed models', async () => {
  const { request } = fixture();
  assert.equal((await request(1, 'GET', undefined, false)).status, 401);
  assert.equal((await request(999)).status, 404);
  const response = await request(1);
  assert.equal(response.status, 200);
  const row = (model: string, upstream_model: string, supported: boolean) => ({
    model, upstream_model, supported, config: null, last_result: null, next_run_at: null, mail_state: null, blocked_until: 0,
  });
  assert.deepEqual(await response.json(), { success: true, message: '', data: { runtime_ready: false,
    runtime_issues: ['全局开关未开启', '评分服务 HTTPS 地址', '评分服务令牌'],
    mail_issues: ['Resend API Key', '发件地址', '收件地址'], webhook_issues: ['Webhook HTTPS 地址', 'Webhook 签名密钥'], models: [
    row('alias', 'real-model', true), row('own', 'own', true), row('jev-latest', 'jev-latest', false),
    row('mapped-decision', '~typesafe/jev-latest', false), row('configured', 'custom-decision', false),
  ] } });
  for (const id of [2, 3, 4, 5]) {
    const { data } = await (await request(id)).json();
    assert.deepEqual(data.models, [row('own', 'own', false)], `channel ${id}`);
  }
});

test('admins can save and reload a disabled draft for one listed model without enabling others', async () => {
  const { request } = fixture();
  const draft = { model: 'alias', config: { enabled: false, expected_model: '  target  ', direct_min: 0 } };
  assert.equal((await request(1, 'PUT', draft, false)).status, 401);
  assert.equal((await request(1, 'PUT', draft)).status, 200);
  const { data } = await (await request(1)).json();
  assert.deepEqual(data.models[0], {
    model: 'alias', upstream_model: 'real-model', supported: true,
    config: { enabled: false, actions: [], expected_model: 'target', fallback_models: [], direct_min: 0,
      fallback_min: null, concentration_min: null, concentration_max_models: null, interval_hours: 2 },
    last_result: null, next_run_at: null, mail_state: null, blocked_until: 0,
  });
  assert.equal(data.models[1].config, null);
});

const calibratedConfig = {
  enabled: true,
  expected_model: 'target',
  fallback_models: ['backup-z', 'backup-a'],
  direct_min: 0.8,
  fallback_min: 0.4,
  concentration_min: 0.9,
  concentration_max_models: 3,
  interval_hours: 4,
};

test('old rows default to observation only; action sets are validated and normalized before persistence', async () => {
  const { request, db } = fixture();
  const save = (actions?: unknown) => request(1, 'PUT', { model: 'alias', config: { ...calibratedConfig, actions } });
  for (const invalid of [null, 0, 'email', {}, ['mail'], ['email', 'email'], [true], ['degrade', null]]) {
    assert.equal((await save(invalid)).status, 400, JSON.stringify(invalid));
  }
  const current = async () => (await (await request(1)).json()).data.models[0];
  assert.equal((await save()).status, 200);
  db.prepare('UPDATE model_probes SET config_json = ?').run(JSON.stringify(calibratedConfig));
  assert.deepEqual((await current()).config.actions, []);
  assert.equal((await save(['degrade', 'email', 'webhook'])).status, 200);
  assert.deepEqual((await current()).config.actions, ['email', 'webhook', 'degrade']);
  db.exec(`UPDATE model_probes SET blocked_until = 4102444800, last_result_json = '{"status":"suspected","reason":"unexpected_top_model","checked_at":2010}'`);
  assert.equal((await current()).blocked_until, 4102444800);
  assert.equal((await save([])).status, 200);
  assert.equal((await current()).blocked_until, 0);
});

test('idempotent saves preserve safe result metadata, but a changed destination clears it', async () => {
  const { request, db } = fixture();
  assert.equal((await request(1, 'PUT', { model: 'alias', config: calibratedConfig })).status, 200);
  const result = {
    status: 'suspected', reason: 'unexpected_model', checked_at: 2010, prediction: 'another-model',
    primary_probability: 0.15, concentration_count: 2, candidates: [{ model: 'another-model', probability: 0.85 }],
    bank_version: 'bank-v1', model_version: 'classifier-v2',
  };
  db.prepare(`UPDATE model_probes SET last_started_at = 2000, next_run_at = 16400,
    last_result_json = ?, mail_state = 'sent', mail_payload = 'private-mail-contents' WHERE model = 'alias'`)
    .run(JSON.stringify({ ...result, candidates: [{ ...result.candidates[0], sample: 'private-candidate-sample' }],
      raw_samples: ['private-sample'] }));
  const getRow = async () => {
    const response = await request(1);
    const raw = await response.text();
    assert.doesNotMatch(raw, /target_signature|upstream-private-key|private-mail-contents|private-sample|private-candidate-sample/);
    return JSON.parse(raw).data.models[0];
  };
  const sameConfig = { ...calibratedConfig, expected_model: ' target ', fallback_models: ['backup-a', 'backup-z'] };
  assert.equal((await request(1, 'PUT', { model: 'alias', config: sameConfig })).status, 200);
  const kept = await getRow();
  assert.deepEqual(kept.last_result, result);
  assert.equal(kept.mail_state, 'sent');
  assert.equal(kept.next_run_at, 16400);

  db.exec(`UPDATE channels SET model_mapping = '{"alias":"new-target"}' WHERE id = 1`);
  assert.equal((await getRow()).last_result, null);
  assert.equal((await request(1, 'PUT', { model: 'alias', config: sameConfig })).status, 200);
  const cleared = await getRow();
  assert.equal(cleared.upstream_model, 'new-target');
  assert.equal(cleared.last_result, null);
  assert.equal(cleared.mail_state, null);
  assert.equal(cleared.next_run_at, 16400);
});

test('enabling a probe requires usable strict thresholds and never targets unlisted or non-text models', async () => {
  const { request } = fixture();
  const invalidConfigs = [
    { direct_min: 1 }, { direct_min: '0.8' }, { direct_min: null }, { direct_min: 80 },
    { expected_model: '  ' }, { expected_model: 'x'.repeat(257) },
    { fallback_min: null }, { concentration_min: 1 }, { concentration_max_models: 2 },
    { concentration_max_models: 3.5 }, { interval_hours: 1 }, { fallback_models: ['backup', ' backup '] },
    { fallback_models: [' target '] }, { fallback_models: Array.from({ length: 33 }, (_, i) => `backup-${i}`) },
  ];
  for (const config of invalidConfigs) {
    const res = await request(1, 'PUT', { model: 'alias', config: { ...calibratedConfig, ...config } });
    assert.equal(res.status, 400, JSON.stringify(config));
  }
  for (const model of ['real-model', 'not-listed', 'jev-latest', 'mapped-decision', 'configured']) {
    assert.equal((await request(1, 'PUT', { model, config: calibratedConfig })).status, 400, model);
  }
  for (const id of [2, 3, 4, 5]) {
    assert.equal((await request(id, 'PUT', { model: 'own', config: calibratedConfig })).status, 400, `channel ${id}`);
  }
  assert.equal((await request(1, 'PUT', { model: 'alias', config: calibratedConfig, padding: 'x'.repeat(65000 + 536) })).status, 413);
  const { data } = await (await request(1)).json();
  assert.equal(data.models[0].config, null);
  const direct = { enabled: true, expected_model: 'target', direct_min: 0 };
  assert.equal((await request(1, 'PUT', { model: 'alias', config: direct })).status, 200);
});

test('edits and disable/enable toggles preserve the scheduling floor from the last start', async () => {
  const { request, db } = fixture();
  const save = async (config: typeof calibratedConfig) => {
    assert.equal((await request(1, 'PUT', { model: 'alias', config })).status, 200);
    return (await (await request(1)).json()).data.models[0];
  };
  await save(calibratedConfig);
  db.exec(`UPDATE model_probes SET last_started_at = 2000, next_run_at = 16400, mail_state = 'sent',
    last_result_json = '{"status":"suspected","reason":"unexpected_top_model","checked_at":2010}' WHERE model = 'alias'`);
  const changed = await save({ ...calibratedConfig, direct_min: 0.81 });
  assert.equal(changed.last_result, null);
  assert.equal(changed.mail_state, null);
  assert.equal(changed.next_run_at, 16400);
  assert.equal((await save({ ...calibratedConfig, enabled: false })).next_run_at, null);
  assert.equal((await save({ ...calibratedConfig, interval_hours: 6 })).next_run_at, 23600);
  assert.equal((await save({ ...calibratedConfig, interval_hours: 2 })).next_run_at, 9200);
  db.exec(`UPDATE model_probes SET config_json = 'malformed' WHERE model = 'alias'`);
  assert.equal((await save(calibratedConfig)).next_run_at, 16400);
});

test('admin can override one model recipient, reject a list, and clear the override', async () => {
  const { request } = fixture();
  const save = (mail_to: string) => request(1, 'PUT', { model: 'alias', config: { enabled: false, mail_to } });
  assert.equal((await save('one@example.test,two@example.test')).status, 400);
  assert.equal((await save('  one@example.test  ')).status, 200);
  let models = (await (await request(1)).json()).data.models;
  assert.equal(models[0].config.mail_to, 'one@example.test');
  assert.equal(models[1].config, null);
  assert.equal((await save('')).status, 200);
  models = (await (await request(1)).json()).data.models;
  assert.equal(models[0].config.mail_to, undefined);
});

test('runtime readiness reflects the scheduler setup without exposing any bindings', async () => {
  const { request } = fixture({
    MODEL_PROBE_ENABLED: '1', LMFPD_SCORER_URL: 'https://scorer.example', LMFPD_SCORER_TOKEN: 'private-scorer-token',
    RESEND_API_KEY: 'private-resend-key', MODEL_PROBE_MAIL_FROM: 'ops@example.com', MODEL_PROBE_MAIL_TO: 'admin@example.com',
  });
  const response = await request(1);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const raw = await response.text();
  assert.equal(JSON.parse(raw).data.runtime_ready, true);
  assert.deepEqual(JSON.parse(raw).data.mail_issues, []);
  assert.doesNotMatch(raw, /scorer\.example|private-scorer-token|private-resend-key|example\.com/);
});

test('missing notification bindings do not prevent scoring', async () => {
  const { request } = fixture({ MODEL_PROBE_ENABLED: '1', LMFPD_SCORER_URL: 'https://scorer.example', LMFPD_SCORER_TOKEN: 'test-token' });
  const { data } = await (await request(1)).json();
  assert.equal(data.runtime_ready, true);
  assert.deepEqual(data.runtime_issues, []);
  assert.ok(data.mail_issues.length && data.webhook_issues.length);
});
