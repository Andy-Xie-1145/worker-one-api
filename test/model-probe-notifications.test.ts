import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ChannelRow, Env } from '../src/types';
import { modelProbeTargetSignature } from '../src/lib/model-probe-config';
import { sendProbeNotifications } from '../src/lib/probe-notifications';

const now = 1_800_000_000;
async function fixture(t: TestContext, actions = ['email', 'webhook']) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const f of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync('migrations/' + f, 'utf8'));
  db.exec(`INSERT INTO channels (id, type, key, name, status, base_url, models)
    VALUES (1,'openai','fake-upstream-key','primary',1,'https://upstream.test/v1','alias')`);
  const channel = db.prepare('SELECT * FROM channels').get() as unknown as ChannelRow;
  const config = {enabled:true, expected_model:'A', direct_min:.6, interval_hours:2, actions};
  db.prepare(`INSERT INTO model_probes (channel_id, model, enabled, config_json, target_signature)
    VALUES (1, 'alias', 1, ?, ?)`).run(JSON.stringify(config), await modelProbeTargetSignature(channel, 'alias'));
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const query = () => db.prepare(sql).all(...args);
    return { bind: (...values: SQLInputValue[]) => prepare(sql, values), first: async () => query()[0] ?? null,
      all: async () => ({results:query()}), run: async () => ({meta:{changes:Number(db.prepare(sql).run(...args).changes)}}) };
  }
  const env = {DB:{prepare}, CACHE:{get: async () => null, put: async () => {}}, MODEL_PROBE_ENABLED:'1',
    RESEND_API_KEY:'private-mail-key', MODEL_PROBE_MAIL_FROM:'from@example.test', MODEL_PROBE_MAIL_TO:'to@example.test',
    MODEL_PROBE_WEBHOOK_URL:'https://hook.example.test/events', MODEL_PROBE_WEBHOOK_SECRET:'a-long-private-secret-to-test-signatures',
  } as unknown as Env;
  const requests: Request[] = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let status = 200;
  globalThis.fetch = (async (url, init) => {
    requests.push(new Request(url, init));
    return new Response('never echo this', {status});
  }) as typeof fetch;
  function record(status: 'pass' | 'suspected', at: number, mail: string | null = null, id = 'incident-1') {
    const result = {status, checked_at: at, reason: status === 'pass' ? 'direct_pass' : 'primary_below_direct_threshold',
      primary_probability: status === 'pass' ? .91 : .21, raw: 'do-not-copy-this'};
    db.prepare('UPDATE model_probes SET incident_id = ?, mail_state = ?, last_result_json = ?')
      .run(status === 'pass' ? null : id, mail, JSON.stringify(result));
  }
  return {db, env, requests, record, respond: (code: number) => { status = code; }};
}

test('signed webhook alerts claim once, retry identical JSON and recover once independently of email', async t => {
  const {env, requests, record, respond} = await fixture(t);
  respond(503);
  record('suspected', now, 'pending');
  await Promise.all([sendProbeNotifications(env, now), sendProbeNotifications(env, now)]);
  assert.equal(requests.length, 1);
  const first = requests[0];
  const body = await first.text();
  const stamp = first.headers.get('X-OneAPI-Timestamp');
  assert.equal(first.redirect, 'error');
  assert.equal(first.headers.get('X-OneAPI-Signature'), 'sha256=' + createHmac('sha256', env.MODEL_PROBE_WEBHOOK_SECRET!)
    .update(`${stamp}.${body}`).digest('hex'));
  assert.equal(first.headers.has('Authorization'), false);
  assert.doesNotMatch(body, /do-not-copy|fake-upstream|private|https:|example.test/);
  assert.deepEqual(JSON.parse(body), {event:'model_probe.suspected', incident_id:'incident-1', channel_id:1, model:'alias',
    expected_model:'A', checked_at:now, reason:'primary_below_direct_threshold', primary_probability:.21});
  respond(200);
  record('suspected', now + 1, 'pending');
  await sendProbeNotifications(env, now + 299);
  assert.equal(requests.length, 1);
  await sendProbeNotifications(env, now + 300);
  assert.equal(await requests[1].text(), body);
  assert.equal(requests[1].headers.get('Idempotency-Key'), first.headers.get('Idempotency-Key'));
  record('pass', now + 600);
  record('pass', now + 900);
  await sendProbeNotifications(env, now + 900);
  await sendProbeNotifications(env, now + 1200);
  assert.equal(requests.length, 3);
  assert.equal((await requests[2].json() as any).event, 'model_probe.recovered');
  assert.notEqual(requests[2].headers.get('Idempotency-Key'), first.headers.get('Idempotency-Key'));
});

test('only a delivered alert authorizes recovery on its own transport; mail retries are idempotent', async t => {
  const {env, requests, record, respond} = await fixture(t);
  record('suspected', now, 'sent');
  record('pass', now + 60);
  respond(500);
  await sendProbeNotifications(env, now + 60);
  respond(200);
  await sendProbeNotifications(env, now + 360);
  await sendProbeNotifications(env, now + 660);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://api.resend.com/emails');
  assert.equal(requests[0].headers.get('Idempotency-Key'), requests[1].headers.get('Idempotency-Key'));
  const text = await requests[0].text();
  assert.match(text, /已恢复/);
  assert.equal(text, await requests[1].text());
});

test('resets, changed credentials, expired attempts and disabled actions do not send stale notifications', async t => {
  const {db, env, requests, record} = await fixture(t);
  record('suspected', now, 'sent');
  db.exec('UPDATE model_probes SET version=version+1, incident_id=NULL, last_result_json=NULL');
  await sendProbeNotifications(env, now);
  record('suspected', now + 10);
  db.exec("UPDATE channels SET key='rotated'");
  await sendProbeNotifications(env, now + 10);
  db.exec("UPDATE channels SET key='fake-upstream-key'");
  record('pass', now + 20);
  record('suspected', now + 30);
  await sendProbeNotifications(env, now + 30 + 23 * 3600);
  db.exec(`UPDATE model_probes SET config_json=json_set(config_json,'$.actions',json('[]')), incident_id=NULL`);
  record('suspected', now + 40, 'sent');
  record('pass', now + 50);
  await sendProbeNotifications(env, now + 50);
  assert.equal(requests.length, 0);
});
