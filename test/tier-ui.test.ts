/**
 * 渠道表单的「服务档位」面板：逐模型声明支持哪些档位、不指定时用哪个、要不要强制，外加计费口径。
 *
 * 为什么要有它（2026-12-11）：服务档位功能上线时只做了后端、CLI 和文档，页面上只能手写
 * channels.config 里的那段 JSON。HPD 的 Gemini 氢指定 flex 实打实半价，却没法在界面上配。
 *
 * 钉住：
 *   1. 常用档位按渠道类型给；不涉及的类型不出面板；
 *   2. 已有配置（对象写法 / 简写 / 计费口径）读出来是规范的行状态，读回与保存互为逆运算；
 *   3. 不自洽的行（没勾档位、默认档位不在清单里、强制却没默认）在保存前就拦下；
 *   4. 写回 config 时其余键原样保留；面板没动过就不碰手写的 JSON；
 *   5. 换渠道类型时已勾的档位按新清单重新归类，不丢。
 *
 * SPA 是单文件、没有模块可 import：public/index.html 里 // @tier-ui-begin … // @tier-ui-end
 * 之间除 wireTiers 外都是纯函数，这里抽出来在 Node 里跑；wireTiers 用最小假 DOM 接线。
 *
 * Run: npm run test:tier-ui
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const HTML = readFileSync(resolve('public/index.html'), 'utf8');

const SRC = (() => {
  const m = /\/\/ @tier-ui-begin[^\n]*\n([\s\S]*?)\/\/ @tier-ui-end/.exec(HTML);
  assert.ok(m, 'index.html 里必须有 // @tier-ui-begin … // @tier-ui-end 这一段');
  return m![1];
})();

type Rule = { tiers: string[]; default?: string; force?: true };
type Row = { on: boolean; tiers: string[]; other: string; def: string; force: boolean };
type Settings = { rules: Record<string, Rule>; billing: string };

type TierUi = {
  tierOptionsOf: (type: string) => string[][];
  tierSettingsFromConfig: (configText: string) => Settings;
  tierRowFromRule: (rule: Rule | undefined, options: string[][]) => Row;
  ruleFromRow: (row: Row, model: string) => Rule;
  rulesFromRows: (rows: Record<string, Row>) => Record<string, Rule>;
  applyTierEvent: (rows: Record<string, Row>, model: string, kind: string, value: unknown) => Row;
  canonicalTierSettings: (s: Settings) => Settings;
  withTierSettings: (configText: string, settings: Settings) => string;
  readTierSettings: (dlg: any, type: string) => Settings;
  tierRowsHtml: (models: string[], getRow: (m: string) => Row, options: string[][]) => string;
  wireTiers: (dlg: any, ch: any) => void;
  esc: (s: unknown) => string;
  val: (dlg: any, id: string) => string;
};

/** 页面里的 esc / val 是面板用到的两个通用小函数，一并带上。 */
function load(): TierUi {
  const esc = /const esc = [^\n]*\n/.exec(HTML);
  const val = /const val = [^\n]*\n/.exec(HTML);
  assert.ok(esc && val, 'index.html 里必须有 esc 和 val');
  return new Function(esc![0] + val![0] + SRC + '\nreturn { tierOptionsOf, tierSettingsFromConfig, tierRowFromRule, ruleFromRow, rulesFromRows, applyTierEvent, canonicalTierSettings, withTierSettings, readTierSettings, tierRowsHtml, wireTiers };')() as TierUi;
}
const T = load();

const GEMINI = T.tierOptionsOf('gemini');
const OPENAI = T.tierOptionsOf('openai');

/* ------------------------------------------------------------- 常用档位与读取 */

test('常用档位按渠道类型给；不涉及的类型不出面板', () => {
  assert.deepEqual(GEMINI.map((o) => o[0]), ['default', 'flex', 'priority']);
  for (const t of ['openai', 'openai-responses', 'azure']) assert.deepEqual(T.tierOptionsOf(t).map((o) => o[0]), ['default', 'flex', 'fast', 'ultrafast'], t);
  assert.deepEqual(T.tierOptionsOf('anthropic').map((o) => o[0]), ['default', 'fast']);
  for (const t of ['decisions', 'systemone', 'unknown', '']) assert.deepEqual(T.tierOptionsOf(t), [], t);
});

test('读已有配置：对象写法、简写、计费口径；坏 JSON / 坏规则按没配处理', () => {
  assert.deepEqual(T.tierSettingsFromConfig(''), { rules: {}, billing: '' });
  const s = T.tierSettingsFromConfig(JSON.stringify({
    api_version: '2024-10-21',
    service_tier: {
      'gemini-4-hydrogen': { tiers: ['flex', 'priority', 'default'], default: 'flex' },
      'gpt-6-astra': { tiers: ['ultrafast'], default: 'ultrafast', force: true },
      'gemini-4-neon': 'flex',
      'gemini-4-argon': '   ',
      broken: { tiers: ['', '  '] },
      nodefault: { tiers: ['flex'], default: '' },
    },
    service_tier_billing: 'served',
  }));
  assert.deepEqual(s.billing, 'served');
  assert.deepEqual(s.rules, {
    'gemini-4-hydrogen': { tiers: ['flex', 'priority', 'default'], default: 'flex' },
    'gpt-6-astra': { tiers: ['ultrafast'], default: 'ultrafast', force: true },
    'gemini-4-neon': { tiers: ['flex'], default: 'flex' },
    nodefault: { tiers: ['flex'] },
  }, '空白简写、一个档位名都没有的规则都按没配处理');
  assert.deepEqual(T.tierSettingsFromConfig('{不是 json'), { rules: {}, billing: '' });
  assert.deepEqual(T.tierSettingsFromConfig('{"service_tier":"flex","service_tier_billing":"whatever"}'), { rules: {}, billing: '' }, '不认识的计费口径按默认');
});

test('行状态 ↔ 规则：常用档位按清单顺序勾选，其余名字放「其他」；读回与保存互为逆运算', () => {
  const row = T.tierRowFromRule({ tiers: ['auto', 'priority', 'flex', 'scale'], default: 'scale', force: true }, GEMINI);
  assert.deepEqual(row, { on: true, tiers: ['flex', 'priority'], other: 'auto, scale', def: 'scale', force: true });
  assert.deepEqual(T.ruleFromRow(row, 'm'), { tiers: ['flex', 'priority', 'auto', 'scale'], default: 'scale', force: true });
  assert.deepEqual(T.tierRowFromRule(undefined, GEMINI), { on: false, tiers: [], other: '', def: '', force: false });

  // 同一条规则在 OpenAI 系渠道上归类不同：priority 不是那一侧的常用名，落到「其他」。
  const onOpenai = T.tierRowFromRule({ tiers: ['fast', 'priority'] }, OPENAI);
  assert.deepEqual(onOpenai.tiers, ['fast']);
  assert.equal(onOpenai.other, 'priority');
});

test('不自洽的行在保存前就拦下，并说清楚是哪个模型哪里不对', () => {
  const base = { on: true, tiers: ['flex'], other: '', def: '', force: false };
  assert.throws(() => T.ruleFromRow({ ...base, tiers: [], other: ' , ' }, 'gemini-4-neon'), /gemini-4-neon 启用了服务档位，但一个档位都没勾/);
  assert.throws(() => T.ruleFromRow({ ...base, def: 'priority' }, 'gemini-4-neon'), /默认档位「priority」不在它允许的档位里/);
  assert.throws(() => T.ruleFromRow({ ...base, force: true }, 'gemini-4-neon'), /勾了「强制」，要先选/);
  assert.deepEqual(T.ruleFromRow({ ...base, other: 'auto, auto , scale ', def: 'scale' }, 'm'), { tiers: ['flex', 'auto', 'scale'], default: 'scale' }, '自定义档位去空白、去重，也能当默认');
});

/* ----------------------------------------------------------------- 写回 config */

test('写回 config：其余键原样保留；没有规则就删掉 service_tier；整个 config 空了返回空串', () => {
  const rules = { 'gemini-4-hydrogen': { tiers: ['flex', 'priority', 'default'], default: 'flex' } };
  const out = JSON.parse(T.withTierSettings('{"api_version":"2024-10-21","decisions_path":"decide"}', { rules, billing: '' }));
  assert.deepEqual(out, { api_version: '2024-10-21', decisions_path: 'decide', service_tier: rules });
  assert.deepEqual(JSON.parse(T.withTierSettings('', { rules, billing: 'served' })), { service_tier: rules, service_tier_billing: 'served' });

  const cleared = JSON.parse(T.withTierSettings(JSON.stringify({ service_tier: rules, service_tier_billing: 'served', extra_headers: { a: '1' } }), { rules: {}, billing: '' }));
  assert.deepEqual(cleared, { extra_headers: { a: '1' } }, '清空面板 = 删掉这两个键，别的键不动');
  assert.equal(T.withTierSettings('{"service_tier":{"m":"flex"}}', { rules: {}, billing: '' }), '');
  assert.throws(() => T.withTierSettings('{坏', { rules: {}, billing: '' }), /不是合法 JSON/);
  assert.throws(() => T.withTierSettings('[1]', { rules: {}, billing: '' }), /必须是一个 JSON 对象/);

  // 往返：读出来 → 写回去 → 再读，设置不变。
  const settings = { rules, billing: 'served' };
  assert.deepEqual(T.canonicalTierSettings(T.tierSettingsFromConfig(T.withTierSettings('', settings))), T.canonicalTierSettings(settings));
});

test('「面板改没改」按规范化形态比：档位顺序、键顺序不同不算改', () => {
  const a = T.tierSettingsFromConfig('{"service_tier":{"gemini-4-hydrogen":{"tiers":["flex","priority","default"],"default":"flex"}},"service_tier_billing":"served"}');
  const b: Settings = { billing: 'served', rules: { 'gemini-4-hydrogen': { default: 'flex', tiers: ['default', 'flex', 'priority'] } } };
  assert.equal(JSON.stringify(T.canonicalTierSettings(b)), JSON.stringify(T.canonicalTierSettings(a)));
  assert.notEqual(JSON.stringify(T.canonicalTierSettings({ ...b, billing: '' })), JSON.stringify(T.canonicalTierSettings(a)), '计费口径变了才算改');
});

/* --------------------------------------------------------- 事件只改状态 */

test('事件只改状态：启用、勾档位、填其他、选默认、勾强制', () => {
  const rows: Record<string, Row> = {};
  T.applyTierEvent(rows, 'm', 'on', true);
  assert.deepEqual(rows.m, { on: true, tiers: [], other: '', def: '', force: false }, '第一次碰这个模型时自动建行');
  T.applyTierEvent(rows, 'm', 'tier', ['flex', true]);
  T.applyTierEvent(rows, 'm', 'tier', ['flex', true]);
  T.applyTierEvent(rows, 'm', 'tier', ['priority', true]);
  T.applyTierEvent(rows, 'm', 'tier', ['priority', false]);
  assert.deepEqual(rows.m.tiers, ['flex'], '重复勾不去重也不重复，取消勾选移除');
  T.applyTierEvent(rows, 'm', 'other', 'auto, scale');
  T.applyTierEvent(rows, 'm', 'def', 'scale');
  T.applyTierEvent(rows, 'm', 'force', true);
  assert.deepEqual(T.rulesFromRows(rows), { m: { tiers: ['flex', 'auto', 'scale'], default: 'scale', force: true } });
  T.applyTierEvent(rows, 'm', 'on', false);
  assert.deepEqual(T.rulesFromRows(rows), {}, '没启用的行不产生规则（它的勾选保留着，重新启用还在）');
  assert.deepEqual(rows.m.tiers, ['flex']);
});

test('渲染：启用的行控件可用，没启用的行控件禁用；「不指定时用」的选项 = 常用勾选 ∪ 其他', () => {
  const off = T.tierRowFromRule(undefined, GEMINI);
  const on: Row = { on: true, tiers: ['flex'], other: 'auto', def: 'auto', force: false };
  const html = T.tierRowsHtml(['gemini-4-neon', 'gemini-4-hydrogen'], (m) => (m === 'gemini-4-hydrogen' ? on : off), GEMINI);
  const neon = html.slice(0, html.indexOf('data-stm="gemini-4-hydrogen"'));
  const hydro = html.slice(html.indexOf('data-stm="gemini-4-hydrogen"'));
  assert.match(neon, /data-stt="flex" style="width:auto" disabled/, '没启用的行：档位勾选框禁用');
  assert.match(neon, /<select data-std style="width:auto" disabled>/, '没启用的行：默认档位下拉禁用');
  assert.doesNotMatch(hydro, /disabled/, '启用的行：没有禁用的控件');
  assert.match(hydro, /data-stt="flex" style="width:auto" checked/, '已勾的档位回填勾选');
  const opts = [...hydro.matchAll(/<option value="([^"]*)"/g)].map((x) => x[1]);
  assert.deepEqual(opts, ['', 'flex', 'auto'], '不注入 + 常用勾选 + 其他');
  assert.match(hydro, /<option value="auto" selected>/, '默认档位回填选中');
  assert.match(hydro, /value="auto"/, '「其他」文本回填');
});

/* ------------------------------------------------------- 接线（最小假 DOM） */

type FakeEl = { value: string; innerHTML: string; dataset: Record<string, string>; listeners: Record<string, Array<(e: any) => void>>; addEventListener: (ev: string, fn: (e: any) => void) => void };
const el = (): FakeEl => {
  const e: FakeEl = { value: '', innerHTML: '', dataset: {}, listeners: {}, addEventListener: (ev, fn) => void (e.listeners[ev] ||= []).push(fn) };
  return e;
};
/** 打开编辑框：按渠道行搭出面板用得到的那几个元素，返回可触发的入口。 */
function openDialog(ch: Record<string, unknown>) {
  const byId: Record<string, FakeEl> = { tierBox: el(), tierRows: el(), stBilling: el(), type: el(), models: el() };
  // 换渠道类型时面板整体重画，再按 id 找回计费口径下拉。
  (byId.tierBox as any).querySelector = (sel: string) => (sel === '#stBilling' ? byId.stBilling : null);
  byId.type.value = String(ch.type || 'gemini');
  byId.models.value = String(ch.models || '');
  const dlg = { querySelector: (sel: string) => byId[sel.slice(1)] ?? null };
  T.wireTiers(dlg, ch);
  const target = (stm: string, attrs: Record<string, string>, state: { checked?: boolean; value?: string } = {}) => ({
    ...state,
    id: '',
    attrs,
    hasAttribute: (a: string) => a in attrs,
    getAttribute: (a: string) => attrs[a],
    closest: (sel: string) => (sel === '[data-stm]' ? { dataset: { stm }, querySelector: () => null } : null),
  });
  return {
    dlg,
    byId,
    change: (t: unknown) => byId.tierBox.listeners.change.forEach((fn) => fn({ target: t })),
    input: (t: unknown) => byId.tierBox.listeners.input.forEach((fn) => fn({ target: t })),
    target,
    H: 'gemini-4-hydrogen',
  };
}

test('接线：勾选 → 状态 → 保存时收成规则；没动面板就不算改过', () => {
  const d = openDialog({ type: 'gemini', models: 'gemini-4-hydrogen, gemini-4-neon' });
  assert.match(d.byId.tierRows.innerHTML, /data-stm="gemini-4-hydrogen"/);
  assert.match(d.byId.tierRows.innerHTML, /data-stm="gemini-4-neon"/);
  assert.equal(JSON.stringify(T.canonicalTierSettings(T.readTierSettings(d.dlg, 'gemini'))), d.dlg._tierInit, '刚打开：没改过');

  d.change(d.target(d.H, { 'data-ste': '' }, { checked: true }));
  d.change(d.target(d.H, { 'data-stt': 'flex' }, { checked: true }));
  d.change(d.target(d.H, { 'data-stt': 'priority' }, { checked: true }));
  d.change(d.target(d.H, { 'data-std': '' }, { value: 'flex' }));
  d.change(d.target(d.H, { 'data-stf': '' }, { checked: true }));
  assert.deepEqual(T.readTierSettings(d.dlg, 'gemini'), {
    billing: '',
    rules: { 'gemini-4-hydrogen': { tiers: ['flex', 'priority'], default: 'flex', force: true } },
  }, '没启用 Neon，它不产生规则');
  assert.notEqual(JSON.stringify(T.canonicalTierSettings(T.readTierSettings(d.dlg, 'gemini'))), d.dlg._tierInit, '动过面板：算改了');

  // 取消勾掉默认档位：默认跟着清空，不留一个不在清单里的默认值。
  d.change(d.target(d.H, { 'data-stt': 'flex' }, { checked: false }));
  assert.equal(d.dlg._tierRows[d.H].def, '');
  assert.match(d.byId.tierRows.innerHTML, /<option value="">不注入<\/option>/);
  assert.throws(() => T.readTierSettings(d.dlg, 'gemini'), /勾了「强制」，要先选/, '默认被清掉后，「强制」就不再自洽——保存前拦下');
  d.change(d.target(d.H, { 'data-stt': 'flex' }, { checked: true }));
  d.change(d.target(d.H, { 'data-std': '' }, { value: 'flex' }));
  assert.deepEqual(T.readTierSettings(d.dlg, 'gemini').rules[d.H], { tiers: ['priority', 'flex'], default: 'flex', force: true }, '重新勾回来后恢复自洽（档位按勾选先后排）');

  // 启用了却一个档位都没勾：保存前拦下，并指出是哪个模型。
  d.change(d.target('gemini-4-neon', { 'data-ste': '' }, { checked: true }));
  assert.throws(() => T.readTierSettings(d.dlg, 'gemini'), /gemini-4-neon 启用了服务档位/);
});

test('接线：「其他」边输入边生效；换渠道类型后已勾档位按新清单重新归类；计费口径可改', () => {
  const d = openDialog({ type: 'gemini', models: 'gemini-4-hydrogen', config: '{"service_tier":{"gemini-4-hydrogen":{"tiers":["flex","priority"],"default":"priority"}},"service_tier_billing":"served"}' });
  assert.equal(d.byId.stBilling.value, 'served', '计费口径回填');
  assert.equal(d.dlg._tierRows[d.H].def, 'priority');
  assert.equal(JSON.stringify(T.canonicalTierSettings(T.readTierSettings(d.dlg, 'gemini'))), d.dlg._tierInit, '已有配置读出来 = 没改过，保存时不会去碰 config');

  d.input(d.target(d.H, { 'data-stc': '' }, { value: 'auto' }));
  assert.equal(d.dlg._tierRows[d.H].other, 'auto');

  d.byId.type.value = 'openai';
  d.byId.type.listeners.change.forEach((fn) => fn({}));
  const row = d.dlg._tierRows[d.H];
  assert.deepEqual(row.tiers, ['flex'], 'flex 在 OpenAI 系也是常用档位，保持勾选');
  assert.equal(row.other, 'priority, auto', 'priority 在 OpenAI 系不是常用名，落到「其他」');
  assert.equal(row.def, 'priority', '默认档位不丢');
  assert.deepEqual(T.readTierSettings(d.dlg, 'openai').rules[d.H].tiers, ['flex', 'priority', 'auto']);

  d.change({ id: 'stBilling', value: '', hasAttribute: () => false, closest: () => null });
  assert.equal(T.readTierSettings(d.dlg, 'openai').billing, '');
  d.byId.type.value = 'decisions';
  d.byId.type.listeners.change.forEach((fn) => fn({}));
  assert.deepEqual(T.readTierSettings(d.dlg, 'decisions'), { rules: {}, billing: '' }, '换成不涉及的类型：面板不出，设置按清空算');
});

test('整段页面脚本可解析；面板在渠道表单里，新建和编辑都接上，保存走合并', () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(HTML);
  assert.ok(script);
  assert.doesNotThrow(() => new Function(script![1]));
  assert.match(HTML, /<div id="tierBox">\$\{tierPanelInner\(/, '渠道表单里有面板容器');
  assert.equal((HTML.match(/wireTiers\(dlg, ch\)/g) ?? []).length, 1, '在 wire 里调用一次（新建、编辑共用 wire）');
  assert.match(HTML, /const tiersNow = readTierSettings\(dlg, body\.type\);\s*if \(JSON\.stringify\(canonicalTierSettings\(tiersNow\)\) !== dlg\._tierInit\) body\.config = withTierSettings\(body\.config, tiersNow\);/, '保存：改过了才合并进 config');
  assert.match(HTML, /id="pcRows"[\s\S]*id="tierBox"[\s\S]*<textarea id="config">/, '面板位置：价格覆盖之后、额外配置 JSON 之前');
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
