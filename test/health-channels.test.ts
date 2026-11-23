/**
 * GET /api/health/channels 的状态口径。
 *
 * 2026-11-24 报障：健康页把**手动停用**的渠道标成「故障」，整体状态因此一直
 * 挂红——出问题的渠道被停掉之后，页面反而显示还没修好。
 *
 * 根因有两层，这里把两层都钉住：
 *   1. 渠道状态：手动停用 ≠ 故障（`disabled`），系统自动禁用才是故障（`down`）；
 *   2. 整体状态由服务端算（`overall`），手动停用的渠道不参与打分。
 *
 * 用真实的迁移建库（node:sqlite），走完整的 worker + 管理员鉴权。
 *
 * Run: npm run test:health-channels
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
  const map = new Map<string, string>();
  return {
    get: async (k: string, type?: string) => {
      if (!map.has(k)) return null;
      const v = map.get(k)!;
      return type === 'json' ? JSON.parse(v) : v;
    },
    put: async (k: string, v: unknown) => { map.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    delete: async (k: string) => { map.delete(k); },
    list: async () => ({ keys: [], list_complete: true }),
  };
}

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

/**
 * 报障现场：渠道 1 正常（近 1 小时 10 次成功），渠道 2 出过问题（近 1 小时
 * 10 次最终失败）之后被停用。停用方式由测试自己改（status 2=手动 / 3=自动）。
 */
function setup() {
  const db = freshDB();
  db.exec(`INSERT INTO channels (id, type, key, status, name, weight, priority, base_url, models) VALUES
    (1, 'openai', 'k1', 1, 'healthy-ch', 1, 10, 'https://a.test', 'm'),
    (2, 'openai', 'k2', 2, 'stopped-ch', 1, 20, 'https://b.test', 'm')`);
  const at = Math.floor(Date.now() / 1000) - 60;
  const okRow = db.prepare(
    `INSERT INTO logs (user_id, created_at, type, content, model_name, quota, prompt_tokens, completion_tokens, channel_id, elapsed_ms)
     VALUES (1, ?, 2, '', 'm', 1, 10, 5, 1, 800)`,
  );
  for (let i = 0; i < 10; i++) okRow.run(at);
  const badRow = db.prepare(
    `INSERT INTO relay_events (created_at, stage, model_name, channel_id, status, final, error_text)
     VALUES (?, 'upstream', 'm', 2, 429, 1, 'rate limited')`,
  );
  for (let i = 0; i < 10; i++) badRow.run(at);
  const env = { DB: asD1(db), CACHE: kvMock(), ASSETS: { fetch: async () => new Response('spa') }, ADMIN_KEY: 'x' } as never;
  return { db, env: env as never };
}

async function fetchHealth(env: never) {
  const res = await worker.fetch(
    new Request('https://oneapi.test/api/health/channels?window=60m', { headers: { Authorization: 'Bearer x' } }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} } as never,
  );
  assert.equal(res.status, 200, '管理员应能读到健康数据');
  return ((await res.json()) as any).data;
}

test('手动停用的渠道是「已停用」而不是故障，不拉低整体', async () => {
  const { env } = setup();
  const data = await fetchHealth(env);
  const byId = new Map(data.channels.map((c: any) => [c.id, c]));
  assert.equal(byId.get(1).state, 'ok');
  assert.equal(byId.get(2).state, 'disabled', '近 1 小时 10 次失败但已被手动停用：不是故障');
  assert.equal(byId.get(2).failures, 10, '历史失败照实显示，只是不再决定状态');
  assert.equal(data.overall, 'ok', '停掉出问题的渠道之后，整体必须是正常');
});

test('系统自动禁用的渠道仍是故障，并拉低整体', async () => {
  const { db, env } = setup();
  db.exec('UPDATE channels SET status = 3 WHERE id = 2');
  const data = await fetchHealth(env);
  const byId = new Map(data.channels.map((c: any) => [c.id, c]));
  assert.equal(byId.get(2).state, 'down', '连续失败被系统自动禁用 = 故障的后果');
  assert.equal(data.overall, 'down');
});

test('在服务的渠道全部手动停用时，整体是「已停用」', async () => {
  const { db, env } = setup();
  db.exec('UPDATE channels SET status = 2 WHERE id = 1');
  const data = await fetchHealth(env);
  assert.deepEqual(data.channels.map((c: any) => c.state).sort(), ['disabled', 'disabled']);
  assert.equal(data.overall, 'disabled');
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
  process.exit(0);
})();
