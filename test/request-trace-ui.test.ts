import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync('public/index.html', 'utf8');
const logs = /\/\/ -+ 日志\r?\n([\s\S]*?)\/\/ -+ 终端/.exec(html)?.[1];
const esc = /^const esc = [^\n]+/m.exec(html)?.[0];
const table = /\bfunction table\(cols, rows, renderRow, opts = \{\}\) \{[\s\S]+?^\}/m.exec(html)?.[0];
assert.ok(logs && esc && table);
const load = new Function('api', 'navigator', `${esc}\n${table}\n${logs}\nreturn { wireRequestTrace, requestTraceMarkup, logTraceButton };`);

const first = '00112233-4455-4aaa-baaa-001122334455';
const second = '11223344-5566-4bbb-8bbb-112233445566';

class Stub {
  isConnected = true;
  textContent = '';
  innerHTML = '';
  value = '';
  hidden = true;
  focused = false;
  scrolled = false;
  private handlers = new Map<string, (event: any) => unknown>();
  private children = new Map<string, Stub>();
  attrs = new Map<string, string>();
  querySelector(key: string) {
    if (!this.children.has(key)) this.children.set(key, new Stub());
    return this.children.get(key)!;
  }
  addEventListener(name: string, handler: (event: any) => unknown) { this.handlers.set(name, handler); }
  emit(name: string, event: unknown) { return this.handlers.get(name)?.(event); }
  setAttribute(k: string, value: string) { this.attrs.set(k, value); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  focus() { this.focused = true; }
  scrollIntoView() { this.scrolled = true; }
}

function fixture() {
  const requests: { path: string; signal: AbortSignal; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
  const api = (path: string, opts: { signal: AbortSignal }) => new Promise((resolve, reject) => requests.push({ path, signal: opts.signal, resolve, reject }));
  const clipboard: string[] = [];
  const { wireRequestTrace, requestTraceMarkup, logTraceButton } = load(api, { clipboard: { writeText: async (s: string) => clipboard.push(s) } });
  const holder = new Stub();
  const dispose = wireRequestTrace(holder);
  const form = holder.querySelector('[data-trace-form]');
  const input = holder.querySelector('#logTraceId');
  const status = holder.querySelector('[data-trace-status]');
  const result = holder.querySelector('[data-trace-result]');
  return { holder, form, input, status, result, requests, clipboard, dispose, requestTraceMarkup, logTraceButton };
}

const payload = (request_id: string) => ({ request_id, active: false, model_name: '<model>', outcome: { kind: 'stream_failed', status: 200 },
  settlement: { quota: 220, cost_usd: 0.00044, prompt_tokens: 1234, completion_tokens: 10, channel: { id: 8, name: '备用渠道' } },
  attempts: [{ kind: 'attempt', attempt: 0, channel: { id: 12, name: '<主渠道>' }, status: 429, elapsed_ms: 30, reason: 'upstream' }], attempts_truncated: true });

test('请求结果、结算和换线证据分别显示；上游文字转义', () => {
  const { requestTraceMarkup, logTraceButton } = fixture();
  const markup = requestTraceMarkup(payload(first), first);
  assert.match(markup, /流式响应中断[\s\S]*HTTP 200[\s\S]*结算[\s\S]*\$0\.000440/);
  assert.match(markup, /&lt;主渠道&gt;[\s\S]*#12[\s\S]*429/);
  assert.match(markup, /&lt;model&gt;/);
  assert.doesNotMatch(markup, /<model>|<主渠道>/);
  assert.match(markup, /最早 100 条/);
  const unknown = requestTraceMarkup({ ...payload(first), outcome: { kind: 'unknown' }, settlement: null }, first);
  assert.match(unknown, /结果未知[\s\S]*暂无结算记录/);
  assert.doesNotMatch(unknown, /\$0/);
  assert.equal(logTraceButton(null), '');
  assert.match(logTraceButton(first), new RegExp(`data-log-trace="${first}"`));
});

test('表单校验、行内查询、更早响应取消与复制编号', async () => {
  const { holder, form, input, status, result, requests, clipboard } = fixture();
  const submit = (value: string) => { input.value = value; form.emit('submit', { preventDefault() {} }); };
  submit('sk-not-a-request-id');
  assert.equal(requests.length, 0);
  assert.equal(input.attrs.get('aria-invalid'), 'true');
  submit(` ${first.toUpperCase()} `);
  assert.equal(requests[0].path, '/request-traces/' + first);
  assert.match(status.textContent, /正在查询/);
  const click = holder.emit('click', { target: { closest: (q: string) => q === '[data-log-trace]' ? { dataset: { logTrace: second } } : null } });
  assert.ok(input.focused && form.scrolled);
  assert.equal(requests[0].signal.aborted, true);
  requests[1].resolve(payload(second));
  await click;
  assert.equal(result.hidden, false);
  assert.match(result.innerHTML, new RegExp(second));
  requests[0].resolve(payload(first));
  await Promise.resolve();
  assert.doesNotMatch(result.innerHTML, new RegExp(first));
  await holder.emit('click', { target: { closest: (q: string) => q === '[data-trace-copy]' ? {} : null } });
  assert.deepEqual(clipboard, [second]);
});

test('未找到不等于失败；离开页面后迟到结果不再渲染', async () => {
  const { form, input, status, result, requests, dispose } = fixture();
  input.value = first;
  form.emit('submit', { preventDefault() {} });
  requests[0].reject(Object.assign(new Error('not found'), { status: 404 }));
  await Promise.resolve();
  assert.match(status.textContent, /暂未找到记录/);
  assert.equal(result.hidden, true);
  form.emit('submit', { preventDefault() {} });
  dispose();
  assert.equal(requests[1].signal.aborted, true);
  requests[1].resolve(payload(first));
  await Promise.resolve();
  assert.equal(result.hidden, true);
});
