/**
 * 查价与计费的集成单测：四级优先（Key 覆盖 > 全局覆盖 > 内置表 > 默认价）、
 * 「Key × 模型」二维价格矩阵、表达式计费端到端、配置校验。
 *
 * Run: npm run test:pricing
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import api from '../src/routes/api';
import type { Env } from '../src/types';
import {
  calcQuota, calcQuotaDetailed, resolvePrice, resolveBillableModel, findPrice, validatePriceSpec, DEFAULT_PRICE, stripAliasPrefix,
  resolveRates, quotaFromRates, fixedUnitQuota, type FixedPrice,
} from '../src/lib/pricing/llm';
import type { Options } from '../src/lib/options';
import type { PriceSpec } from '../src/lib/pricing/llm';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const opts = (overrides: Record<string, PriceSpec> = {}) => ({ ModelPriceOverride: overrides }) as unknown as Options;
const m = (p: number, c: number, cached = 0) => ({ prompt_tokens: p, completion_tokens: c, cached_tokens: cached });

// ---------------------------------------------------------------- 优先级（渠道 > 全局 > 内置 > 默认）

test('优先级：渠道覆盖 > 全局覆盖 > 内置表 > 默认价（Key 级已删除）', () => {
  const channel = { 'gpt-4o': { in: 9, out: 9 } };
  const global = opts({ 'gpt-4o': { in: 5, out: 5 }, 'my-model': { in: 1, out: 2 } });

  // 渠道覆盖赢过一切（按请求名命中）
  const ch = resolveBillableModel('gpt-4o', 'gpt-4o', global, channel as never)!;
  assert.equal(ch.source, 'channel');
  assert.deepEqual(ch.spec, { in: 9, out: 9 });
  // 没有渠道覆盖时按全局
  const g = resolveBillableModel('gpt-4o', 'gpt-4o', global)!;
  assert.equal(g.source, 'global');
  assert.deepEqual(g.spec, { in: 5, out: 5 });
  // 再没有按内置表
  assert.equal(resolvePrice('gpt-4o').source, 'builtin');
  // 全都没有 → 兜底
  assert.deepEqual(resolvePrice('totally-unknown').spec, DEFAULT_PRICE);
  assert.equal(resolvePrice('totally-unknown').source, 'default');
  // 全局覆盖里有、渠道没有的名字照常命中
  assert.deepEqual(resolveBillableModel('my-model', 'my-model', global, {} as never)!.spec, { in: 1, out: 2 });
});

test('渠道覆盖按**实际模型名**命中（映射改名后按上游名，请求名不再参与查价）', () => {
  // 配置键 = model_mapping 之后的真名：上游按实际模型收费
  const channel = { 'gemini-3.1-flash-lite': { in: 0.1, out: 0.5 } };
  const hit = resolveBillableModel('flash-lite-latest', 'gemini-3.1-flash-lite', undefined, channel as never)!;
  assert.equal(hit.source, 'channel');
  assert.deepEqual(hit.spec, { in: 0.1, out: 0.5 });
  assert.equal(hit.via, 'upstream');
  assert.equal(hit.billingModel, 'gemini-3.1-flash-lite');

  // 反过来：覆盖表里写的是请求名（映射前的旧价）→ **不得命中**，按上游名走内置表
  const stale = { 'flash-lite-latest': { in: 0.1, out: 0.5 } };
  const miss = resolveBillableModel('flash-lite-latest', 'gemini-3.1-flash-lite', undefined, stale as never)!;
  assert.notEqual(miss.source, 'channel', '映射改名后不得退回请求名的渠道价');
  assert.equal(miss.source, 'builtin');
  assert.deepEqual(miss.spec, { in: 0.25, out: 1.5 });
});

test('别名剥前缀在每一级都生效', () => {
  const channel = { 'glm-4.7': { in: 7, out: 7 } };
  const global = opts({ 'glm-5': { in: 5, out: 5 } });
  // 渠道覆盖按请求名的候选序列命中（剥厂商前缀）
  assert.deepEqual(resolveBillableModel('zai-coding-plan/glm-4.7', 'glm-4.7', undefined, channel as never)!.spec, { in: 7, out: 7 });
  assert.deepEqual(resolvePrice('zai/glm-5', global).spec, { in: 5, out: 5 });
  // 覆盖表只按写出的名字精确命中，不做前缀匹配
  assert.equal(resolvePrice('glm-4.7-flashx', opts({ 'glm-4.7': { in: 1, out: 1 } })).source, 'builtin');
  // 未登记的厂商前缀不剥（登记表见 ALIAS_PREFIXES）
  assert.equal(stripAliasPrefix('unknown-org/llama-3'), 'unknown-org/llama-3');
});

// ---------------------------------------------------------------- 别名表 / 快照 / 无前缀（v2.1）

test('PRICE_ALIASES：拼写变体显式指到规范名（点号 vs 短横线）', () => {
  // 聚合器写 claude-opus-5.5（点号），表里是官方的 claude-opus-5-5（短横线）——同一模型
  assert.deepEqual(resolvePrice('claude-opus-5.5').spec, { in: 4, out: 20, cached_in: 0.2, cache_write_5m: 5, cache_write_1h: 8 });
  assert.deepEqual(resolvePrice('claude-sonnet-5.5').spec, { in: 2, out: 10, cached_in: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 });
  // Azure 部署名就是 gpt-3.5-turbo
  assert.deepEqual(resolvePrice('gpt-35-turbo').spec, { in: 0.5, out: 1.5 });
  // 别名也能被覆盖盖掉（全局覆盖按别名命中的规范名/原名查）
  const global = opts({ 'claude-opus-5.5': { in: 99, out: 99 } });
  assert.deepEqual(resolvePrice('claude-opus-5.5', global).spec, { in: 99, out: 99 });
});

test('OpenRouter 完整厂商 slug 前缀也能剥（线上渠道实际用的写法）', () => {
  // NVIDIA NIM / OpenRouter 渠道声明的名字：deepseek-ai/deepseek-v4.1-flash 等
  assert.deepEqual(resolvePrice('deepseek-ai/deepseek-v4.1-flash').spec, { in: 0.3, out: 1.2, cached_in: 0.006 });
  assert.deepEqual(resolvePrice('z-ai/glm-5.3-flash').spec, { in: 0.15, out: 0.5, cached_in: 0.03 });
  // 未登记的厂商前缀不剥：meta/xxx 剥完仍是 meta/xxx，查不到就是查不到
  assert.equal(resolvePrice('unknown-vendor/some-model').source, 'default');
});

test('线上踩过的缺行已补：haiku-5-5 / fable-5-1 / glm-5.3-flash(x) / gemini-3.8-flash', () => {
  // Haiku 5.5：官方 From $0.10/$0.50，缓存读 $0.01（platform.claude.com）
  assert.deepEqual(resolvePrice('claude-haiku-5-5').spec, { in: 0.1, out: 0.5, cached_in: 0.01, cache_write_5m: 0.125, cache_write_1h: 0.2 });
  // Fable 5.1：$10/$50、缓存读 $0.25
  assert.deepEqual(resolvePrice('claude-fable-5-1').spec, { in: 10, out: 50, cached_in: 0.25, cache_write_5m: 12.5, cache_write_1h: 20 });
  // glm-5.3-flash / flashx：z.ai 官方美元价
  assert.deepEqual(resolvePrice('glm-5.3-flash').spec, { in: 0.15, out: 0.5, cached_in: 0.03 });
  assert.deepEqual(resolvePrice('glm-5.3-flashx').spec, { in: 0.37, out: 1.25, cached_in: 0.075 });
  // gemini-3.8-flash：与 3.6/3.7 同一促销口径
  assert.deepEqual(resolvePrice('gemini-3.8-flash').spec, { in: 0.75, out: 3.75 });
});

test('快照后缀：只剥结尾日期，版本号永不剥', () => {
  assert.deepEqual(resolvePrice('gpt-4o-2024-11-20').spec, { in: 2.5, out: 10 });
  assert.deepEqual(resolvePrice('claude-sonnet-4-20250514').spec, { in: 3, out: 15, cache_write_5m: 3.75, cache_write_1h: 6 });
  // 带日期的快照也可以配独立覆盖（按剥离后的名字写）
  const global = opts({ 'gpt-4o': { in: 1, out: 1 } });
  assert.deepEqual(resolvePrice('gpt-4o-2024-11-20', global).spec, { in: 1, out: 1 });
  // 版本号不是日期：gpt-4.1-mini 不会被剥成 gpt-4
  assert.deepEqual(resolvePrice('gpt-4.1-mini').spec, { in: 0.4, out: 1.6 });
});

test('最长前缀已删除：名字不在表/别名里就是查不到，绝不"看起来像"', () => {
  // claude-opus-4-7 不在表里：旧行为会按 claude-opus-4 的 $15/$75 三倍误收（上游 264 笔事故同类），
  // 现在如实回落默认价——宁可报警补价，也不猜
  assert.equal(resolvePrice('claude-opus-4-7').source, 'default');
  assert.equal(findPrice('claude-opus-4-7'), null);
  assert.equal(findPrice('kimi-k2.6'), null, '点号版本同样不被 kimi-k2 前缀猜到');
  // 精确命中不受影响
  assert.equal(resolvePrice('claude-opus-4').source, 'builtin');
});

test('映射改名后只认上游名：请求名的表价不再兜底', () => {
  // gpt-4o 有内置价 $2.5/$10；映射把它指到 gpt-4o-mini（$0.15/$0.6）——计价跟着映射走
  assert.deepEqual(
    resolvePrice('gpt-4o', undefined, 'gpt-4o-mini').spec,
    { in: 0.15, out: 0.6 },
  );
  // 但全局覆盖给请求名显式定的价仍然优先（对外价是明确决定，映射不能偷偷改它）
  const global = opts({ 'gpt-4o': { in: 9, out: 9 } });
  assert.deepEqual(resolvePrice('gpt-4o', global, 'gpt-4o-mini').spec, { in: 9, out: 9 });
  // 映射指向的名字配了全局覆盖 → 按它
  const mapped = opts({ 'deepseek/deepseek-v4.1-flash': { in: 0.13, out: 0.52 } });
  assert.deepEqual(resolvePrice('deepseek-v4-flash', mapped, 'deepseek/deepseek-v4.1-flash').spec, { in: 0.13, out: 0.52 });
});

test('上游模型名兜底：请求名查不到时按 model_mapping 之后的真实名字查', () => {
  const global = opts({ 'gemini-3.1-flash-lite': { in: 0.25, out: 1.5 } });
  const r = resolvePrice('gemini-flash-lite-latest', global, 'gemini-3.1-flash-lite');
  assert.deepEqual(r.spec, { in: 0.25, out: 1.5 });
});

// ---------------------------------------------------------------- 渠道 × 模型 矩阵

test('同一渠道的不同模型可以各配各价（费率表达式照常）', () => {
  const channel = { 'model-a': { in: 1, out: 2 }, 'model-b': { in: '10 * (context > 272k ? 2 : 1)', out: 0 } } as never;
  assert.deepEqual(resolveBillableModel('model-a', 'model-a', undefined, channel)!.spec, { in: 1, out: 2 });
  assert.deepEqual(resolveBillableModel('model-b', 'model-b', undefined, channel)!.spec, { in: '10 * (context > 272k ? 2 : 1)', out: 0 });
});

test('同一模型在不同渠道可以各配各价——渠道 × 模型矩阵，换渠道即换价', () => {
  const chA = { 'gpt-4o': { in: 1, out: 1 } } as never;
  const chB = { 'gpt-4o': { in: 4, out: 16 } } as never;
  // 渠道 A 的价
  assert.deepEqual(resolveBillableModel('gpt-4o', 'gpt-4o', undefined, chA)!.spec, { in: 1, out: 1 });
  // 渠道 B 的价（同一模型，另一家渠道）
  assert.deepEqual(resolveBillableModel('gpt-4o', 'gpt-4o', undefined, chB)!.spec, { in: 4, out: 16 });
  // 没配价的渠道 C：内置表 $2.5/$10
  assert.deepEqual(resolveBillableModel('gpt-4o', 'gpt-4o', undefined, {})!.spec, { in: 2.5, out: 10 });
  // 两个身份不等 → relay 换渠道时会退旧预扣、开新预扣对（sameBillingIdentity 语义）
  const a = resolveBillableModel('gpt-4o', 'gpt-4o', undefined, chA)!;
  const b = resolveBillableModel('gpt-4o', 'gpt-4o', undefined, chB)!;
  assert.ok(a && b && a.source === 'channel' && b.source === 'channel');
});

test('渠道覆盖可以把免费模型改成收费，反之亦然', () => {
  // glm-4.7-flash 内置 0/0
  assert.equal(calcQuota('glm-4.7-flash', m(1_000_000, 1_000_000)), 0);
  const channel = { 'glm-4.7-flash': { in: 0.1, out: 0.2 } } as never;
  const id = resolveBillableModel('glm-4.7-flash', 'glm-4.7-flash', undefined, channel)!;
  const rates = resolveRates(id.spec, { context: 2_000_000, n: 1 });
  assert.ok(rates.ok);
  assert.equal(quotaFromRates(rates.rates, m(1_000_000, 1_000_000)), 150_000);
  const free = { 'gpt-4o': { in: 0, out: 0 } } as never;
  const freeId = resolveBillableModel('gpt-4o', 'gpt-4o', undefined, free)!;
  assert.deepEqual(freeId.spec, { in: 0, out: 0 });
});

// ---------------------------------------------------------------- 表达式计费端到端（v2 按字段费率）

test('费率表达式：字段表达式按请求求值，token 数由引擎套用', () => {
  const global = opts({ 'm': { in: '3 * (context > 272k ? 2 : 1)', out: 15 } });
  // 100K 输入（未过档）＋ 100K 输出：in=3, out=15 → $1.8
  assert.equal(calcQuota('m', m(100_000, 100_000), global), 900_000);
  // 300K 输入（过档）：in=6 → $1.8 + $1.5 = $3.3
  assert.equal(calcQuota('m', m(300_000, 100_000), global), 1_650_000);
});

test('cached_in 省略 = 缓存命中按 in 费率计；配置了就单独计', () => {
  // 无 cached_in：1M prompt 全部命中缓存 → 全按 in=$3 计（宁可高估）
  assert.equal(calcQuota('m', m(1_000_000, 0, 999_999), opts({ 'm': { in: 3, out: 15 } })), 1_500_000);
  // 有 cached_in=$0.3：800K fresh + 200K 命中 → $2.4 + $0.06 = $2.46
  const global = opts({ 'm': { in: 3, out: 15, cached_in: 0.3 } });
  assert.equal(calcQuota('m', m(1_000_000, 0, 200_000), global), 1_230_000);
});

test('费率表达式支持时间函数（谷时半价）', () => {
  const global = opts({ 'm': { in: `2 * (hour("Asia/Shanghai") >= 1 && hour("Asia/Shanghai") < 5 ? 0.5 : 1)`, out: 4 } });
  // 北京时间 02:00（UTC 18:00 前一天）→ 谷时 in=1：1M+1M = $5
  assert.equal(calcQuota('m', m(1_000_000, 1_000_000), global, undefined, new Date('2026-07-01T18:00:00Z')), 2_500_000);
  // 北京时间 12:00（UTC 04:00）→ 峰时 in=2：$6
  assert.equal(calcQuota('m', m(1_000_000, 1_000_000), global, undefined, new Date('2026-07-01T04:00:00Z')), 3_000_000);
});

test('固定价忽略 token 与请求数量；按张只对明确交付数量计费', () => {
  const options = opts({ perCall: { mode: 'request', usd: 0.015 }, perImage: { mode: 'image', usd: 0.04 } });
  const usage = { ...m(300_000, 700_000), n: 4 };
  const channel = { perCall: { mode: 'request', usd: 0 } } as const;
  const identity = resolveBillableModel('alias', 'perCall', options, channel);
  assert.deepEqual(identity, { billingModel: 'perCall', via: 'upstream', source: 'channel', spec: channel.perCall });
  assert.equal(resolveRates(channel.perCall, { context: 300_000, n: 4 }).ok, false);
  assert.deepEqual(calcQuotaDetailed('perCall', usage, options), { quota: 7_500, source: 'global' });
  assert.equal(calcQuota('perImage', usage, options), 0);
  assert.equal(calcQuota('perImage', { ...usage, image_count: 0 }, options), 0);
  assert.equal(calcQuota('perImage', { ...usage, image_count: 2 }, options), 40_000);
  assert.equal(calcQuota('perImage', { ...usage, image_count: 2.5 }, options), 0);
});

test('结果按 ceil 换算 quota', () => {
  // 1.5M fresh × $2/1M = $3 → 1_500_000
  assert.equal(calcQuota('m', m(1_500_000, 0), opts({ 'm': { in: 2, out: 0 } })), 1_500_000);
  // 除不尽时向上取整：1_000 tokens × $1/1M = $0.001 → 0.001 × 500_000 = 500
  assert.equal(calcQuota('m', m(1_000, 0), opts({ 'm': { in: 1, out: 0 } })), 500);
  // 更小：1 token × $1/1M → 0.5 quota → ceil = 1
  assert.equal(calcQuota('m', m(1, 0), opts({ 'm': { in: 1, out: 0 } })), 1);
});

test('字段费率解析失败（坏表达式）在计费时回退默认价而不是按 0 记账', () => {
  const broken = opts({ 'm': { in: 'context *' } as never });
  const r = calcQuotaDetailed('m', m(1000, 1000), broken);
  assert.equal(r.source, 'default');
  assert.equal(r.quota, calcQuota('m', m(1000, 1000)), '回退默认价 $1/$3');
});

test('缓存写入分量与 fresh 的扣减关系（Anthropic 口径）', () => {
  // prompt = input + cache_read + cache_write（归一化后），fresh = prompt − cached − cw5 − cw1
  // 1M fresh($3) + 0.5M cw5($3.75) + 0.5M cw1($6) = $3 + $1.875 + $3 = $7.875
  const global = opts({ 'm': { in: 3, out: 0, cache_write_5m: 3.75, cache_write_1h: 6 } });
  assert.equal(
    calcQuota('m', { prompt_tokens: 2_000_000, completion_tokens: 0, cache_write_5m_tokens: 500_000, cache_write_1h_tokens: 500_000 }, global),
    3_937_500,
  );
  // cache_write 超过 prompt 的部分被钳掉（上游撒谎也不多收）：谎报 999_999 与
  // 实际最多 100 的结果一致
  const cwLie = { prompt_tokens: 100, completion_tokens: 0, cache_write_5m_tokens: 999_999 };
  assert.equal(
    calcQuota('m', cwLie, global),
    calcQuota('m', { prompt_tokens: 100, completion_tokens: 0, cache_write_5m_tokens: 100 }, global),
  );
});

// ---------------------------------------------------------------- 校验

test('固定单价：兼容生图取整、允许显式零、校验最大扣除与配置形状', () => {
  assert.equal(fixedUnitQuota({ mode: 'request', usd: 0 }), 0);
  assert.equal(fixedUnitQuota({ mode: 'image', usd: 0.0000001 }), 1);
  assert.equal(fixedUnitQuota({ mode: 'request', usd: 0.000005 }), 3);
  assert.equal(fixedUnitQuota({ mode: 'request', usd: 2_000_000_000 }), 1_000_000_000_000_000);
  assert.equal(fixedUnitQuota({ mode: 'image', usd: 2_000_000_000 }), null);
  assert.equal(fixedUnitQuota({ mode: 'request', usd: 20_000_000_000 }), null);
  const invalid = [
    null, { mode: 'request' }, { mode: 'image', usd: -1 }, { mode: 'request', usd: Infinity },
    { mode: 'request', usd: '0' }, { mode: 'token', usd: 0 },
    { mode: 'image', usd: 0.04, size: '1024x1024' }, { mode: 'request', usd: 0, in: 1, out: 2 },
  ];
  for (const spec of invalid) {
    assert.equal(fixedUnitQuota(spec as FixedPrice), null);
    assert.equal(validatePriceSpec(spec).ok, false);
  }
});

test('validatePriceSpec：常量与按字段表达式的合法/非法形状', () => {
  assert.ok(validatePriceSpec({ in: 1, out: 2 }).ok);
  assert.ok(validatePriceSpec({ in: 1, out: 2, cached_in: 0.5 }).ok);
  assert.ok(validatePriceSpec({ in: 0, out: 0 }).ok, '免费模型合法');
  assert.ok(validatePriceSpec({ in: 1, out: 2, cache_write_5m: 1.25, cache_write_1h: 2 }).ok, '缓存写入字段合法');
  assert.ok(!validatePriceSpec({ in: -1, out: 2 }).ok);
  assert.ok(!validatePriceSpec({ in: Number.NaN, out: 2 }).ok);
  assert.ok(!validatePriceSpec({ out: 2 }).ok, 'in 必填');
  assert.ok(!validatePriceSpec('string').ok);
  assert.ok(!validatePriceSpec(null).ok);

  // 字段费率表达式：编译 + 冒烟
  assert.ok(validatePriceSpec({ in: '4 * (context > 272k ? 0.5 : 1)', out: 20 }).ok);
  assert.ok(validatePriceSpec({ in: `0.3 * (hour("Asia/Shanghai") < 5 ? 0.5 : 1)`, out: 'has(header("x"), "fast") ? 30 : 20' }).ok);
  const bad = validatePriceSpec({ in: 'context *', out: 2 });
  assert.ok(!bad.ok && /无法编译/.test(bad.error));
  // 冒烟：费率为负的表达式被拒
  const negative = validatePriceSpec({ in: '0 - context', out: 2 });
  assert.ok(!negative.ok && /冒烟/.test(negative.error));
  // 除零在冒烟期暴露（context=0 向量）
  const divZero = validatePriceSpec({ in: '1000 / context', out: 2 });
  assert.ok(!divZero.ok && /除零/.test(divZero.error));
  // 字段值类型不对
  assert.ok(!validatePriceSpec({ in: true, out: 2 }).ok);
  assert.ok(!validatePriceSpec({ in: '', out: 2 }).ok);

  // 旧版整笔 {expr} 明确拒绝并指路
  const legacy = validatePriceSpec({ expr: 'p * 3 + c * 15' });
  assert.ok(!legacy.ok && /已移除/.test(legacy.error));
});

test('findPrice 仍用于「未定价」检测：内置+全局，不含 Key、不含默认价', () => {
  assert.ok(findPrice('gpt-4o'));
  assert.equal(findPrice('totally-unknown'), null);
  assert.ok(findPrice('totally-unknown', opts({ 'totally-unknown': { in: 1, out: 1 } })));
});

// ---------------------------------------------------------------- 管理端价格保存

function pricingFixture() {
  const db = new DatabaseSync(':memory:');
  for (const name of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(`migrations/${name}`, 'utf8'));
  }
  const result = (rows: unknown[]) => ({ results: rows, success: true, meta: {} });
  const stmt = (sql: string, binds: SQLInputValue[] = []) => {
    const exec = () => db.prepare(sql).all(...binds);
    return {
      bind: (...args: SQLInputValue[]) => stmt(sql, args), exec,
      first: async () => exec()[0] ?? null,
      all: async () => result(exec()), run: async () => result(exec()),
    };
  };
  const cache = new Map<string, string>();
  const env = {
    ADMIN_KEY: 'test-admin',
    DB: {
      prepare: stmt,
      batch: async (statements: ReturnType<typeof stmt>[]) => {
        db.exec('BEGIN');
        try {
          const out = statements.map((s) => result(s.exec()));
          db.exec('COMMIT');
          return out;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      },
    },
    CACHE: {
      get: async (k: string, type?: string) => !cache.has(k) ? null : type === 'json' ? JSON.parse(cache.get(k)!) : cache.get(k),
      put: async (k: string, value: string) => { cache.set(k, value); },
      delete: async (k: string) => { cache.delete(k); },
    },
  } as unknown as Env;
  async function call(path: string, method = 'GET', body?: unknown) {
    return api.request(path, {
      method, headers: { Authorization: 'Bearer test-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, env);
  }
  return { db, call };
}

test('价格保存：全局与渠道的 token、按次、按张价保存后按原规格读取', async () => {
  const { db, call } = pricingFixture();
  try {
    const prices = { chat: { in: 2, out: 'context > 272k ? 5 : 3' }, usageFree: { mode: 'request', usd: 0 }, artwork: { mode: 'image', usd: 0.04 } };
    const global = await call('/pricing/overrides', 'PUT', { overrides: prices });
    assert.equal(global.status, 200, await global.clone().text());
    assert.deepEqual((await global.json()).data.overrides, prices);
    const bad = await call('/pricing/overrides', 'PUT', { overrides: { artwork: { mode: 'image', usd: 2_000_000_000 } } });
    assert.equal(bad.status, 400, await bad.clone().text());
    assert.equal((await call('/pricing/overrides', 'PUT', { default_price: { in: 1, out: 2 } })).status, 200);
    assert.deepEqual((await (await call('/pricing')).json()).data.global_overrides, prices);

    const channel = await call('/channels', 'POST', { name: 'mixed pricing', models: 'chat,usageFree,artwork', price_config: prices });
    assert.equal(channel.status, 200, await channel.clone().text());
    const { id, price_config } = (await channel.json()).data;
    assert.deepEqual(price_config, prices);
    const invalidChannel = await call(`/channels/${id}`, 'PUT', { price_config: { artwork: { mode: 'image', usd: 0.04, size: '1024x1024' } } });
    assert.equal(invalidChannel.status, 400, await invalidChannel.clone().text());
    assert.deepEqual((await (await call('/channels')).json()).data[0].price_config, prices);
    const cleared = await call(`/channels/${id}`, 'PUT', { price_config: null });
    assert.equal(cleared.status, 200, await cleared.clone().text());
    assert.equal((await cleared.json()).data.price_config, null);
  } finally { db.close(); }
});

test('价格保存：未知模型的兜底价只能是 token 常量或 null', async () => {
  const { db, call } = pricingFixture();
  try {
    for (const defaultPrice of [{ mode: 'request', usd: 0.01 }, { mode: 'image', usd: 0 }, { in: 'context + 1', out: 2 }]) {
      const dedicated = await call('/pricing/overrides', 'PUT', { default_price: defaultPrice });
      assert.equal(dedicated.status, 400, await dedicated.clone().text());
      const generic = await call('/options', 'PUT', { DefaultPrice: defaultPrice });
      assert.equal(generic.status, 400, await generic.clone().text());
    }
    const tokenDefault = await call('/pricing/overrides', 'PUT', { default_price: { in: 0, out: 2 } });
    assert.equal(tokenDefault.status, 200, await tokenDefault.clone().text());
    assert.deepEqual((await (await call('/pricing')).json()).data.default_price, { in: 0, out: 2 });
    const clear = await call('/pricing/overrides', 'PUT', { default_price: null });
    assert.equal(clear.status, 200, await clear.clone().text());
    assert.equal((await clear.json()).data.default_price, null);
  } finally { db.close(); }
});

test('价格保存：CLI 支持固定美元单价，拒绝空白美元与混合 token 字段', async () => {
  const { db, call } = pricingFixture();
  try {
    const cli = async (command: string) => (await (await call('/cli', 'POST', { command })).json()).data;
    for (const [model, mode, value, unit] of [['chat', 'request', '0', '次'], ['artwork', 'image', '0.04', '张']]) {
      const saved = await cli(`price set ${model} mode=${mode} usd=${value}`);
      assert.ok(saved.ok, saved.output);
      const shown = await cli(`price get ${model}`);
      assert.ok(shown.ok, shown.output);
      assert.ok(shown.output.includes(`$${value}/${unit}`), shown.output);
      const listed = await cli(`price list ${model}`);
      assert.ok(listed.output.includes(`$${value}/${unit}`), listed.output);
    }
    for (const invalid of ['mode=request usd=', 'mode=image usd=0.04 in=0 out=0', 'mode=unexpected usd=0.04']) {
      const saved = await cli(`price set artwork ${invalid}`);
      assert.equal(saved.ok, false, saved.output);
    }
    assert.deepEqual((await (await call('/pricing')).json()).data.global_overrides, {
      chat: { mode: 'request', usd: 0 }, artwork: { mode: 'image', usd: 0.04 },
    });
  } finally { db.close(); }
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
console.log(`\npricing: ${tests.length} passed`);
