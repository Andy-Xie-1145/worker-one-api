/**
 * 内置命令行（lib/cli.ts）集成测试：真 SQLite + 全部 migrations，
 * CLI 的每条命令都在真库上执行，不 mock SQL。
 *
 * Run: npm run test:cli
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCli } from '../src/lib/cli';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

/** npm 嵌套脚本偶尔会把 cwd 顶到上层；向上找一层兜底。 */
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

/** 最小 D1 适配层（同 query-plan.test.ts）：prepare/bind/first/all/run/batch。 */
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

const kv = () => {
  const m = new Map<string, string>();
  return {
    get: async (k: string, t?: string) => (m.has(k) ? (t === 'json' ? JSON.parse(m.get(k)!) : m.get(k)) : null),
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => ({ keys: [], list_complete: true }),
  };
};

const envOf = () => ({ DB: asD1(freshDB()), CACHE: kv() }) as any;
const run = async (env: any, cmd: string) => runCli(env, cmd);

test('help：列出命令分组，正文详实（通用规则 + 每命令说明 + 示例）', async () => {
  const r = await run(envOf(), 'help');
  assert.ok(r.ok);
  assert.match(r.output, /命令分组/);
  assert.match(r.output, /channel add/);
  assert.match(r.output, /通用规则/);
  assert.match(r.output, /例：/);
  // help <分组> 出该组详述
  const g = await run(envOf(), 'help price');
  assert.ok(g.ok);
  assert.match(g.output, /price default --clear/);
  assert.match(g.output, /费率表达式速查/);
  assert.ok(!g.output.includes('channel add'), '分组帮助只出该组');
  const ch = await run(envOf(), 'help channel');
  assert.match(ch.output, /channel price/);
  assert.match(ch.output, /仅此渠道生效/);
  assert.match(ch.output, /渠道额外配置/);
  assert.match(ch.output, /decisions_path/);
  assert.match(ch.output, /extra_headers/);
});

test('status：owner 自动开户并预存 $10,000', async () => {
  const r = await run(envOf(), 'status');
  assert.ok(r.ok);
  assert.match(r.output, /\$10000\.0000/);
  assert.match(r.output, /渠道：0 个/);
});

test('channel add → list → models 全链路', async () => {
  const env = envOf();
  const added = await run(env, 'channel add openai deepseek https://api.deepseek.com sk-ds --models deepseek-v4-flash,gpt-4o');
  assert.ok(added.ok, added.output);
  assert.match(added.output, /渠道 #\d+/);

  const list = await run(env, 'channel list');
  assert.match(list.output, /deepseek-v4-flash,gpt-4o/);

  const models = await run(env, 'models');
  assert.match(models.output, /deepseek-v4-flash/);
  assert.match(models.output, /gpt-4o/);
});

test('channel 参数不全要报用法', async () => {
  const r = await run(envOf(), 'channel add openai only-name');
  assert.ok(!r.ok);
  assert.match(r.output, /用法/);
});

test('price set → get → rm 往返；表达式也要过校验', async () => {
  const env = envOf();
  const set = await run(env, 'price set my-model in=0.5 out=1.5 cached=0.05');
  assert.ok(set.ok, set.output);

  const got = await run(env, 'price get my-model');
  assert.match(got.output, /覆盖/);
  assert.match(got.output, /\$0\.5/);

  const list = await run(env, 'price list my-model');
  assert.match(list.output, /my-model/);

  const rm = await run(env, 'price rm my-model');
  assert.ok(rm.ok);
  const after = await run(env, 'price rm my-model');
  assert.match(after.output, /没有覆盖/);

  const bad = await run(env, 'price set broken in="context *"');
  assert.ok(!bad.ok);
  assert.match(bad.output, /无法编译/);

  // 旧版整笔 {expr} 明确拒绝并指路 v2
  const legacy = await run(env, 'price set broken2 expr="p * 3"');
  assert.ok(!legacy.ok);
  assert.match(legacy.output, /已移除/);});

test('price default：兜底价可改并生效于未知模型', async () => {
  const env = envOf();
  const set = await run(env, 'price default in=2 out=4');
  assert.ok(set.ok, set.output);
  const got = await run(env, 'price get totally-unknown');
  assert.match(got.output, /\$2/);
});

test('token new → key → off 往返；明文不回显，Key 级价格已移除并指路', async () => {
  const env = envOf();
  const created = await run(env, 'token new 测试 --usd 5 --models gpt-4o');
  assert.ok(created.ok, created.output);
  // 不回显：只给 #id + 名称 + 前 6 位遮罩 + 取回方法
  assert.doesNotMatch(created.output, /sk-[0-9a-f]{48}/, 'token new 绝不能打印明文密钥');
  assert.match(created.output, /令牌 #(\d+)「测试」已创建/);
  assert.match(created.output, /sk-[0-9a-f]{6}…（明文不显示）/);
  assert.match(created.output, /token key \d+/);
  const id = /令牌 #(\d+)/.exec(created.output)![1];

  const list = await run(env, 'token list');
  assert.match(list.output, /测试/);
  assert.match(list.output, /sk-[0-9a-f]{6}…/, '列表只显示遮罩');
  assert.doesNotMatch(list.output, /sk-[0-9a-f]{48}/, '列表绝不能带明文');

  // 唯一的明文出口：token key，单行输出方便 $(...) 捕获；取回要留审计日志
  const plain = await run(env, `token key ${id}`);
  assert.ok(plain.ok, plain.output);
  assert.match(plain.output, /^sk-[0-9a-f]{48}$/, 'token key 才是显式取回通道');
  const audit = await run(env, 'logs 10');
  assert.match(audit.output, /管理/, '取回明文要落管理日志');
  assert.match(audit.output, new RegExp(`取回令牌 #${id}「测试」明文密钥`));

  const gone = await run(env, `token price ${id}`);
  assert.ok(!gone.ok && /channel price/.test(gone.output), '指路渠道级');

  const off = await run(env, `token off ${id}`);
  assert.ok(off.ok);
  const del = await run(env, `token del ${id}`);
  assert.ok(del.ok);
});

test('channel price：查看/设置/清空，坏 JSON 拦下', async () => {
  const env = envOf();
  const added = await run(env, 'channel add openai 上游 https://up.test sk-up --models glm-5.3-flash,m');
  const id = /#(\d+)/.exec(added.output)![1];

  const empty = await run(env, `channel price ${id}`);
  assert.ok(empty.ok && /没有价格覆盖/.test(empty.output));

  const set = await run(env, `channel price ${id} {"glm-5.3-flash":{"in":0.1,"out":0.4}}`);
  assert.ok(set.ok, set.output);
  assert.match(set.output, /仅该渠道生效/);

  const got = await run(env, `channel price ${id}`);
  assert.match(got.output, /glm-5.3-flash/);
  assert.match(got.output, /"in": 0\.1/);

  // show 回显成对象
  const show = await run(env, `channel show ${id}`);
  assert.match(show.output, /"price_config": \{/);

  // 渠道价生效：严格计费下，配了渠道价的 glm-5.3-flash 不再算未定价（m 仍未定价）
  await run(env, 'price default --clear');
  const check = await run(env, 'billing check');
  assert.ok(!check.ok, 'm 仍未定价 → 非零退出');
  assert.ok(!check.output.includes('glm-5.3-flash'), '渠道覆盖让 glm-5.3-flash 有了价');
  assert.ok(check.output.includes('渠道 #1') && check.output.includes('m'), '只剩 m：' + check.output);

  const bad = await run(env, `channel price ${id} {"m":{"in":"context *"}}`);
  assert.ok(!bad.ok && /无法编译/.test(bad.output));

  const clear = await run(env, `channel price ${id} --clear`);
  assert.ok(clear.ok && /回到全局价/.test(clear.output));
  await run(env, 'price default in=1 out=3');
});

test('owner add/sub 调整预算并记账', async () => {
  const env = envOf();
  const before = await run(env, 'owner');
  assert.match(before.output, /\$10000\.0000/);
  assert.ok((await run(env, 'owner add 5.5')).ok);
  const mid = await run(env, 'owner');
  assert.match(mid.output, /\$10005\.5000/);
  assert.ok((await run(env, 'owner sub 0.5')).ok);
  const after = await run(env, 'owner');
  assert.match(after.output, /\$10005\.0000/);
  const rec = await run(env, 'reconcile');
  assert.ok(rec.ok, '账本必须对得上');
});

test('未知命令给出指引', async () => {
  const r = await run(envOf(), 'nonsense');
  assert.ok(!r.ok);
  assert.match(r.output, /未知命令/);
  assert.match(r.output, /help/);
});

test('channel set：按字段修改并重建路由索引', async () => {
  const env = envOf();
  const added = await run(env, 'channel add openai ds https://api.deepseek.com sk-ds --models deepseek-v4-flash');
  const id = /#(\d+)/.exec(added.output)![1];
  const renamed = await run(env, `channel set ${id} name=主力 models=gpt-4o,claude-sonnet-5-5 priority=5`);
  assert.ok(renamed.ok, renamed.output);
  assert.match(renamed.output, /gpt-4o,claude-sonnet-5-5/);
  const models = await run(env, 'models');
  assert.match(models.output, /gpt-4o/);
  assert.ok(!models.output.includes('deepseek-v4-flash'), '旧模型应随路由索引重建消失');
  const bad = await run(env, `channel set ${id} type=nonsense`);
  assert.ok(!bad.ok && /非法/.test(bad.output));
  const unknown = await run(env, `channel set ${id} nonsense=1`);
  assert.ok(!unknown.ok && /不可修改的字段/.test(unknown.output));
});

test('token set：改名/改额度/改模型限制；价格要走专门子命令', async () => {
  const env = envOf();
  await run(env, 'token new 测试');
  const id = /^\s*(\d+)\s/m.exec((await run(env, 'token list')).output)![1];
  const renamed = await run(env, `token set ${id} name=笔记本 models=gpt-4o usd=12.5 unlimited=0`);
  assert.ok(renamed.ok, renamed.output);
  assert.match(renamed.output, /笔记本/);
  assert.match(renamed.output, /\$12\.5000/);
  const list = await run(env, 'token list');
  assert.match(list.output, /gpt-4o/);
  const bad = await run(env, `token set ${id} price={"m":{"in":1}}`);
  assert.ok(!bad.ok && /不可修改的字段/.test(bad.output));
});

/* ------------------------------------------------- 新增：pull / test / billing / default */

function mockUpstream(models: string[], status = 200) {
  const original = globalThis.fetch;
  let body = '';
  globalThis.fetch = (async (_url: any, init: any) => {
    body = String(init?.body ?? '');
    return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), { status });
  }) as any;
  return { restore: () => (globalThis.fetch = original), get body() { return body; } };
}

test('channel pull：拉上游列表；--add 合并去重进渠道 models', async () => {
  const env = envOf();
  const added = await run(env, 'channel add openai 上游 https://up.test/v1 sk-up --models gpt-4o');
  const id = /#(\d+)/.exec(added.output)![1];

  const s = mockUpstream(['gpt-4o', 'gpt-5.5', 'o4-mini']);
  try {
    const pull = await run(env, `channel pull ${id}`);
    assert.ok(pull.ok, pull.output);
    assert.match(pull.output, /gpt-5\.5/);

    const add = await run(env, `channel pull ${id} --add`);
    assert.ok(add.ok, add.output);
    assert.match(add.output, /新增 2/);
    const list = await run(env, 'channel list');
    assert.match(list.output, /gpt-4o,gpt-5\.5,o4-mini/, '手工项保留 + 追加去重');
    // 模型真的进了路由索引
    assert.match((await run(env, 'models')).output, /o4-mini/);
  } finally {
    s.restore();
  }
});

test('channel test：显式模型必须属于该渠道；成功回写测试时间', async () => {
  const env = envOf();
  const added = await run(env, 'channel add openai 上游 https://up.test sk-up --models gpt-4o');
  const id = /#(\d+)/.exec(added.output)![1];

  const bad = await run(env, `channel test ${id} claude-x`);
  assert.ok(!bad.ok && /不属于该渠道/.test(bad.output));

  const s = mockUpstream(['gpt-4o']);
  try {
    const okRun = await run(env, `channel test ${id} gpt-4o`);
    assert.ok(okRun.ok, okRun.output);
    assert.match(okRun.output, /测试成功/);
    assert.match(okRun.output, /gpt-4o/);
  } finally {
    s.restore();
  }
});

test('billing：list / get / check 与严格开关', async () => {
  const env = envOf();
  await run(env, 'channel add openai 主力 https://up.test sk-up --models gpt-4o,mystery');

  // 宽松模式（有兜底价）：一切"已配置"，mystery 按兜底价记账
  const list = await run(env, 'billing list');
  assert.ok(list.ok, list.output);
  assert.match(list.output, /宽松计费/);
  assert.match(list.output, /未配置 0/);

  // 清掉兜底价 → 严格计费：mystery 变为未配置且排在最前
  const cleared = await run(env, 'price default --clear');
  assert.ok(cleared.ok, cleared.output);
  const mode = await run(env, 'price default');
  assert.match(mode.output, /严格计费/);

  const listStrict = await run(env, 'billing list');
  assert.match(listStrict.output, /严格计费/);
  assert.match(listStrict.output, /未配置 1/);
  assert.match(listStrict.output.split('\n').slice(-3).join('\n'), /mystery/, '未配置的排最前');

  const got = await run(env, 'billing get mystery');
  assert.ok(got.ok, got.output);
  assert.match(got.output, /未配置/);
  assert.match(got.output, /上游=mystery/);

  const checkStrict = await run(env, 'billing check');
  assert.ok(!checkStrict.ok, '严格计费下有未定价组合应当非零退出');
  assert.match(checkStrict.output, /model_price_not_configured/);

  // gpt-4o 有内置价，不受影响；设回兜底价恢复宽松
  const gotPriced = await run(env, 'billing get gpt-4o');
  assert.match(gotPriced.output, /已配置/);
  assert.match(gotPriced.output, /来源=table/);
  const back = await run(env, 'price default in=1 out=3');
  assert.ok(back.ok, back.output);
  assert.match((await run(env, 'billing check')).output, /宽松计费/);
});

test('帮助入口一致，不执行写操作；不存在的分组报错', async () => {
  const env = envOf();
  for (const group of ['channel', 'token', 'probe', 'billing', 'price', 'opt']) {
    const help = await run(env, `help ${group}`);
    assert.ok(help.ok);
    assert.deepEqual(await run(env, `${group} --help`), help);
  }
  assert.match((await run(env, 'token test -h')).output, /--live/);
  assert.match((await run(env, 'help probe')).output, /mail_to/);
  assert.equal((await run(env, 'help constructor')).ok, false);
  assert.equal((await run(env, 'help 不存在')).ok, false);
  assert.deepEqual(await run(env, '--help'), await run(env, 'help'));
});

test('帮助示例：表达式、JSON、带空格的值和未闭合引号', async () => {
  const env = envOf();
  const result = await run(env, 'price set my-model in="4 * (context > 272k ? 2 : 1)" out=20');
  assert.ok(result.ok, result.output);
  assert.ok((await run(env, 'opt set SystemName="我的 网关"')).ok);
  assert.match((await run(env, 'status')).output, /我的 网关/);
  for (const cmd of ['opt set SystemName="未闭合', 'opt set SystemName=失败 多余', 'opt set SystemName=1 SystemName=2']) {
    assert.equal((await run(env, cmd)).ok, false);
  }
  assert.match((await run(env, 'status')).output, /我的 网关/);
});

test('渠道标签与令牌 ACL 保留大小写、中文和数字 ID 类型', async () => {
  const env = envOf();
  const created = await run(env, 'channel add openai 主力 https://up.test sk-test --models a --tags="VIP,生产,VIP"');
  assert.ok(created.ok, created.output);
  const id = /#(\d+)/.exec(created.output)![1];
  assert.match((await run(env, 'channel list --tag VIP')).output, /主力/);
  assert.doesNotMatch((await run(env, 'channel list --tag vip')).output, /主力/);
  assert.doesNotMatch((await run(env, 'channel list --untagged')).output, /主力/);
  assert.ok((await run(env, `channel set ${id} tags='["VIP", "生产"]'`)).ok);
  assert.ok((await run(env, `token new 专线 --channels-acl whitelist:${id},VIP,生产`)).ok);
  const row = await env.DB.prepare('SELECT channel_acl FROM tokens').first();
  assert.deepEqual(JSON.parse(row.channel_acl).channels, [Number(id), 'VIP', '生产']);
  assert.ok((await run(env, `channel set ${id} tags=`)).ok);
  assert.match((await run(env, 'channel list --untagged')).output, /主力/);
});

test('选项拼错、额度非法、过期时间越界不写库', async () => {
  const env = envOf();
  for (const cmd of ['token new t --unlimited=false', 'token new t --usd oops', 'token new t --channels-acl', 'token new t --expired 999999999999999', 'token new t --usd 2 --unlimited', 'channel list --tag', 'channel list --tag VIP --untagged']) {
    assert.equal((await run(env, cmd)).ok, false, cmd);
  }
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM tokens').first()).n, 0);
});

// ---------------------------------------------------------------- runner

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}`);
    console.log(error);
  }
}
if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log(`\ncli: ${tests.length} passed`);
