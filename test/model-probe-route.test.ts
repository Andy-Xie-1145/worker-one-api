import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { selectChannel } from '../src/lib/channel';
import { buildAliasIndex } from '../src/lib/alias';
import { markDenied403 } from '../src/lib/deny403';
import type { Env } from '../src/types';

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE abilities (model TEXT, channel_id INTEGER, enabled INTEGER, priority INTEGER, weight INTEGER);
    CREATE TABLE channels (id INTEGER, status INTEGER, type TEXT, tags TEXT);
    CREATE TABLE model_probes (channel_id INTEGER, model TEXT, enabled INTEGER, PRIMARY KEY (channel_id,model));
    INSERT INTO channels VALUES (1,1,'openai','["a"]'), (2,1,'openai','["b"]');
    INSERT INTO abilities VALUES ('native',1,1,10,1), ('other',1,1,10,1), ('native',2,1,1,1);`);
  const kv = new Map<string, string>();
  let reads = 0;
  const env = {
    DB: { prepare: (sql: string) => ({ bind: (...params: number[]) => ({
      all: async () => { reads++; return { results: db.prepare(sql).all(...params) }; },
      first: async () => { reads++; return db.prepare(sql).get(...params); },
    }) }) },
    CACHE: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => kv.set(k, v) },
  } as unknown as Env;
  const aliases = buildAliasIndex([['alias', 'native']]);
  const pick = (colo = 'HKG', tags?: string[], exclude: number[] = []) => selectChannel(env, 'alias', exclude, colo,
    tags ? { mode: 'whitelist', channels: tags } : null, aliases);
  return { db, env, pick, reads: () => reads };
}

test('探针按匹配模型跨机房绕开，保留 ACL 和原有机房熔断，旧表可用', async () => {
  const { db, env, pick, reads } = setup();
  assert.equal((await pick())?.kind, 'channel'); // 旧列缺失
  db.exec('ALTER TABLE model_probes ADD COLUMN blocked_until INTEGER');
  const now = Math.floor(Date.now() / 1000);
  db.exec(`INSERT INTO model_probes VALUES (1,'native',1,${now + 60}), (2,'native',0,${now + 30})`);
  for (const colo of ['HKG', 'SJC']) {
    const before = reads();
    const selected = await pick(colo);
    assert.equal(selected?.kind === 'channel' && selected.channel.id, 2);
    assert.equal(reads() - before, 2); // abilities + 选中渠道，无单独探针查询
  }
  assert.equal((await selectChannel(env, 'other'))?.kind, 'channel');
  assert.equal((await pick('SJC', ['missing']))?.kind, 'acl_denied');
  assert.deepEqual(await pick('SJC', ['a']), { kind: 'all_probe_blocked', retryAt: now + 60 });
  await markDenied403(env, 2, 'alias', 'SJC', 'region');
  assert.equal((await pick('SJC'))?.kind, 'all_denied_403');
  db.exec('UPDATE model_probes SET enabled=1');
  assert.deepEqual(await pick(), { kind: 'all_probe_blocked', retryAt: now + 30 });
  assert.deepEqual(await pick('HKG', undefined, [2]), { kind: 'all_probe_blocked', retryAt: now + 60 });
  db.exec(`UPDATE model_probes SET blocked_until=${now} WHERE channel_id=1`);
  const restored = await pick();
  assert.equal(restored?.kind === 'channel' && restored.channel.id, 1);
  db.exec('DROP TABLE model_probes');
  assert.equal((await pick())?.kind, 'channel');
  db.close();
});
