/**
 * 令牌过期时间：时区标注、「时长后过期」、快捷按钮（10 分钟 / 1 小时 / 1 天 / 7 天 / 30 天）。
 *
 * 为什么要有它（2026-12-08）：表单回填用的是 toISOString()——UTC——而浏览器把
 * datetime-local 里的值当**本地时间**。东八区编辑一个已有令牌、什么都不改直接保存，
 * 过期时间被悄悄挪早 8 小时。页面上又没有任何时区提示，没人说得清填的是哪个时区。
 *
 * 钉住：
 *   1. 时区标注跟随浏览器时区（含夏令时）；
 *   2. 回填与保存都按本地时间换算，且互为逆运算；
 *   3. 五个快捷时长和「时长后过期」都是「现在 + 时长」；
 *   4. CLI 的 expired= / --expired 认同一套写法（unix 秒 / -1 / 10m|1h|7d|30d / 带时区的 ISO）。
 *
 * SPA 是单文件、没有模块可 import：public/index.html 里 // @expiry-begin … // @expiry-end
 * 之间是纯函数，这里抽出来在 Node 里跑，并用不同的 process.env.TZ 验证时区行为。
 *
 * Run: npm run test:token-expiry
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseExpiry, runCli } from '../src/lib/cli';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const HTML = readFileSync(resolve('public/index.html'), 'utf8');

type ExpiryHelpers = {
  tzOffset: (d: Date) => string;
  TZ_LABEL: string;
  toLocalInput: (sec: number) => string;
  localInputToEpoch: (s: string) => number;
  DUR_SEC: Record<string, number>;
  QUICK_EXPIRY: string[][];
  expiryAfter: (nowMs: number, n: number | string, unit: string) => number;
};

/** index.html 里标注为纯函数的那一段源码（标记所在行剩余部分是说明文字，不算）。 */
function helpersSource(): string {
  const m = /\/\/ @expiry-begin[^\n]*\n([\s\S]*?)\/\/ @expiry-end/.exec(HTML);
  assert.ok(m, 'index.html 里必须有 // @expiry-begin … // @expiry-end 这一段纯函数');
  return m![1];
}

/** 切到指定时区再加载页面里的纯函数（TZ_LABEL 在加载时求值）。用例里只用到这两个时区。 */
const JANUARY_OFFSET: Record<string, number> = { 'Asia/Shanghai': -480, 'America/New_York': 300 };
function helpersIn(tz: string): ExpiryHelpers {
  process.env.TZ = tz;
  assert.equal(new Date(Date.UTC(2026, 0, 15)).getTimezoneOffset(), JANUARY_OFFSET[tz], `Node 没有响应 process.env.TZ=${tz}，时区用例无从验证`);
  return new Function(helpersSource() + '\nreturn { tzOffset, TZ_LABEL, toLocalInput, localInputToEpoch, DUR_SEC, QUICK_EXPIRY, expiryAfter };')() as ExpiryHelpers;
}
const ORIGINAL_TZ = process.env.TZ;

/* ------------------------------------------------------------------ 页面：时区 */

test('时区标注：跟随浏览器时区，带 IANA 名字和偏移（夏令时按具体日期算）', () => {
  const sh = helpersIn('Asia/Shanghai');
  assert.equal(sh.tzOffset(new Date(Date.UTC(2026, 11, 7, 16))), 'UTC+08:00');
  assert.equal(sh.TZ_LABEL, 'Asia/Shanghai UTC+08:00');

  const ny = helpersIn('America/New_York');
  assert.equal(ny.tzOffset(new Date(Date.UTC(2026, 0, 15, 12))), 'UTC-05:00', '一月是 EST');
  assert.equal(ny.tzOffset(new Date(Date.UTC(2026, 6, 15, 12))), 'UTC-04:00', '七月是 EDT');
  assert.equal(ny.TZ_LABEL, 'America/New_York ' + ny.tzOffset(new Date()));
});

test('回填：epoch 秒 → 本地时间的 datetime-local 值；不再用 UTC 的 toISOString', () => {
  const sh = helpersIn('Asia/Shanghai');
  // 2026-12-08T00:00:00+08:00
  const sec = Date.UTC(2026, 11, 7, 16) / 1000;
  assert.equal(sh.toLocalInput(sec), '2026-12-08T00:00');
  assert.equal(new Date(sec * 1000).toISOString().slice(0, 16), '2026-12-07T16:00', '旧写法回填的是 UTC：东八区会差 8 小时');

  const ny = helpersIn('America/New_York');
  // 2026-12-08T00:00:00-05:00
  assert.equal(ny.toLocalInput(Date.UTC(2026, 11, 8, 5) / 1000), '2026-12-08T00:00');
});

test('保存：datetime-local 的值按本地时间解析成 epoch 秒，与回填互为逆运算；格式不对返回 NaN', () => {
  const sh = helpersIn('Asia/Shanghai');
  assert.equal(sh.localInputToEpoch('2026-12-08T00:00'), Date.UTC(2026, 11, 7, 16) / 1000);
  assert.equal(sh.localInputToEpoch('2026-12-08T00:00:00'), Date.UTC(2026, 11, 7, 16) / 1000, '带秒的写法也认');
  for (let i = 0; i < 50; i++) {
    const sec = Math.floor(Math.random() * 4_000_000_000);
    assert.equal(sh.localInputToEpoch(sh.toLocalInput(sec)), sec - (sec % 60), '往返最多丢掉秒');
  }
  assert.ok(Number.isNaN(sh.localInputToEpoch('')), '留空不是合法时间（调用方按「永不」处理）');
  assert.ok(Number.isNaN(sh.localInputToEpoch('明天')));
  assert.ok(Number.isNaN(sh.localInputToEpoch('2026-13-45T99:99')), '分量越界不能被 Date 顺手进位成别的日子');
  assert.ok(Number.isNaN(sh.localInputToEpoch('2026-02-30T10:00')), '2 月 30 日不存在');
  assert.ok(Number.isNaN(sh.localInputToEpoch('2026-12-08T10:00junk')), '尾巴上带别的东西不认');

  const ny = helpersIn('America/New_York');
  assert.equal(ny.localInputToEpoch('2026-12-08T00:00'), Date.UTC(2026, 11, 8, 5) / 1000, '同一个本地时间在不同时区对应不同的时刻');
});

/* ------------------------------------------------------- 页面：快捷与时长 */

test('快捷按钮：10 分钟 / 1 小时 / 1 天 / 7 天 / 30 天；「时长后过期」= 现在 + 时长', () => {
  const h = helpersIn('Asia/Shanghai');
  assert.deepEqual(h.QUICK_EXPIRY, [['10m', '10 分钟'], ['1h', '1 小时'], ['1d', '1 天'], ['7d', '7 天'], ['30d', '30 天']]);
  const nowMs = 1_766_950_000_000; // 任意「现在」
  assert.equal(h.expiryAfter(nowMs, 10, 'm'), 1_766_950_000 + 600);
  assert.equal(h.expiryAfter(nowMs, 1, 'h'), 1_766_950_000 + 3600);
  assert.equal(h.expiryAfter(nowMs, 1, 'd'), 1_766_950_000 + 86_400);
  assert.equal(h.expiryAfter(nowMs, 7, 'd'), 1_766_950_000 + 604_800);
  assert.equal(h.expiryAfter(nowMs, 30, 'd'), 1_766_950_000 + 2_592_000);
  assert.equal(h.expiryAfter(nowMs, '2.5', 'h'), 1_766_950_000 + 9000, '时长可以是小数，按秒取整');
  assert.ok(Number.isNaN(h.expiryAfter(nowMs, 0, 'd')), '时长必须大于 0');
  assert.ok(Number.isNaN(h.expiryAfter(nowMs, 3, 'w')), '不认识的单位');
});

test('表单：有时区标注、时长输入和五个快捷按钮；回填/保存都走本地时间换算；新建和编辑都接上', () => {
  assert.match(HTML, /id="expTz"/, '过期时间旁边要标时区');
  assert.match(HTML, /id="expDur"/);
  assert.match(HTML, /id="expUnit"/);
  assert.match(HTML, /data-exp="\$\{v\}"/, '快捷按钮由 QUICK_EXPIRY 生成');
  assert.match(HTML, /id="expNever"/, '要能一键改回永不过期');
  assert.doesNotMatch(HTML, /toISOString\(\)\.slice\(0, 16\)/, 'UTC 回填的旧写法不能再出现');
  assert.match(HTML, /id="exp" type="datetime-local" value="\$\{t\.expired_time > 0 \? toLocalInput\(t\.expired_time\) : ''\}"/, '回填用本地时间');
  assert.match(HTML, /const expEpoch = expText \? localInputToEpoch\(expText\) : -1;\s*\/\/[^\n]*\n\s*if \(Number\.isNaN\(expEpoch\)\) throw new Error\([^)]*\);/, '保存按本地时间解析；格式不对要拦下（NaN 会变成「永不过期」）');
  assert.match(HTML, /expired_time: expEpoch,/);
  assert.equal((HTML.match(/wireExpiry\(dlg\)/g) ?? []).length, 2, '新建和编辑各调用一次');
  assert.match(HTML, /过期时间（\$\{tzOffset\(new Date\(\)\)\}）/, '列表的「过期时间」列头标时区');
});

test('接线：点快捷按钮 / 填时长，都把「现在 + 时长」填进时间框并显示换算结果；坏输入不改时间框', () => {
  const h = helpersIn('Asia/Shanghai');
  const wire = /  const wireExpiry = \(dlg\) => \{\n[\s\S]*?\n  \};\n/.exec(HTML);
  assert.ok(wire, 'index.html 里必须有线接函数 wireExpiry');
  // 页面里 wireExpiry、换算函数和时间显示函数 ts 在同一个作用域，这里也拼在一起编译。
  const tsDef = /const ts = [^\n]*\n/.exec(HTML);
  assert.ok(tsDef, 'index.html 里必须有时间显示函数 ts');
  const wireExpiry = new Function(tsDef![0] + helpersSource() + '\n' + wire![0] + '\nreturn wireExpiry;')() as (dlg: any) => void;

  // 最小假 DOM：只有 wireExpiry 用到的那几个元素和方法。
  const el = (init: Record<string, unknown> = {}) => ({ value: '', textContent: '', onclick: null, oninput: null, onchange: null, dataset: {}, ...init });
  const byId: Record<string, ReturnType<typeof el>> = { exp: el(), expDur: el(), expUnit: el({ value: 'h' }), expResult: el(), expNever: el() };
  const quick = ['10m', '1h', '1d', '7d', '30d'].map((v) => el({ dataset: { exp: v } }));
  const dlg = { querySelector: (sel: string) => byId[sel.slice(1)] ?? null, querySelectorAll: (sel: string) => (sel === '[data-exp]' ? quick : []) };
  wireExpiry(dlg);
  const secs = () => h.localInputToEpoch(byId.exp.value) - Math.floor(Date.now() / 1000);
  // 时间框只到分钟：换算回来的值比「现在 + 时长」最多少 59 秒。
  const about = (want: number, got: number) => got >= want - 60 && got <= want + 2;

  quick[3].onclick(); // 「7 天」
  assert.ok(about(604_800, secs()), `点「7 天」后时间框应是约 7 天后：${secs()}`);
  assert.equal(byId.expDur.value, '7', '时长框同步成按钮的值');
  assert.equal(byId.expUnit.value, 'd');
  assert.match(byId.expResult.textContent, /→ \d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}（Asia\/Shanghai UTC\+08:00）过期/, '换算出的绝对时间连同时区显示出来');

  byId.expDur.value = '2'; byId.expUnit.value = 'h'; byId.expDur.oninput();
  assert.ok(about(7200, secs()), '「2 小时后过期」');
  byId.expDur.value = '90'; byId.expUnit.value = 'm'; byId.expUnit.onchange();
  assert.ok(about(5400, secs()), '换单位后重新换算');

  const kept = byId.exp.value;
  byId.expDur.value = '0'; byId.expDur.oninput();
  assert.equal(byId.exp.value, kept, '时长为 0 不动时间框');
  assert.equal(byId.expResult.textContent, '');
  byId.expDur.value = ''; byId.expDur.oninput();
  assert.equal(byId.exp.value, kept, '时长清空也不动时间框');

  byId.exp.oninput();
  assert.equal(byId.expDur.value, '', '手改时间点后时长框清空');

  byId.expNever.onclick();
  assert.equal(byId.exp.value, '', '「永不过期」清空时间框');
  assert.equal(byId.expDur.value, '');
  assert.equal(byId.expResult.textContent, '');
});

test('整段页面脚本可解析（单文件 SPA：一处语法错整个后台白屏）', () => {
  const m = /<script>([\s\S]*)<\/script>/.exec(HTML);
  assert.ok(m, 'index.html 里必须有 <script>');
  assert.doesNotThrow(() => new Function(m![1]));
});

/* ------------------------------------------------------------------------ CLI */

test('CLI parseExpiry：unix 秒 / -1 / 时长 / 带时区的 ISO；认不出来返回 null', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  assert.equal(parseExpiry('1796700000', now), 1796700000);
  assert.equal(parseExpiry('-1', now), -1);
  assert.equal(parseExpiry('10m', now), now / 1000 + 600);
  assert.equal(parseExpiry('1h', now), now / 1000 + 3600);
  assert.equal(parseExpiry('7d', now), now / 1000 + 604_800);
  assert.equal(parseExpiry('30D', now), now / 1000 + 2_592_000, '单位不分大小写');
  assert.equal(parseExpiry('2026-12-31T00:00:00+08:00', now), Date.UTC(2026, 11, 30, 16) / 1000);
  assert.equal(parseExpiry('2026-12-31', now), Date.UTC(2026, 11, 31) / 1000, '不带时区的 ISO 按 UTC 算（CLI 在服务端执行）');
  for (const bad of ['', 'abc', '0d', '5x', '-7d', '1.2.3h']) assert.equal(parseExpiry(bad, now), null, `应当判非法："${bad}"`);
});

/* ------------------------------------------------------------------ CLI 落库 */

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
    batch: async (stmts: any[]) => stmts.map((s) => ({ results: s._exec(), success: true, meta: {} })),
  };
}

function cliEnv() {
  const db = freshDB();
  const m = new Map<string, string>();
  const env = {
    DB: asD1(db),
    CACHE: {
      get: async (k: string, t?: string) => (m.has(k) ? (t === 'json' ? JSON.parse(m.get(k)!) : m.get(k)) : null),
      put: async (k: string, v: string) => void m.set(k, v),
      delete: async (k: string) => void m.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    },
  } as any;
  const expiryOf = (id: number) => (db.prepare('SELECT expired_time FROM tokens WHERE id = ?').get(id) as any).expired_time as number;
  return { env, db, expiryOf };
}

test('CLI：token new --expired 与 token set expired= 支持「多久后过期」，落库的是 unix 秒，回报里带换算后的绝对时间', async () => {
  const { env, db, expiryOf } = cliEnv();
  const before = Math.floor(Date.now() / 1000);
  const created = await runCli(env, 'token new 临时 --expired 1h');
  assert.ok(created.ok, created.output);
  const id = (db.prepare('SELECT id FROM tokens WHERE name = ?').get('临时') as any).id as number;
  assert.ok(expiryOf(id) - before >= 3595 && expiryOf(id) - before <= 3605, `应当是约 1 小时后：${expiryOf(id) - before}`);
  assert.match(created.output, /过期：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/, '回报里要能核对绝对时间');

  const before7 = Math.floor(Date.now() / 1000);
  const set = await runCli(env, `token set ${id} expired=7d`);
  assert.ok(set.ok, set.output);
  assert.ok(expiryOf(id) - before7 >= 604_795 && expiryOf(id) - before7 <= 604_805, `应当是约 7 天后：${expiryOf(id) - before7}`);
  assert.match(set.output, /过期：/);

  const iso = await runCli(env, `token set ${id} expired=2030-01-01T00:00:00+08:00`);
  assert.ok(iso.ok, iso.output);
  assert.equal(expiryOf(id), Date.UTC(2029, 11, 31, 16) / 1000, '带时区的 ISO 原样换算');

  const never = await runCli(env, `token set ${id} expired=-1`);
  assert.ok(never.ok, never.output);
  assert.equal(expiryOf(id), -1);
  assert.match(never.output, /过期：永不/);
});

test('CLI：expired 写错了就拒绝，不改库', async () => {
  const { env, db, expiryOf } = cliEnv();
  await runCli(env, 'token new 守恒 --expired 30m');
  const id = (db.prepare('SELECT id FROM tokens WHERE name = ?').get('守恒') as any).id as number;
  const original = expiryOf(id);
  for (const bad of ['abc', '0d', '5x']) {
    const r = await runCli(env, `token set ${id} expired=${bad}`);
    assert.equal(r.ok, false, `expired=${bad} 应当被拒绝`);
    assert.match(r.output, /非法/);
    assert.equal(expiryOf(id), original, '被拒绝时不改库');
  }
  const r2 = await runCli(env, 'token new 坏的 --expired whenever');
  assert.equal(r2.ok, false);
  assert.match(r2.output, /--expired/);
});

/* ---------------------------------------------------------------- runner */
(async () => {
  let failed = 0;
  try {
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
  } finally {
    if (ORIGINAL_TZ === undefined) delete process.env.TZ;
    else process.env.TZ = ORIGINAL_TZ;
  }
  if (failed > 0) {
    console.error(`\n${failed}/${tests.length} failed`);
    process.exit(1);
  }
  console.log(`\n${tests.length} passed`);
  process.exit(0);
})();
