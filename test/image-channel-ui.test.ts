import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validatePriceSpec } from '../src/lib/pricing';

const html = readFileSync('public/index.html', 'utf8');
const src = html.match(/\/\/ @image-channel-ui-begin\r?\n([\s\S]*?)\/\/ @image-channel-ui-end/)![1];
const pricing = html.match(/\/\/ @price-ui-begin[^\n]*\n([\s\S]*?)\/\/ @price-ui-end/)![1];
const pricePage = html.slice(html.indexOf('async function loadPricing('), html.indexOf('// ---------------------------------------------------------------- 模型计费'));
const mapping = html.slice(html.indexOf('function pairsToModelMapping('), html.indexOf('// @price-ui-begin'));
const common = html.match(/const esc = [^\n]+/ )![0] + '\n' + html.match(/const val = [^\n]+/)![0];
const load = new Function('location', 'dialog', 'api', 'document', '$', 'toast', `const QUOTA_PER_USD = 500000; let pendingPricingQuery = ''; const table = () => ''; ${common}\n${mapping}\n${pricing}\n${src}\n${pricePage}\nreturn { imageChannelModels, withImagePrices, imageExample, wireChannelPricing, openImageTest, channelPricePatch, priceDraft, draftPriceSpec, priceSummary, loadPricing };`);
const location = { origin: 'https://gateway.test' };
const ui = load(location);

test('模型映射后的上游名称合并为一行，保留请求名', () => {
  assert.deepEqual([...ui.imageChannelModels('alias,real,alias,other', '{"alias":"real"}')], [['real', ['alias', 'real']], ['other', ['other']]]);
});
test('单价写回保留额外配置、未知模型和显式零价', () => {
  const config = '{"extra_headers":{"X-Test":"yes"},"image_generation_prices":{"old":0.3,"real":0.04}}';
  assert.equal(ui.withImagePrices(config, 'alias', '{"alias":"real"}', new Map()), config);
  assert.deepEqual(JSON.parse(ui.withImagePrices(config, 'alias', '{"alias":"real"}', new Map([['real', '0']]))), {
    extra_headers: { 'X-Test': 'yes' }, image_generation_prices: { old: 0.3, real: 0 },
  });
  assert.deepEqual(JSON.parse(ui.withImagePrices(config, 'alias', '{"alias":"real"}', new Map([['real', '']]))), {
    extra_headers: { 'X-Test': 'yes' }, image_generation_prices: { old: 0.3 },
  });
});
test('错误 JSON 和负数、非数值、过大单价在保存前拒绝', () => {
  for (const raw of ['-1', 'NaN', 'Infinity', '1e400', '0x10', '100000000000000']) {
    assert.throws(() => ui.withImagePrices('', 'real', '', new Map([['real', raw]])));
  }
  for (const raw of ['[]', 'null', '{bad', '{"image_generation_prices":[]}']) {
    assert.throws(() => ui.withImagePrices(raw, 'real', '', new Map()));
  }
  assert.match(ui.imageExample('alias'), /POST https:\/\/gateway.test\/v1\/images\/generations/);
  assert.match(ui.imageExample('alias'), /"model": "alias"/);
});
class Element {
  value = ''; hidden = false; innerHTML = ''; textContent = ''; disabled = false; outerHTML = '';
  style = {}; focus() {}
  onclick?: () => unknown;
  querySelector(_id: string): unknown { return null; }
  listeners: Record<string, Function[]> = {};
  addEventListener(type: string, fn: Function) { (this.listeners[type] ??= []).push(fn); }
  emit(type: string, event = {}) { for (const fn of this.listeners[type] ?? []) fn(event); }
}

test('渠道类型限制单位；新旧生图价使用同一价格区且分别保留草稿', () => {
  const els: Record<string, Element> = Object.fromEntries(['type', 'models', 'model_mapping', 'config', 'imageBox', 'pcRows', 'pcHint', 'fill', 'imageExample'].map((id) => [id, new Element()]));
  const chat = new Element();
  const dlg = { querySelector: (id: string) => els[id.slice(1)], querySelectorAll: () => [chat] };
  const config = '{"image_generation_prices":{"real":0.04}}';
  Object.assign(els.imageBox, { querySelector: dlg.querySelector });
  els.type.value = 'openai'; els.models.value = 'alias'; els.model_mapping.value = 'alias:real'; els.config.value = config;
  ui.wireChannelPricing(dlg, { price_config: { older: { in: 0.1, out: 0.3 } } });
  assert.equal(els.imageBox.hidden, true);
  assert.match(els.pcRows.innerHTML, /<option value="token">/);
  assert.match(els.pcRows.innerHTML, /<option value="request">/);
  assert.doesNotMatch(els.pcRows.innerHTML, /<option value="image">|data-image-model=/);
  els.type.value = 'openai-images'; els.type.emit('change');
  assert.equal(els.imageBox.hidden, false); assert.equal(chat.hidden, true);
  assert.match(els.pcRows.innerHTML, /data-pcm="real"[^>]*><code>real<\/code> .*请求名：alias/);
  assert.match(els.pcRows.innerHTML, /<option value="inherit" selected>/);
  assert.match(els.pcRows.innerHTML, /<option value="image">/);
  assert.doesNotMatch(els.pcRows.innerHTML, /<option value="token">|data-field="in"/);
  assert.match(els.pcRows.innerHTML, /<option value="token" selected disabled>/);
  assert.match(els.pcRows.innerHTML, /不参与计费/);
  assert.match(els.pcHint.textContent, /已有 Token 价不参与生图计费/);
  assert.match(els.pcRows.innerHTML, /旧版按张价：\$0\.04 \/ 张/);
  const row = { dataset: { pcm: 'real' }, querySelector: () => new Element() };
  const summary = new Element();
  els.pcRows.emit('change', { target: { dataset: { field: 'mode' }, value: 'request', closest: () => row } });
  els.pcRows.emit('input', { target: { dataset: { field: 'request' }, value: '0.08', closest: () => row } });
  els.pcRows.emit('input', { target: { dataset: { imageModel: 'real' }, value: '0.06', closest: () => ({ querySelector: () => summary }) } });
  els.type.value = 'openai'; els.type.emit('change');
  els.type.value = 'openai-images'; els.type.emit('change');
  assert.match(els.pcRows.innerHTML, /value="request" selected/);
  assert.match(els.pcRows.innerHTML, /value="0.08" placeholder="USD \/ 次"/);
  assert.match(els.pcRows.innerHTML, /data-image-model="real"[^>]*value="0.06"/);
  assert.match(els.imageExample.textContent, /"model": "alias"/);
});

test('渠道币种切换保留 USD 草稿，人民币输入换算且表达式不变', async () => {
  const els: Record<string, Element> = Object.fromEntries(['type', 'models', 'model_mapping', 'config', 'imageBox', 'pcRows', 'pcHint', 'fill', 'imageExample', 'currency', 'status'].map((id) => [id, new Element()]));
  const dlg = { querySelector: (id: string) => id === '[data-fx-currency]' ? els.currency : id === '[data-fx-status]' ? els.status : els[id.slice(1)], querySelectorAll: () => [] };
  Object.assign(els.imageBox, { querySelector: dlg.querySelector });
  els.type.value = 'openai'; els.models.value = 'model'; els.currency.value = 'USD';
  const client = load(location, undefined, async () => ({ source: 'static', rates: { USD: 1, CNY: 7, EUR: 1, HKD: 8, JPY: 150 } }));
  const original = { model: { in: 1, out: '2*(context>1000?2:1)' } };
  client.wireChannelPricing(dlg, { price_config: original });
  await Promise.resolve(); await Promise.resolve();
  els.currency.value = 'CNY'; els.currency.emit('change');
  assert.match(els.pcRows.innerHTML, /data-field="in" value="7"/);
  assert.match(els.pcRows.innerHTML, /2\*\(context&gt;1000\?2:1\)/);
  assert.equal(client.channelPricePatch((dlg as any)._priceDrafts, original, false), undefined);
  const row = { dataset: { pcm: 'model' } };
  els.pcRows.emit('input', { target: { dataset: { field: 'in' }, value: '14', closest: () => row } });
  assert.deepEqual(client.channelPricePatch((dlg as any)._priceDrafts, original, false), { model: { in: 2, out: original.model.out } });
  els.currency.value = 'USD'; els.currency.emit('change');
  assert.match(els.pcRows.innerHTML, /data-field="in" value="2"/);
});

test('渠道覆盖提交新格式；空白继承，未修改不发送，显式清空发送 {}', () => {
  const original = { real: { mode: 'image', usd: 0.04 } };
  const drafts = new Map([['real', ui.priceDraft(original.real)]]);
  assert.equal(ui.channelPricePatch(drafts, original, true), undefined);
  assert.throws(() => ui.channelPricePatch(drafts, original, false), /不支持/);
  const draft = drafts.get('real');
  draft.mode = 'request'; draft.request = '0';
  const patch = ui.channelPricePatch(drafts, original, true);
  assert.deepEqual(patch, { real: { mode: 'request', usd: 0 } });
  assert.deepEqual(validatePriceSpec(patch.real), { ok: true, spec: patch.real });
  const chat = new Map([['text', { mode: 'token', in: '0.2', out: 'tier("regular", 1)' }]]);
  const chatPatch = ui.channelPricePatch(chat, {}, false);
  assert.deepEqual(chatPatch, { text: { in: 0.2, out: 'tier("regular", 1)' } });
  assert.equal(validatePriceSpec(chatPatch.text).ok, true);
  assert.throws(() => ui.channelPricePatch(chat, {}, true), /不支持/);
  for (const raw of ['-1', 'Infinity', '0x10', '1e400', '100000000000000', 'n*0.02']) {
    draft.request = raw;
    assert.throws(() => ui.channelPricePatch(drafts, original, true), /美元单价/);
  }
  draft.request = ' ';
  assert.deepEqual(ui.channelPricePatch(drafts, original, true), {});
  assert.equal(ui.channelPricePatch(drafts, {}, true), undefined);
  const legacy = '{ "image_generation_prices": { "real": 0.04 } }';
  assert.equal(ui.withImagePrices(legacy, 'alias', '{"alias":"real"}', new Map()), legacy);
});

test('生图忽略并保留已有 Token 覆盖，不妨碍保存有效的新价格', () => {
  const original = { old: { in: '0.2', out: '1' } };
  const drafts = new Map([['old', ui.priceDraft(original.old)]]);
  assert.equal(ui.channelPricePatch(drafts, original, true), undefined);
  drafts.set('paint', { mode: 'image', image: '0.04' });
  assert.deepEqual(ui.channelPricePatch(drafts, original, true), {
    old: original.old, paint: { mode: 'image', usd: 0.04 },
  });
  drafts.set('old', { mode: 'inherit' });
  assert.deepEqual(ui.channelPricePatch(drafts, original, true), { paint: { mode: 'image', usd: 0.04 } });
});

test('全局价格页加载固定和 Token 价，切换单位并提交后端可接受的 JSON', async () => {
  const prices = {
    built_in: { builtin: { in: 1, out: 2 } },
    global_overrides: {
      'a-image': { mode: 'image', usd: 0.04 },
      'b-request': { mode: 'request', usd: 0 },
      'c-token': { in: '2*(context>1000?2:1)', out: 4, cached_in: 0 },
    },
  };
  const els = new Map<string, Element>();
  const get = (id: string) => { if (!els.has(id)) els.set(id, new Element()); return els.get(id)!; };
  const apiCalls: unknown[] = [];
  const client = load(location, undefined, async (path: string, params?: unknown) => {
    if (params) apiCalls.push([path, JSON.parse(JSON.stringify(params))]);
    return prices;
  }, { getElementById: get, createElement: () => ({ style: {} }) }, (markup: string) => markup, () => {});
  await client.loadPricing({ replaceChildren() {} });
  const table = get('tbl');
  assert.match(table.innerHTML, /按张 <span class="mono">\$0\.04 \/ 张/);
  assert.match(table.innerHTML, /按次 <span class="mono">\$0 \/ 次/);
  assert.match(table.innerHTML, /输出 <span class="mono">4<\/span>/);
  assert.doesNotMatch(ui.priceSummary({ mode: 'image', usd: 1, expr_fields: [] }), /输入|输出|Token/);
  get('editToggle').onclick!();
  assert.match(table.innerHTML, /value="image" selected/);
  const tr = { dataset: { idx: '0' }, firstElementChild: { querySelector: () => null, prepend() {} } };
  table.emit('change', { target: { dataset: { field: 'mode' }, value: 'request', closest: () => tr } });
  table.emit('input', { target: { dataset: { field: 'request' }, value: '0.08', closest: () => tr } });
  await get('saveAll').onclick!();
  const expected = { ...prices.global_overrides, 'a-image': { mode: 'request', usd: 0.08 } };
  assert.deepEqual(apiCalls, [['/pricing/overrides', { method: 'PUT', body: { overrides: expected, default_price: null } }]]);
  for (const spec of Object.values(expected)) {
    assert.deepEqual(validatePriceSpec(spec), { ok: true, spec });
    assert.deepEqual(ui.draftPriceSpec(ui.priceDraft(spec)), spec);
  }
});
test('全局人民币编辑及兜底价保存为 USD，切换币种不产生覆盖', async () => {
  const els = new Map<string, Element>();
  const get = (id: string) => { if (!els.has(id)) els.set(id, new Element()); return els.get(id)!; };
  const currency = new Element(); currency.value = 'USD';
  const status = new Element();
  const calls: any[] = [];
  const client = load(location, undefined, async (path: string, params?: any) => {
    if (params) { calls.push(JSON.parse(JSON.stringify(params.body))); return {}; }
    if (path === '/pricing/exchange-rates') return { source: 'static', rates: { USD: 1, CNY: 7, EUR: 1, HKD: 8, JPY: 150 } };
    return { built_in: { model: { in: 1, out: '2*(n>1?2:1)' } }, default_price: { in: 1, out: 2 } };
  }, { getElementById: get, createElement: () => ({ style: {} }) }, (markup: string) => markup, () => {});
  const view = { replaceChildren() {}, querySelector: (s: string) => s === '[data-fx-currency]' ? currency : status };
  await client.loadPricing(view); await Promise.resolve();
  get('editToggle').onclick!();
  currency.value = 'CNY'; currency.emit('change');
  assert.match(get('tbl').innerHTML, /data-field="in" value="7"/);
  assert.equal(get('dpIn').value, 7);
  assert.match(get('saveHint').textContent, /0 行未保存/);
  const tr = { dataset: { idx: '0' }, firstElementChild: { querySelector: () => null, prepend() {} } };
  get('tbl').emit('input', { target: { dataset: { field: 'in' }, value: '14', closest: () => tr } });
  get('dpOut').emit('input', { target: { value: '21' } });
  await get('saveAll').onclick!();
  assert.deepEqual(calls[0], { overrides: { model: { in: 2, out: '2*(n>1?2:1)' } }, default_price: { in: 1, out: 3 } });
});
test('生图弹窗在确认前不发请求，确认后只测试选中的模型并显示预览和耗时', async () => {
  const controls: Record<string, any> = {
    '#imageTestModel': { value: 'paint-b' }, '#imageTestStatus': {}, '#imageTestDetail': {}, '#imageTestPreview': {}, '[data-ok]': {}, '[data-x]': {},
  };
  const dlg = { querySelector: (s: string) => controls[s], addEventListener() {} };
  let confirm!: (dlg: unknown) => Promise<unknown>;
  const calls: unknown[] = [];
  const loaded = load(location, (_title: string, markup: string, save: typeof confirm, label: string) => {
    assert.match(markup, /可能产生上游费用/);
    assert.match(markup, /paint-b/);
    assert.equal(label, '生成 1 张');
    confirm = save;
    return dlg;
  }, async (route: string, opts: unknown) => {
    calls.push([route, opts]);
    return { elapsed_ms: 821, image: { url: 'https://images.test/one.png' } };
  });
  loaded.openImageTest({ id: 6, name: 'Images' }, ['paint-a', 'paint-b'], () => {});
  assert.equal(calls.length, 0);
  assert.equal(await confirm(dlg), false, '预览留在弹窗中');
  assert.deepEqual(calls, [['/channels/6/test', { method: 'POST', body: { model: 'paint-b', confirm_image_generation: true } }]]);
  assert.equal(controls['#imageTestPreview'].src, 'https://images.test/one.png');
  assert.equal(controls['#imageTestPreview'].hidden, false);
  assert.match(controls['#imageTestStatus'].textContent, /821/);
  await confirm(dlg);
  assert.equal(calls.length, 1, '生成成功后的关闭动作不再发送请求');
});

test('生图失败在弹窗里原样显示多行详情，按文本渲染而非 HTML', async () => {
  const detail = '生图测试未完成：检查上游响应\n上游 HTTP 502\n\n<html>Bad Gateway</html>';
  const controls: Record<string, any> = {
    '#imageTestModel': { value: 'paint' }, '#imageTestStatus': {}, '#imageTestDetail': { hidden: true }, '#imageTestPreview': { hidden: true }, '[data-ok]': {}, '[data-x]': {},
  };
  const dlg = { querySelector: (id: string) => controls[id], addEventListener() {} };
  let confirm!: (form: unknown) => Promise<unknown>;
  load(location, (_title: string, _markup: string, save: typeof confirm) => { confirm = save; return dlg; },
    async () => { throw new Error(detail); }).openImageTest({ id: 6, name: 'Images' }, ['paint'], () => {});
  assert.equal(await confirm(dlg), false);
  assert.equal(controls['#imageTestDetail'].hidden, false);
  assert.equal(controls['#imageTestDetail'].textContent, detail);
  assert.equal(controls['#imageTestDetail'].innerHTML, undefined);
  assert.equal(controls['#imageTestPreview'].hidden, true);
});

test('整页脚本可解析；Images 保留示例并接入渠道测试', () => {
  assert.doesNotThrow(() => new Function(html.match(/<script>([\s\S]*)<\/script>/)![1]));
  assert.match(html, /data-image-example=/);
  assert.match(html, /if \(ch\.type === IMAGE_CHANNEL\) return openImageTest\(/);
  assert.match(html, /wireChannelPricing\(dlg, ch\)/);
});
