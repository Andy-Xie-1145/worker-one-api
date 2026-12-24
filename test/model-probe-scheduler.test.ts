import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { ChannelRow, Env } from '../src/types';
import { modelProbeTargetSignature } from '../src/lib/model-probe-config';
import { runModelProbeTick } from '../src/lib/model-probe-scheduler';
import type { FingerprintAnalysis } from '../src/lib/model-probe-sample';

const start = 1_800_000_000;
const twoHours = 7_200;
const rules = {
  enabled: true, expected_model: 'A', fallback_models: ['B'], direct_min: .6, fallback_min: .15,
  concentration_min: .85, concentration_max_models: 4, interval_hours: 2,
};
const scored = (...entries: [string, number][]): FingerprintAnalysis => ({
  decision: 'scored', probability_status: 'reference_calibrated', prediction: entries[0][0],
  results: entries.map(([model, probability]) => ({model, probability})), model_version: 'test',
});

async function setup() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'));
  db.exec(`INSERT INTO channels (id, type, key, name, status, base_url, models, model_mapping)
    VALUES (1,'openai','fake-upstream-key','primary',1,'https://upstream.test/v1','alias, other','{"alias":"up-A"}');`);
  const channel = db.prepare('SELECT * FROM channels WHERE id=1').get() as unknown as ChannelRow;
  const insert = db.prepare('INSERT INTO model_probes (channel_id,model,enabled,config_json,target_signature) VALUES (1,?,?,?,?)');
  for (const model of ['alias','other']) insert.run(model, model === 'alias' ? 1 : 0, JSON.stringify({...rules, enabled:model === 'alias'}), await modelProbeTargetSignature(channel, model));
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const query = () => db.prepare(sql).all(...args);
    return {
      bind: (...binds: SQLInputValue[]) => prepare(sql, binds),
      first: async () => query()[0] ?? null,
      all: async () => ({results: query()}),
      run: async () => ({meta: {changes: Number(db.prepare(sql).run(...args).changes)}}),
    };
  }
  const env = {
    DB: {prepare}, CACHE: {get: async () => null, put: async () => {}},
    MODEL_PROBE_ENABLED:'1', LMFPD_SCORER_URL:'https://scorer.test', LMFPD_SCORER_TOKEN:'scorer-secret',
    RESEND_API_KEY:'test-only-mail-key', MODEL_PROBE_MAIL_FROM:'sender@example.test', MODEL_PROBE_MAIL_TO:'receiver@example.test',
  } as unknown as Env;
  const state = () => {
    const row = db.prepare("SELECT * FROM model_probes WHERE model='alias'").get() as Record<string, any>;
    return { ...row, result: JSON.parse(row.last_result_json ?? 'null') } as Record<string, any>;
  };
  return {db, env, state};
}

test('scheduled probes claim each channel/model atomically and never spend twice within 2h', async (t) => {
  const { db, env, state } = await setup(); t.after(() => db.close());
  const calls: string[] = [];
  const sample = async (_env: Env, channel: ChannelRow, model: string) => { calls.push(`${channel.id}/${model}`); return scored(['A', .8], ['B', .2]); };
  await runModelProbeTick({...env, MODEL_PROBE_ENABLED: '0'}, sample, start);
  assert.deepEqual(calls, []);
  await Promise.all([runModelProbeTick(env, sample, start), runModelProbeTick(env, sample, start)]);
  await runModelProbeTick(env, sample, start + twoHours - 1);
  assert.deepEqual(calls, ['1/alias']);
  assert.equal(state().result.status, 'pass');
  assert.equal(state().next_run_at, start + twoHours);
  await runModelProbeTick(env, sample, start + twoHours);
  assert.deepEqual(calls, ['1/alias', '1/alias']);
});

test('scheduled verdict uses strict thresholds, full concentration including ties, and exact IDs', async (t) => {
  const { db, env, state } = await setup(); t.after(() => db.close());
  const cases = [
    [scored(['A', .6], ['B', .4]), 'suspected', 'primary_below_direct_threshold', undefined],
    [scored(['B', .66], ['A', .20], ['X', .14]), 'pass', 'fallback_pass', 2],
    [scored(['B', .60], ['A', .25], ['X', .15]), 'suspected', 'unapproved_concentration_member', 3],
    [scored(['B', .69], ['A', .16], ['X', .15]), 'suspected', 'unapproved_concentration_member', 3],
    [scored(['B', .60], ['A', .25000000000001], ['X', .14999999999999]), 'pass', 'fallback_pass', 2],
    [scored(['B', .60], ['A', .20], ['X', .20]), 'suspected', 'unapproved_concentration_member', 3],
    [scored(['B', .72], ['A', .15], ['X', .13]), 'suspected', 'primary_below_fallback_threshold', 2],
    [scored(['B', .5], ['A', .5]), 'inconclusive', 'tie_for_first', undefined],
    [scored(['B', .9], ['a', .1]), 'inconclusive', 'expected_model_absent', undefined],
    [scored(['X', .6], ['B', .21], ['A', .19]), 'suspected', 'unexpected_top_model', undefined],
    [{...scored(['A', .8], ['B', .2]), probability_status:'unavailable'}, 'inconclusive', 'missing_calibrated_probabilities', undefined],
    [scored(['A', .8], ['A', .2]), 'inconclusive', 'invalid_distribution', undefined],
    [scored(['B', .45], ['A', .2], ['X', .18], ['Y', .17]), 'suspected', 'too_diffuse', 4],
  ] as const;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, {status: 200}));
  for (let i=0;i<cases.length;i++) {
    const [analysis, status, reason, count] = cases[i];
    await runModelProbeTick(env, async () => analysis, start + i * twoHours);
    assert.equal(state().result?.status, status, `case ${i}`);
    assert.equal(state().result?.reason, reason, `case ${i}`);
    assert.equal(state().result?.concentration_count, count, `case ${i}`);
  }
});

test('two valid suspicions email once, repeat a failed Resend attempt with the same body/key, and reset on pass', async (t) => {
  const { db, env, state } = await setup(); t.after(() => db.close());
  const mails: Array<{key: string|null; body: string}> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.resend.com/emails');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), 'Bearer test-only-mail-key');
    mails.push({key: headers.get('Idempotency-Key'), body: String(init.body)});
    return new Response(null, {status: mails.length === 1 ? 503 : 200});
  });
  const suspicious = async () => scored(['X', .8], ['A', .2]);
  await runModelProbeTick(env, suspicious, start);
  await runModelProbeTick(env, async () => null, start + twoHours);
  assert.equal(state().failure_streak, 1);
  assert.equal(mails.length, 0);
  await runModelProbeTick(env, suspicious, start + 2*twoHours);
  assert.equal(mails.length, 1);
  assert.equal(state().mail_state, 'pending');
  assert.doesNotMatch(mails[0].body, /fake-upstream-key|scorer-secret/);
  await Promise.all([runModelProbeTick(env, suspicious, start + 2*twoHours + 300), runModelProbeTick(env, suspicious, start + 2*twoHours + 300)]);
  assert.equal(mails.length, 2);
  assert.deepEqual(mails[1], mails[0]);
  assert.equal(state().mail_state, 'sent');
  await runModelProbeTick(env, suspicious, start + 3*twoHours);
  assert.equal(mails.length, 2);
  await runModelProbeTick(env, async () => scored(['A', .82], ['B', .18]), start + 4*twoHours);
  assert.equal(state().failure_streak, 0);
  assert.equal(state().mail_state, null);
  await runModelProbeTick(env, suspicious, start + 5*twoHours);
  await runModelProbeTick(env, suspicious, start + 6*twoHours);
  assert.equal(mails.length, 3);
  assert.notEqual(mails[2].key, mails[0].key);
});

test('a changed detector never combines its evidence with a prior version through an inconclusive round', async (t) => {
  const { db, env, state } = await setup(); t.after(() => db.close());
  const mails = t.mock.method(globalThis, 'fetch', async () => new Response(null, {status: 200}));
  const first = {...scored(['X', .8], ['A', .2]), bank_version: 'bank-1'};
  const next = {...first, bank_version: 'bank-2'};
  await runModelProbeTick(env, async () => first, start);
  await runModelProbeTick(env, async () => null, start + twoHours);
  await runModelProbeTick(env, async () => next, start + 2 * twoHours);
  assert.equal(state().failure_streak, 1);
  assert.equal(mails.mock.callCount(), 0);
  await runModelProbeTick(env, async () => next, start + 3 * twoHours);
  assert.equal(mails.mock.callCount(), 1);
});

test('a mapping change discards an in-flight old result and resets failed-round history', async (t) => {
  const { db, env, state } = await setup(); t.after(() => db.close());
  const unexpected = scored(['X', .8], ['A', .2]);
  await runModelProbeTick(env, async () => unexpected, start);
  assert.equal(state().failure_streak, 1);
  await runModelProbeTick(env, async () => {
    db.exec(`UPDATE channels SET model_mapping='{"alias":"up-new"}' WHERE id=1`);
    return unexpected;
  }, start + twoHours);
  assert.equal(state().result.checked_at, start);
  await runModelProbeTick(env, async () => unexpected, start + 2*twoHours);
  assert.equal(state().failure_streak, 1);
  assert.equal(state().mail_state, null);
});
