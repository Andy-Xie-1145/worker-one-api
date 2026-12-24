import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { applyCredit, applyCreditGated, reconcile } from '../src/lib/ledger';

function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  db.exec("INSERT INTO users(id,username,password,quota) VALUES(1,'ledger-test','x',100); INSERT INTO credits(user_id,delta,reason,ref,balance_after,created_at) VALUES(1,100,'grant','opening',100,0); CREATE TABLE side_effect(value INTEGER NOT NULL); INSERT INTO side_effect VALUES(0)");
  const stmt = (sql: string, binds: any[] = []): any => {
    const exec = () => db.prepare(sql).all(...binds);
    return { bind: (...args: any[]) => stmt(sql, args), _exec: exec,
      first: async () => exec()[0] ?? null, all: async () => ({ results: exec() }), run: async () => ({ results: exec() }) };
  };
  const env: any = { DB: { prepare: stmt, batch: async (statements: any[]) => {
    db.exec('BEGIN');
    try { const out = statements.map(s => ({ results: s._exec() })); db.exec('COMMIT'); return out; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } } };
  const balance = () => (db.prepare('SELECT quota FROM users WHERE id=1').get() as any).quota;
  return { db, env, balance };
}

const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);
test('ledger insert failure leaves balance and side effects unchanged', async () => {
  const { db, env, balance } = fixture();
  db.exec("CREATE TRIGGER reject_credit BEFORE INSERT ON credits BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END");
  await assert.rejects(applyCredit(env, { userId: 1, delta: -20, reason: 'consume', ref: 'failure', also: [env.DB.prepare('UPDATE side_effect SET value=value+1')] }), /injected/);
  assert.equal(balance(), 100);
  assert.deepEqual(await reconcile(env), []);
});
test('side effect failure rolls back ledger and balance', async () => {
  const { env, balance } = fixture();
  await assert.rejects(applyCredit(env, { userId: 1, delta: -20, reason: 'consume', ref: 'failure', also: [env.DB.prepare('INSERT INTO side_effect VALUES(NULL)')] }));
  assert.equal(balance(), 100);
  assert.deepEqual(await reconcile(env), []);
});
test('guard rejection and missing user do not execute side effects', async () => {
  const { db, env, balance } = fixture();
  const also = [env.DB.prepare('UPDATE side_effect SET value=value+1')];
  assert.deepEqual(await applyCredit(env, { userId: 1, delta: -101, reason: 'consume', ref: 'guard', also }), { ok: false, reason: 'insufficient', balance: 100 });
  assert.deepEqual(await applyCredit(env, { userId: 2, delta: 10, reason: 'grant', ref: 'missing', also }), { ok: false, reason: 'no_such_user' });
  assert.equal(balance(), 100);
  assert.equal((db.prepare('SELECT value FROM side_effect').get() as any).value, 0);
});
test('same-ref settlement/refund race applies one balance change', async () => {
  const { db, env, balance } = fixture();
  const results = await Promise.all([
    applyCredit(env, { userId: 1, delta: -120, guard: false, reason: 'consume', ref: 'fin:race', also: [env.DB.prepare('UPDATE side_effect SET value=value+1')] }),
    applyCredit(env, { userId: 1, delta: 20, reason: 'refund', ref: 'fin:race', also: [env.DB.prepare('UPDATE side_effect SET value=value+1')] }),
  ]);
  assert.equal(results.filter(r => r.ok && r.duplicate).length, 1);
  assert.equal(balance(), -20);
  assert.equal((db.prepare('SELECT value FROM side_effect').get() as any).value, 1);
  assert.deepEqual(await reconcile(env), []);
});
test('empty refs allow repeated credits and zero-delta settlement keeps side effects', async () => {
  const { env, balance } = fixture();
  await applyCredit(env, { userId: 1, delta: 10, reason: 'adjust' });
  await applyCredit(env, { userId: 1, delta: 10, reason: 'adjust' });
  const result = await applyCredit(env, { userId: 1, delta: 0, reason: 'consume', ref: 'zero' });
  assert.deepEqual(result, { ok: true, balance: 120 });
  assert.equal(balance(), 120);
  assert.deepEqual(await reconcile(env), []);
});
test('unrelated UNIQUE errors are not mistaken for duplicate credit refs', async () => {
  const { db, env, balance } = fixture();
  db.exec('CREATE UNIQUE INDEX side_unique ON side_effect(value)');
  await assert.rejects(applyCredit(env, { userId: 1, delta: -20, reason: 'consume', ref: 'unique-side', also: [env.DB.prepare('INSERT INTO side_effect VALUES(0)')] }), /UNIQUE/);
  assert.equal(balance(), 100);
  assert.deepEqual(await reconcile(env), []);
  await assert.rejects(applyCreditGated(env, { userId: 1, delta: -20, reason: 'consume', ref: 'unique-gated', guardSql: '1', also: [{ sql: 'UPDATE side_effect SET value=NULL WHERE 1', binds: [] }] }), /NOT NULL/);
});
let failures = 0;
for (const [name, fn] of tests) { try { await fn(); console.log('ok', name); } catch (error) { failures++; console.error('FAIL', name, error); } }
if (failures) process.exitCode = 1;
