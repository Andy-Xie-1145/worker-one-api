import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// 单文件 SPA：执行管理弹窗实际使用的草稿转换/渲染/接线逻辑，不发出真实请求。
const HTML = readFileSync(resolve('public/index.html'), 'utf8');
const script = /<script>([\s\S]*)<\/script>/.exec(HTML);
const esc = /const esc = [^\n]*\n/.exec(HTML);
const ts = /const ts = [^\n]*\n/.exec(HTML);
const val = /const val = [^\n]*\n/.exec(HTML);
const src = /\/\/ @model-probe-ui-begin[^\n]*\n([\s\S]*?)\/\/ @model-probe-ui-end/.exec(HTML);
assert.ok(src && script && esc && ts && val);
assert.doesNotThrow(() => new Function(script[1]));

const load = (api?: Function, dialog?: Function, confirm?: Function) =>
  new Function('api', 'dialog', 'confirm', 'toast', esc[0] + ts[0] + val[0] + src[1] +
    '\nreturn { probeChannelVisible, probeDraft, probeConfig, probeOptionHtml, probeModelHtml, readProbeDraft, openModelProbe };')(
    api, dialog, confirm, () => {},
  );
const T = load();

const disabled = {
  enabled: false, actions: [] as string[], expected_model: '', fallback_models: [], direct_min: null, fallback_min: null,
  concentration_min: null, concentration_max_models: null, interval_hours: 2,
};
const enabled = {
  enabled: true, actions: ['email', 'degrade'], expected_model: 'reference/exact-v2', fallback_models: ['reference/older-1', 'reference/older-2'],
  direct_min: 0.58, fallback_min: 0.253, concentration_min: 0.03, concentration_max_models: 5, interval_hours: 12,
};
const row = {
  model: 'public-A', upstream_model: 'upstream-A', supported: true, config: enabled,
  last_result: { status: 'suspected', reason: '<reason>', checked_at: 1797868800, prediction: 'reference/older-2',
    primary_probability: 0.58, concentration_count: 4, candidates: [{ model: '<candidate>', probability: 0.125 }] },
  next_run_at: 1797912000, mail_state: 'pending',
};
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test('未经配置默认关闭、间隔 2h、阈值与 ID 留空', () => {
  const draft = T.probeDraft(null);
  assert.equal(draft.enabled, false);
  assert.equal(draft.direct_min, '');
  assert.equal(draft.fallback_min, '');
  assert.equal(draft.concentration_min, '');
  assert.equal(draft.concentration_max_models, '');
  assert.equal(draft.interval_hours, '2');
  assert.deepEqual(T.probeConfig(draft), disabled);
});

test('配置往返：API 比例与 UI 百分比换算，候补模型 ID 不截断或改写', () => {
  const draft = T.probeDraft(enabled);
  assert.equal(draft.direct_min, '58');
  assert.equal(draft.fallback_min, '25.3');
  assert.equal(draft.concentration_min, '3');
  assert.equal(draft.fallback_models, 'reference/older-1\nreference/older-2');
  assert.equal(draft.concentration_max_models, '5');
  for (const interval_hours of [2, 4, 6, 12, 24]) {
    const config = { ...enabled, interval_hours };
    assert.deepEqual(T.probeConfig(T.probeDraft(config)), config);
  }
  assert.deepEqual(T.probeConfig({ ...draft, enabled: false }), { ...enabled, enabled: false });
});

test('启用校验：精确 ID 和直接阈值必填，候补为空时不要求其判定条件', () => {
  const draft = { ...T.probeDraft(null), enabled: true };
  assert.throws(() => T.probeConfig(draft), /参考模型 ID/);
  assert.throws(() => T.probeConfig({ ...draft, expected_model: 'v2' }), /直接命中概率阈值/);
  const direct = { ...draft, expected_model: ' v2 ', direct_min: '0' };
  assert.deepEqual(T.probeConfig(direct), { ...disabled, enabled: true, expected_model: 'v2', direct_min: 0 });
  for (const bad of ['-1', '100', '120', 'NaN']) assert.throws(() => T.probeConfig({ ...direct, direct_min: bad }), /直接命中概率阈值/);
  assert.throws(() => T.probeConfig({ ...direct, interval_hours: '3' }), /探测间隔/);
  assert.throws(() => T.probeConfig({ ...direct, expected_model: 'x'.repeat(257) }), /256/);
});

test('非空候补要求全部三个条件；独占上限为整数且至少 3；候补不可重复', () => {
  const draft = T.probeDraft(enabled);
  for (const field of ['fallback_min', 'concentration_min', 'concentration_max_models']) {
    assert.throws(() => T.probeConfig({ ...draft, [field]: '' }), /请填写/);
  }
  for (const edge of ['2', '3.1', 'Infinity', '10001']) assert.throws(() => T.probeConfig({ ...draft, concentration_max_models: edge }), /3 至 10000 的整数/);
  assert.throws(() => T.probeConfig({ ...draft, fallback_min: '100' }), /候补命中概率阈值/);
  assert.throws(() => T.probeConfig({ ...draft, concentration_min: '100' }), /集中度概率阈值/);
  assert.throws(() => T.probeConfig({ ...draft, fallback_models: 'x\n x' }), /不能重复/);
  assert.throws(() => T.probeConfig({ ...draft, fallback_models: enabled.expected_model }), /不能包含参考模型/);
  assert.throws(() => T.probeConfig({ ...draft, fallback_models: Array.from({ length: 33 }, (_, i) => String(i)).join('\n') }), /32 个/);
  assert.deepEqual(T.probeConfig({ ...draft, fallback_models: 'a\r\n b\n\n', concentration_max_models: '3' }),
    { ...enabled, fallback_models: ['a', 'b'], concentration_max_models: 3 });
});

test('配置及状态渲染：实际上游、已配置模型、最近结果、下次计划与邮件状态；用户值全部转义', () => {
  const html = T.probeModelHtml(row);
  assert.match(html, /实际请求的上游模型.*upstream-A/);
  assert.match(html, /疑似不匹配/);
  assert.match(html, /&lt;reason&gt;/);
  assert.match(html, /待发送/);
  assert.match(html, /检测时间/);
  assert.match(html, /下次计划/);
  assert.match(html, /参考模型概率<\/dt><dd>58%/);
  assert.match(T.probeModelHtml({ ...row, last_result: { ...row.last_result, reason: 'expected_model_absent' } }), /参考模型不在评分结果中/);
  assert.match(html, /集中度模型数<\/dt><dd>4/);
  assert.match(html, /&lt;candidate&gt;.*12\.5%/);
  assert.match(html, /id="probeEnabled" type="checkbox" checked/);
  assert.match(html, /id="probeDirect"[^>]*value="58"/);
  assert.match(html, /<option value="12" selected>/);
  assert.match(html, /集中度模型数上限（不含）/);
  assert.match(html, /候补模型仅影响判定，不改变实际请求的模型或路由/);
  assert.doesNotMatch(html, /<reason>|<candidate>/);
  assert.match(T.probeModelHtml({ ...row, last_result: { ...row.last_result, status: 'pass' } }), /通过/);
  assert.match(T.probeModelHtml({ ...row, last_result: { ...row.last_result, status: 'inconclusive' } }), /证据不足/);
  const fresh = T.probeModelHtml({ ...row, last_result: null, config: null, mail_state: null, next_run_at: null });
  assert.match(fresh, /尚无结果/);
  assert.match(fresh, /id="probeDirect"[^>]*value=""/);
  assert.match(fresh, /<option value="2" selected>/);
  assert.doesNotMatch(fresh, /id="probeEnabled" type="checkbox" checked/);
});

test('不支持模型不可编辑；不支持渠道不出按钮；API 的 supported 决定可配置模型', () => {
  for (const type of ['openai-images', 'decisions', 'systemone', 'unknown']) assert.equal(T.probeChannelVisible(type), false, type);
  for (const type of ['openai', 'openai-responses', 'anthropic', 'gemini', 'azure']) assert.equal(T.probeChannelVisible(type), true, type);
  const html = T.probeModelHtml({ ...row, supported: false });
  assert.match(html, /不支持探针/);
  assert.match(html, /id="probeFields" disabled/);
  assert.match(html, /已有配置（仅供查看）/);
  assert.doesNotMatch(T.probeModelHtml({ ...row, supported: false, config: null }), /id="probeFields"/);
  assert.match(T.probeOptionHtml([row, { ...row, supported: false, model: '<blocked>' }, { ...row, model: 'new', config: null }]), /public-A（已启用）.*&lt;blocked&gt;（不支持）.*new（未启用）/);
  assert.match(T.probeModelHtml(null), /尚无可配置的模型/);
  assert.match(HTML, /probeChannelVisible\(ch\.type\) \? ` <button data-model-probe=/);
});

// 最小 DOM 接线：让 editor 渲染真实 HTML 后给 readProbeDraft 回填控件，收集 GET/PUT，不依赖 Worker。
function dialogFixture(confirmSwitch: () => boolean = () => true, ready = false, runError = '') {
  let elements: Record<string, any> = {};
  let save: (dlg: any) => Promise<unknown>;
  let dlg: any;
  let body = '';
  let editorHtml = '';
  const calls: Array<{ path: string; opts?: { method: string; body: any } }> = [];
  const rows = [row, { ...row, model: 'public-B', config: null }, { ...row, model: 'decision-only', supported: false, config: null }];
  const api = async (path: string, opts?: { method: string; body: any }) => {
    calls.push({ path, opts });
    if (opts?.method === 'PUT') {
      const selected = rows.find((r) => r.model === opts.body.model);
      assert.ok(selected);
      selected.config = opts.body.config;
    } else if (opts?.method === 'POST') {
      if (runError) throw new Error(runError);
      rows[0] = { ...rows[0], last_result: { ...row.last_result, status: 'pass' } };
    } else return { models: rows, runtime_ready: ready };
  };
  const dialog = (_title: string, html: string, onSave: any, okLabel: string) => {
    body = html;
    assert.equal(okLabel, '保存当前模型');
    save = onSave;
    elements = { '#probeModel': { value: '' }, '[data-ok]': {}, '[data-x]': {}, '#probeEditor': {
      set innerHTML(html: string) {
        editorHtml = html;
        // 只模拟本弹窗使用到的输入项；从实际渲染的值回填。
        for (const id of ['probeEnabled', 'probeExpected', 'probeDirect', 'probeFallbackMin', 'probeConcentration', 'probeMax', 'probeAction-email', 'probeAction-webhook', 'probeAction-degrade', 'probeMailTo']) {
          const tag = new RegExp(`<input id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
          elements['#' + id] = { checked: tag.includes(' checked'), value: (/value="([^"]*)"/.exec(tag) ?? [])[1] ?? '', validity: { badInput: false } };
        }
        elements['#probeInterval'] = { value: /<option value="(\d+)" selected>/.exec(html)?.[1] || '' };
        elements['#probeFallback'] = { value: /<textarea id="probeFallback"[^>]*>([\s\S]*?)<\/textarea>/.exec(html)?.[1] || '' };
        elements['#probeFields'] = {};
        elements['#probeRun'] = html.includes('id="probeRun"') ? { disabled: /id="probeRun" disabled/.test(html) } : null;
        elements['#probeRunStatus'] = {};
      },
    } };
    dlg = { querySelector: (selector: string) => elements[selector], setAttribute() {}, addEventListener() {} };
    return dlg;
  };
  const U = load(api, dialog, confirmSwitch);
  return { open: () => U.openModelProbe({ id: 17, name: 'c' }), calls, rows,
    body: () => body, html: () => editorHtml, el: (id: string) => elements[id],
    choose: (model: string) => { const select = elements['#probeModel']; select.value = model; select.onchange(); },
    save: () => save(dlg),
  };
}

test('接线：GET 打开、切模型独立配置、只 PUT 当前模型、再次打开读最新配置', async () => {
  const f = dialogFixture();
  await f.open();
  assert.equal(f.calls[0].path, '/channels/17/model-probes');
  assert.equal(f.calls[0].opts, undefined);
  assert.equal(f.el('#probeModel').value, 'public-A');
  assert.equal(f.el('#probeDirect').value, '58');
  assert.match(f.body(), /每轮将向本渠道的上游发送 3 次请求，可能产生上游费用/);
  assert.match(f.html(), /连续两次有效不匹配后的操作/);
  assert.match(f.body(), /并非模型身份的确证/);
  assert.match(f.html(), /运行环境尚未就绪/);
  assert.equal(f.el('#probeRun').disabled, true);
  f.choose('decision-only');
  assert.equal(f.el('[data-ok]').disabled, true);
  await assert.rejects(f.save(), /不支持探针/);
  f.choose('public-B');
  assert.equal(f.el('[data-ok]').disabled, false);
  assert.equal(f.el('#probeEnabled').checked, false);
  assert.equal(f.el('#probeDirect').value, '');
  f.el('#probeEnabled').checked = true;
  f.el('#probeExpected').value = 'new/exact';
  f.el('#probeDirect').value = '32.5';
  f.el('#probeInterval').value = '4';
  const config = { ...disabled, enabled: true, expected_model: 'new/exact', direct_min: 0.325, interval_hours: 4 };
  await f.save();
  assert.deepEqual(f.calls[1], { path: '/channels/17/model-probes', opts: { method: 'PUT', body: { model: 'public-B', config } } });
  assert.deepEqual(f.rows[0].config, enabled);
  await f.open();
  assert.equal(f.calls[2].opts, undefined);
  f.choose('public-B');
  assert.equal(f.el('#probeDirect').value, '32.5');
  assert.equal(f.el('#probeEnabled').checked, true);
});

test('未保存切换模型需要确认；浏览器数字输入无效不能保存', async () => {
  const f = dialogFixture(() => false);
  await f.open();
  f.el('#probeDirect').value = '61';
  f.el('#probeEditor').oninput();
  f.choose('public-B');
  assert.equal(f.el('#probeModel').value, 'public-A');
  assert.equal(f.el('#probeDirect').value, '61');
  f.el('#probeDirect').validity.badInput = true;
  await assert.rejects(f.save(), /有效数字/);
  assert.equal(f.calls.length, 1);
});

test('动作默认空、可多选并按模型保存；告警缺项不禁用复测，状态支持倒计时和安全转义', async () => {
  const html = T.probeModelHtml({ ...row, blocked_until: Math.floor(Date.now() / 1000) + 900 }, {
    runtime_ready: true, mail_issues: ['<发件地址>'], webhook_issues: ['签名密钥'],
  });
  assert.match(html, /临时停用中，剩余 (14|15) 分/);
  assert.match(html, /15 分钟复测一次/);
  assert.match(html, /通过即恢复/);
  assert.match(html, /&lt;发件地址&gt;/);
  assert.match(html, /签名密钥/);
  assert.doesNotMatch(html, /id="probeRun" disabled|<发件地址>/);
  const f = dialogFixture();
  await f.open();
  assert.equal(f.el('#probeAction-email').checked, true);
  assert.equal(f.el('#probeAction-webhook').checked, false);
  assert.equal(f.el('#probeAction-degrade').checked, true);
  f.choose('public-B');
  assert.equal(f.el('#probeAction-email').checked, false);
  assert.equal(f.el('#probeAction-degrade').checked, false);
  f.el('#probeAction-webhook').checked = true;
  f.el('#probeAction-degrade').checked = true;
  f.el('#probeMailTo').value = 'model@example.test';
  await f.save();
  assert.deepEqual(f.calls[1].opts?.body.config.actions, ['webhook', 'degrade']);
  assert.equal(f.calls[1].opts?.body.config.mail_to, 'model@example.test');
});

test('手动复测：确认费用后仅对已启用模型发起 POST，成功后重新 GET，失败原样显示', async () => {
  const f = dialogFixture(() => true, true);
  await f.open();
  await f.el('#probeRun').onclick();
  assert.deepEqual(f.calls[1], { path: '/channels/17/model-probes/run', opts: { method: 'POST', body: { model: 'public-A', confirm: true } } });
  assert.equal(f.calls[2].path, '/channels/17/model-probes');
  assert.match(f.html(), /通过/);
  f.choose('public-B');
  assert.equal(f.el('#probeRun').disabled, true);
  await f.el('#probeRun').onclick();
  assert.equal(f.calls.length, 3);
  const cancelled = dialogFixture(() => false, true);
  await cancelled.open();
  await cancelled.el('#probeRun').onclick();
  assert.equal(cancelled.calls.length, 1);
  const failed = dialogFixture(() => true, true, '<失败详情>');
  await failed.open();
  await failed.el('#probeRun').onclick();
  assert.equal(failed.el('#probeRunStatus').textContent, '<失败详情>');
  assert.equal(failed.el('#probeRun').disabled, false);
  failed.el('#probeEditor').oninput();
  assert.equal(failed.el('#probeRun').disabled, true);
  await failed.el('#probeRun').onclick();
  assert.equal(failed.calls.length, 2);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok   ${name}`); }
    catch (error) { failed++; console.error(`  FAIL ${name}`, error); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  if (failed) process.exitCode = 1;
})();
