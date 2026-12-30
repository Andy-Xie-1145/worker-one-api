/** Execute the actual SPA terminal handlers against a small DOM and mocked HTTP/clipboard. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync('public/index.html', 'utf8');
const part = (start: string, end: string) => {
  const a = html.indexOf(start), b = html.indexOf(end, a + 1);
  assert.ok(a >= 0 && b > a, `Missing SPA section ${start}`);
  return html.slice(a, b);
};
const source = part('async function copyTokenKey(', 'async function pageTokens(')
  + part('function terminalPrivacy(', '// ---------------------------------------------------------------- 模型别名');

async function terminal(reply: (path: string, command: string) => unknown = () => ({ ok: true, output: 'OK' })) {
  const rows: { className: string; textContent: string }[] = [];
  const calls: [string, string | undefined][] = [];
  const clips: string[] = [];
  const input: any = { value: '', focus() {} };
  const out = { append: (el: typeof rows[number]) => rows.push(el), replaceChildren: () => { rows.length = 0; } };
  const document = {
    getElementById: (id: string) => id === 'termIn' ? input : out,
    createElement: () => ({ textContent: '', className: '' }),
  };
  let markup = '';
  const shortcuts: any[] = [];
  const view = {
    replaceChildren(html: string) {
      markup = html;
      for (const m of html.matchAll(/data-term-help="([^"]+)"/g)) shortcuts.push({ dataset: { termHelp: m[1] } });
    },
    querySelectorAll: (s: string) => s === '[data-term-help]' ? shortcuts : [],
  };
  const api = async (path: string, opts?: any) => {
    const command = opts?.body?.command;
    calls.push([path, command]);
    if (path === '/cli') assert.equal(opts.method, 'POST');
    return reply(path, command);
  };
  const page = new Function('document', 'location', '$', 'esc', 'api', 'navigator', 'toast', source + '\nreturn pageTerminal;')(
    document, { origin: 'https://gateway.test' }, String, String, api,
    { clipboard: { writeText: async (text: string) => clips.push(text) } }, () => {},
  );
  await page(view);
  const key = async (key: string, isComposing = false) => input.onkeydown({ key, isComposing, preventDefault() {} });
  const enter = async (line: string) => { input.value = line; await key('Enter'); };
  return { calls, clips, rows, input, key, enter, shortcuts, markup, output: () => rows.map(r => r.textContent).join('\n') };
}

test('帮助入口可执行，费用和确认开关有说明，不自动发实测或覆盖当前输入', async () => {
  const t = await terminal();
  assert.deepEqual(t.calls, []);
  for (const usage of ['channel list --tag', 'channel list --untagged', 'token test', '--live', 'probe list',
    'probe show', 'probe set', 'probe run', '--confirm', '可能收费', '/api/cli']) assert.ok(t.markup.includes(usage), usage);
  t.input.value = '未提交的参数';
  for (const button of t.shortcuts) await button.onclick();
  assert.deepEqual(t.calls.map(x => x[1]), ['help', 'help token', 'help channel', 'help probe']);
  assert.equal(t.input.value, '未提交的参数');
});

test('私密命令原文只发给接口，不进滚屏或上下键历史；错误与异常也不泄露', async () => {
  const secret = 'opaque-secret-123';
  const lines = [
    `channel add openai "my channel" https://example.test ${secret} --models foo`,
    `channel\tset 4 key=${secret}`,
    `'channel' "set" 4 config={"extra_headers":{"Auth":"${secret}"}}`,
    `probe set 4 foo '{"enabled":false,"mail_to":"ops@example.test"}'`,
    `opt set Webhook=https://example.test/${secret}`,
    `what key=${secret}`,
  ];
  const t = await terminal((_path, command) => {
    if (command === 'status') return { ok: true, output: '正常' };
    if (command === lines[2]) throw new Error(command);
    return { ok: command === lines[0], output: `渠道 #12「${command}」${secret}` };
  });
  await t.enter('status');
  for (const line of lines) {
    await t.enter(line);
    assert.equal(t.input.value, '');
    await t.key('ArrowUp');
    assert.equal(t.input.value, 'status');
    await t.key('ArrowDown');
    assert.equal(t.input.value, '');
  }
  assert.deepEqual(t.calls.map(x => x[1]), ['status', ...lines]);
  assert.doesNotMatch(t.output(), /opaque-secret|ops@example|extra_headers/);
  assert.match(t.output(), /渠道 #12/);
  assert.equal(t.rows.filter(r => r.className === 'term-err').length, lines.length - 1);
});

test('token key 只走令牌复制通道，成功失败均不显示明文或保留历史', async () => {
  const secret = 'sk-123456789012345678901234';
  const t = await terminal((path) => {
    if (path === '/tokens/5/key') return { key: secret };
    throw new Error(secret);
  });
  await t.enter('token key 5');
  await t.enter('"token"\t\'key\' 6');
  await t.enter('token key invalid');
  assert.deepEqual(t.clips, [secret]);
  assert.deepEqual(t.calls.map(x => x[0]), ['/tokens/5/key', '/tokens/6/key']);
  assert.match(t.output(), /已复制密钥/);
  assert.doesNotMatch(t.output(), /sk-|token key [56]/);
  assert.equal(t.rows.filter(r => r.className === 'term-err').length, 2);
  await t.key('ArrowUp');
  assert.equal(t.input.value, '');
});

test('普通命令保留纯文本、历史和错误信息；中文组字不提交，clear 本地清屏并清历史', async () => {
  const t = await terminal((_path, command) => {
    if (command === 'status') return { ok: true, output: '<b>在线</b>' };
    if (command === 'health') throw new Error('管理令牌无效');
    if (command === 'logs') return null;
    return { ok: false, output: '请附加 --confirm；上游返回 sk-abcdefghijk' };
  });
  t.input.value = 'status';
  await t.key('Enter', true);
  assert.equal(t.calls.length, 0);
  await t.key('Enter');
  assert.equal(t.rows[1].textContent, '<b>在线</b>');
  await t.enter('probe run 4 foo');
  await t.enter('health');
  await t.enter('logs');
  assert.match(t.output(), /--confirm/);
  assert.doesNotMatch(t.output(), /sk-abcdefghijk/);
  assert.match(t.output(), /管理令牌无效/);
  assert.match(t.output(), /格式异常/);
  assert.equal(t.rows.filter(r => r.className === 'term-err').length, 3);
  await t.key('ArrowUp'); await t.key('ArrowUp');
  assert.equal(t.input.value, 'health');
  await t.key('ArrowDown');
  assert.equal(t.input.value, 'logs');
  await t.enter('clear');
  assert.equal(t.output(), '');
  await t.key('ArrowUp');
  assert.equal(t.input.value, '');
  assert.equal(t.calls.length, 4);
});
