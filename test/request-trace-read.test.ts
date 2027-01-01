import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index';

const db = new DatabaseSync(':memory:');
for (const f of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${f}`, 'utf8'));
const d1 = {
  prepare(sql: string) {
    const statement = (args: any[] = []): any => ({ bind: (...values: any[]) => statement(values), _exec: () => db.prepare(sql).all(...args) });
    return statement();
  },
  async batch(stmts: any[]) { return stmts.map(s => ({ success: true, results: s._exec() })); },
};
const env = { DB: d1, ADMIN_KEY: 'admin', CACHE: { get: async () => null, put: async () => {}, delete: async () => {} }, ASSETS: { fetch: async () => new Response('spa') } } as never;
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
async function get(path: string, auth = true) {
  return worker.fetch(new Request(`https://example.test/api/request-traces/${path}`, { headers: auth ? { Authorization: 'Bearer admin' } : {} }), env, { waitUntil() {}, passThroughOnException() {} } as never);
}
const unauthorized = await get(id, false);
assert.equal(unauthorized.status, 401);
assert.equal(unauthorized.headers.get('cache-control'), 'no-store');
assert.equal((await get('invalid')).status, 400);
assert.equal((await get(id)).status, 404);
db.exec(`INSERT INTO channels(id,name,key) VALUES(1,'A','secret-key'),(2,'B','secret-key');
  INSERT INTO relay_events(request_id,trace_protocol,trace_kind,model_name,channel_id,status,attempt,stage,error_code,error_text) VALUES
  ('${id}','openai','stream','model',2,200,2,'stream','stream_interrupted','secret-message'),
  ('${id}','openai','attempt','model',1,429,1,'upstream','untrusted-secret','secret-message'),
  ('${id}','openai','terminal','model',1,429,1,'upstream','all_channels_failed','secret-message');
  INSERT INTO logs(request_id,trace_protocol,trace_attempt,trace_outcome,type,model_name,channel_id,quota,prompt_tokens,completion_tokens,content)
  VALUES('${id}','openai',2,'gateway_finished',2,'model',2,500000,3,4,'secret-content');`);
let response = await get(id.toUpperCase());
assert.equal(response.status, 200);
assert.equal(response.headers.get('cache-control'), 'no-store');
let payload: any = await response.json();
assert.equal(payload.data.request_id, id);
assert.equal(payload.data.attempts.length, 2);
assert.equal(payload.data.attempts[0].status, 429);
assert.equal(payload.data.attempts[0].error_code, null);
assert.equal(payload.data.attempts[0].elapsed_scope, 'attempt');
assert.equal(payload.data.attempts[1].channel.name, 'B');
assert.equal(payload.data.attempts[1].elapsed_scope, 'request');
assert.equal(payload.data.outcome.kind, 'stream_failed');
assert.equal(payload.data.settlement.cost_usd, 1);
assert.equal(payload.data.settlement.attempt, 2);
assert.doesNotMatch(JSON.stringify(payload), /secret/);
db.exec(`UPDATE logs SET trace_outcome='client_cancelled' WHERE request_id='${id}'; DELETE FROM channels WHERE id=2;`);
payload = await (await get(id)).json();
assert.equal(payload.data.outcome.kind, 'client_cancelled');
assert.equal(payload.data.settlement.channel.name, '2');
db.exec(`DELETE FROM logs; DELETE FROM relay_events WHERE trace_kind='stream';`);
payload = await (await get(id)).json();
assert.equal(payload.data.outcome.kind, 'failed');
assert.equal(payload.data.attempts.length, 1);
const now = Math.floor(Date.now() / 1000);
db.exec(`DELETE FROM relay_events; INSERT INTO inflight_requests(request_id,model_name,protocol,stream,phase,started_at) VALUES('${id}','model','openai',0,'route',${now - 301});`);
assert.equal((await get(id)).status, 404);
db.exec(`UPDATE inflight_requests SET stream=1,phase='stream',started_at=${now - 301};`);
payload = await (await get(id)).json();
assert.equal(payload.data.active, true);
assert.equal(payload.data.inflight.phase, 'stream');
assert.equal(payload.data.outcome.kind, 'unknown');
db.exec(`INSERT INTO logs(type,model_name) VALUES(2,'historical');`);
for (const table of ['logs', 'relay_events']) {
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE request_id = ?`).all(id);
  assert.match(JSON.stringify(plan), new RegExp(`idx_${table}_request_id`));
}
const orderedPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM relay_events WHERE request_id = ? AND trace_kind IN ('attempt', 'skip', 'stream') ORDER BY attempt, id LIMIT 101`).all(id);
assert.match(JSON.stringify(orderedPlan), /idx_relay_events_request_id/);
assert.doesNotMatch(JSON.stringify(orderedPlan), /TEMP B-TREE/);
for (let i = 0; i < 101; i++) db.prepare(`INSERT INTO relay_events(request_id,trace_kind,attempt) VALUES(?,'attempt',?)`).run(id, i);
db.prepare(`INSERT INTO relay_events(request_id,trace_kind,status,error_code) VALUES(?,'terminal',502,'all_channels_failed')`).run(id);
payload = await (await get(id)).json();
assert.equal(payload.data.attempts.length, 100);
assert.equal(payload.data.attempts_truncated, true);
assert.deepEqual(payload.data.outcome, { kind: 'failed', status: 502, error_code: 'all_channels_failed' });
const originalBatch = d1.batch;
d1.batch = async () => { throw new Error('database unavailable'); };
const unavailable = await get(id);
assert.equal(unavailable.status, 500);
assert.doesNotMatch(await unavailable.text(), /database unavailable/);
d1.batch = originalBatch;
console.log('request trace read tests passed');
