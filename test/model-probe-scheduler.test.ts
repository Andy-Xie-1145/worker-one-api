import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { ChannelRow, Env } from '../src/types';
import { modelProbeTargetSignature } from '../src/lib/model-probe-config';
import { runManualProbe, runModelProbeTick } from '../src/lib/model-probe-scheduler';
import type { FingerprintAnalysis } from '../src/lib/model-probe-sample';

const start = 1_800_000_000;
const twoHours = 7_200;
const recheck = 900;
const rules = {
  enabled: true, expected_model: 'A', fallback_models: ['B'], direct_min: .6, fallback_min: .15,
  concentration_min: .85, concentration_max_models: 4, interval_hours: 2,
};
const scored = (...entries: [string, number][]): FingerprintAnalysis => ({
  decision: 'scored', probability_status: 'reference_calibrated', prediction: entries[0][0],
  results: entries.map(([model, probability]) => ({model, probability})), model_version: 'test',
});

async function setup(actions: string[] = []) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'));
  db.exec(`INSERT INTO channels (id, type, key, name, status, base_url, models, model_mapping)
    VALUES (1,'openai','fake-upstream-key','primary',1,'https://upstream.test/v1','alias, other','{"alias":"up-A"}');`);
  const channel = db.prepare('SELECT * FROM channels WHERE id=1').get() as unknown as ChannelRow;
  const insert = db.prepare('INSERT INTO model_probes (channel_id,model,enabled,config_json,target_signature) VALUES (1,?,?,?,?)');
  for (const model of ['alias','other']) insert.run(model, model === 'alias' ? 1 : 0, JSON.stringify({...rules, actions, enabled:model === 'alias'}), await modelProbeTargetSignature(channel, model));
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

test('scheduled probes claim each channel/model atomically and use the configured interval on pass', async (t) => {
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
  const { db, env, state } = await setup(['email']); t.after(() => db.close());
  const mails: Array<{key: string|null; body: string}> = [];
  const recoveries: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.resend.com/emails');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), 'Bearer test-only-mail-key');
    const key = headers.get('Idempotency-Key');
    if (key?.endsWith('/recovered')) {
      recoveries.push(key);
      return new Response(null, {status: 200});
    }
    mails.push({key, body: String(init.body)});
    return new Response(null, {status: mails.length === 1 ? 503 : 200});
  });
  const suspicious = async () => scored(['X', .8], ['A', .2]);
  await runModelProbeTick(env, suspicious, start);
  assert.equal(state().failure_streak, 1);
  assert.equal(mails.length, 0);
  await runModelProbeTick(env, suspicious, start + 2*twoHours);
  assert.equal(mails.length, 1);
  assert.deepEqual(JSON.parse(mails[0].body).to, ['receiver@example.test']);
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
  assert.deepEqual(recoveries, [mails[0].key + '/recovered']);
  await runModelProbeTick(env, suspicious, start + 5*twoHours);
  await runModelProbeTick(env, suspicious, start + 6*twoHours);
  assert.equal(mails.length, 3);
  assert.notEqual(mails[2].key, mails[0].key);
});

test('the model-specific mailbox receives both notices even with no global recipient', async (t) => {
  for (const globalRecipient of [undefined, 'global@example.test']) {
    const { db, env } = await setup(['email']); t.after(() => db.close());
    env.MODEL_PROBE_MAIL_TO = globalRecipient;
    db.prepare("UPDATE model_probes SET config_json = json_set(config_json, '$.mail_to', ?) WHERE model = 'alias'")
      .run('model@example.test');
    const notices: { to: string[]; key: string | null }[] = [];
    const send = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      notices.push({ to: JSON.parse(String(init.body)).to, key: new Headers(init.headers).get('Idempotency-Key') });
      return new Response(null, { status: 200 });
    });
    try {
      await runModelProbeTick(env, suspicious, start);
      await runModelProbeTick(env, suspicious, start + recheck);
      await runModelProbeTick(env, healthy, start + recheck + twoHours);
      assert.deepEqual(notices.map(n => n.to), [['model@example.test'], ['model@example.test']]);
      assert.equal(notices[1].key, `${notices[0].key}/recovered`);
    } finally { send.mock.restore(); }
  }
});

test('a changed detector never combines its evidence with a prior version', async (t) => {
  const { db, env, state } = await setup(['email']); t.after(() => db.close());
  const mails = t.mock.method(globalThis, 'fetch', async () => new Response(null, {status: 200}));
  const first = {...scored(['X', .8], ['A', .2]), bank_version: 'bank-1'};
  const next = {...first, bank_version: 'bank-2'};
  await runModelProbeTick(env, async () => first, start);
  await runModelProbeTick(env, async () => next, start + recheck);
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

const suspicious = async () => scored(['X', .8], ['A', .2]);
const healthy = async () => scored(['A', .8], ['B', .2]);

test('first suspicion schedules one 15-min confirmation; inconclusive and pass both end the attempt', async (t) => {
  const { db, env, state } = await setup(); t.after(() => db.close());
  const sample = t.mock.fn(suspicious);
  await runModelProbeTick(env, sample, start);
  assert.equal(state().next_run_at, start + recheck);
  await runModelProbeTick(env, sample, start + recheck - 1);
  assert.equal(sample.mock.callCount(), 1);
  await runModelProbeTick(env, async () => null, start + recheck);
  assert.equal(state().failure_streak, 0);
  assert.equal(state().next_run_at, start + recheck + twoHours);
  await runModelProbeTick(env, sample, start + recheck + twoHours);
  assert.equal(state().failure_streak, 1);
  assert.equal(state().incident_id, null);
  await runModelProbeTick(env, healthy, start + 2 * recheck + twoHours);
  assert.equal(state().failure_streak, 0);
  assert.equal(state().next_run_at, start + 2 * recheck + 2 * twoHours);
});

test('email is opt-in and optional; silent incidents persist until pass, without blocking routing', async (t) => {
  const fetches = t.mock.method(globalThis, 'fetch', async () => new Response(null, {status: 200}));
  for (const actions of [[], ['email']]) {
    const { db, env, state } = await setup(actions); t.after(() => db.close());
    if (actions.length) delete env.RESEND_API_KEY;
    await runModelProbeTick(env, suspicious, start);
    await runModelProbeTick(env, suspicious, start + recheck);
    const id = state().incident_id;
    assert.ok(id);
    assert.equal(state().mail_state, null);
    assert.equal(state().mail_payload, null);
    assert.equal(state().blocked_until, 0);
    assert.equal(state().next_run_at, start + recheck + twoHours);
    await runModelProbeTick(env, suspicious, start + recheck + twoHours);
    assert.equal(state().incident_id, id);
    await runModelProbeTick(env, healthy, start + recheck + 2 * twoHours);
    assert.equal(state().incident_id, null);
  }
  assert.equal(fetches.mock.callCount(), 0);
});

test('degrade blocks for 30min and checks once after 15min; only a pass lifts the block early', async (t) => {
  for (const check of [healthy, suspicious, async () => null]) {
    const { db, env, state } = await setup(['degrade']); t.after(() => db.close());
    await runModelProbeTick(env, suspicious, start);
    assert.equal(state().blocked_until, 0);
    await runModelProbeTick(env, suspicious, start + recheck);
    const id = state().incident_id;
    assert.ok(id);
    assert.equal(state().blocked_until, start + 3 * recheck);
    assert.equal(state().next_run_at, start + 2 * recheck);
    await runModelProbeTick(env, check, start + 2 * recheck);
    assert.equal(state().next_run_at, start + 2 * recheck + twoHours);
    if (check === healthy) {
      assert.equal(state().blocked_until, 0);
      assert.equal(state().incident_id, null);
    } else {
      assert.equal(state().blocked_until, start + 3 * recheck);
      await runModelProbeTick(env, suspicious, start + 2 * recheck + twoHours);
      assert.equal(state().incident_id, id);
      assert.ok(state().blocked_until <= start + 3 * recheck);
    }
  }
});

test('manual testing requires an enabled probe and claims the same single-flight lease with a 60s floor', async (t) => {
  const { db, env, state } = await setup(['degrade']); t.after(() => db.close());
  let now = start;
  t.mock.method(Date, 'now', () => now * 1000);
  const sample = t.mock.fn(suspicious);
  await assert.rejects(runManualProbe(env, sample, 1, 'other'));
  await assert.rejects(runManualProbe({...env, MODEL_PROBE_ENABLED:'0'}, sample, 1, 'alias'));
  assert.equal(sample.mock.callCount(), 0);
  const attempts = await Promise.allSettled([runManualProbe(env, sample, 1, 'alias'), runManualProbe(env, sample, 1, 'alias')]);
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
  assert.equal(sample.mock.callCount(), 1);
  now += 59;
  await assert.rejects(runManualProbe(env, sample, 1, 'alias'));
  now++;
  await runManualProbe(env, async () => {
    now += 61;
    await assert.rejects(runManualProbe(env, sample, 1, 'alias'));
    return suspicious();
  }, 1, 'alias');
  assert.equal(sample.mock.callCount(), 1);
  assert.ok(state().incident_id);
  await runManualProbe(env, healthy, 1, 'alias');
  assert.equal(state().blocked_until, 0);
  assert.equal(state().incident_id, null);
  assert.equal(state().next_run_at, now + twoHours);
});
