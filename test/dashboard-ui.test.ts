import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync('public/index.html', 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(html);
const dashboard = /\/\/ -+ 总览\n([\s\S]*?)\/\/ -+ 令牌\n/.exec(html);
const shared = ['esc', 'QUOTA_PER_USD', 'usd', 'num', 'val'].map(name => new RegExp(`^const ${name} = [^\\n]*`, 'm').exec(html)?.[0]).join('\n');
assert.ok(script && dashboard);
assert.doesNotThrow(() => new Function(script[1]));

type Payload = ReturnType<typeof payload>;
const actual = (model_name: string, bucket: number, count: number, quota: number, prompt_tokens: number, completion_tokens: number) =>
  ({ model_name, bucket, count, quota, prompt_tokens, completion_tokens });
const payload = (duration = 3600, step = 300, rows = [] as ReturnType<typeof actual>[], quota = 500_000) => ({
  start: 1_800_000_000, end: 1_800_000_000 + duration, step, rows, self: { quota, used_quota: 200_000 },
});

class ElementStub {
  isConnected = true;
  textContent = '';
  innerHTML = '';
  hidden = false;
  onclick?: () => void;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  private children = new Map<string, ElementStub>();
  querySelector(selector: string) {
    if (!this.children.has(selector)) this.children.set(selector, new ElementStub());
    return this.children.get(selector)!;
  }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
}

function fixture() {
  const requests: { path: string; signal: AbortSignal; resolve: (value: Payload | object) => void; reject: (reason: Error) => void }[] = [];
  const api = (path: string, options: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    requests.push({ path, signal: options.signal, resolve, reject });
  });
  const element = new ElementStub();
  const controlGroup = (key: string, values: string[]) => values.map(value => {
    const button = element.querySelector(`[data-${key}="${value}"]`);
    button.dataset[key] = value;
    return button;
  });
  const ranges = controlGroup('range', ['1h', '24h', '7d']);
  const metrics = controlGroup('metric', ['quota', 'count', 'tokens']);
  const $ = (source: string) => Object.assign(element, {
    source,
    querySelectorAll: (selector: string) => selector === '[data-range]' ? ranges : metrics,
  });
  const base = { replaceChildren: (_: ElementStub) => {} };
  let autoTick: () => Promise<unknown> = async () => {};
  const autoRefresh = (fn: typeof autoTick) => { autoTick = fn; };
  const table = (_: string[], rows: unknown[], render: (row: unknown) => string) => rows.map(render).join('');
  const open = new Function('api', '$', 'state', 'location', 'autoRefresh', 'table', shared + '\n' + dashboard![1] +
    '\nreturn { dashboardSeries, dashboardPlot, pageDashboard };');
  const funcs = open(api, $, { owner: { quota: 0, used_quota: 0 } }, { origin: 'https://example.test' }, autoRefresh, table);
  return { ...funcs, requests, ranges, metrics, base, element, tick: () => autoTick() };
}

const data = payload(3600, 300, [actual('__proto__', 0, 1, 10, 6, 4), actual('<model>', 2, 2, 90, 33, 7), actual('__proto__', 2, 4, 40, 21, 9)]);
const pure = fixture();
const series = pure.dashboardSeries(data);
assert.equal(series.buckets.length, 12);
assert.deepEqual(series.buckets.map((b: { count: number }) => b.count), [1, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
assert.deepEqual(series.totals, { quota: 140, count: 7, prompt: 60, completion: 20, tokens: 80 });
assert.deepEqual(series.models, [
  ['<model>', { quota: 90, count: 2, prompt: 33, completion: 7, tokens: 40 }],
  ['__proto__', { quota: 50, count: 5, prompt: 27, completion: 13, tokens: 40 }],
]);
assert.equal(pure.dashboardSeries(payload(7 * 86400, 21600)).buckets.length, 28);
assert.equal(pure.dashboardPlot(series.buckets, 'tokens', data).peak, 70);
assert.match(pure.dashboardPlot(series.buckets, 'count', data).points, /12\.500,100\.000/);
assert.equal(pure.dashboardPlot(series.buckets, 'quota', data).peak, 130);

const ui = fixture();
const opening = ui.pageDashboard(ui.base);
const node = (name: string) => ui.element.querySelector(`[data-${name}]`);
assert.equal(ui.requests[1].path, '/dashboard?range=24h');
assert.match(node('chart-status').textContent, /加载/);
ui.ranges[0].onclick?.();
ui.metrics[2].onclick?.();
assert.equal(ui.requests[1].signal.aborted, true);
assert.equal(ui.requests[3].path, '/dashboard?range=1h');
ui.requests[3].resolve(data);
await Promise.resolve();
assert.match(node('chart').innerHTML, /Token趋势，合计 80，区间峰值 70/);
assert.match(node('chart').innerHTML, /每 5 分钟汇总 · 本地时间/);
assert.match(node('models').innerHTML, /&lt;model&gt;/);
assert.equal(node('balance').textContent, '$1.0000');
assert.equal(node('lifetime').textContent, '$0.4000');

ui.requests[1].resolve(payload(86400, 3600));
ui.requests[0].resolve({ totals: { unconfigured: 99 } });
ui.requests[2].resolve({ totals: { unconfigured: 2 }, strict_billing: true });
await opening;
assert.match(node('chart').innerHTML, /合计 80/);
assert.match(node('warning').innerHTML, /有 2 个模型没有配置价格，将拒绝请求/);

const automatic = ui.tick();
assert.equal(ui.requests[5].path, '/dashboard?range=1h');
ui.requests[4].resolve({ totals: { unconfigured: 0 } });
ui.requests[5].reject(new Error('network'));
await automatic;
assert.match(node('chart').innerHTML, /合计 80/);
assert.match(node('updated').textContent, /保留上次数据/);
assert.equal(ui.metrics[2].attrs['aria-pressed'], 'true');

ui.ranges[2].onclick?.();
ui.requests[7].resolve(payload(7 * 86400, 21600));
await Promise.resolve();
assert.match(node('chart-status').textContent, /暂无已结算请求/);
assert.equal(node('chart').innerHTML, '');
assert.equal(ui.metrics[2].querySelector('strong').textContent, '0');
assert.equal(ui.ranges[2].attrs['aria-pressed'], 'true');
assert.equal(ui.metrics[2].attrs['aria-pressed'], 'true');

console.log('dashboard-ui: aggregation, metric/range controls, stale responses, refresh, empty state passed');
