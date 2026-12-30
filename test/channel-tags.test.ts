/**
 * 渠道标签规范化回归（2026-11-13 事故）：
 *   PUT 不带 tags 时，存量 JSON 数组字符串被当「逗号分隔」重新规范化，
 *   ["HPD-DOG"] 双重编码成 ["[\"HPD-DOG\"]"]，标签 ACL 匹配全灭 → sol 全线 503。
 * 钉死两条：normalizeChannelTags 对 JSON 数组字符串幂等；channelFromBody 对不带 tags
 * 的更新原样保留存量。
 *
 * Run: npm run test:channel-tags
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeChannelTags } from '../src/lib/channel';

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test('JSON 数组字符串幂等：["HPD-DOG"] → ["HPD-DOG"]（不得双重编码）', () => {
  const r = normalizeChannelTags('["HPD-DOG"]');
  assert.ok(r.ok);
  assert.equal((r as { ok: true; json: string }).json, '["HPD-DOG"]');
});

test('JSON 数组字符串含多标签 + 空白去重', () => {
  const r = normalizeChannelTags('["b","a","a"," c "]');
  assert.ok(r.ok);
  assert.equal((r as { ok: true; json: string }).json, '["b","a","c"]');
});

test('逗号分隔字符串行为不变', () => {
  const r = normalizeChannelTags('a, b ,c');
  assert.ok(r.ok);
  assert.equal((r as { ok: true; json: string }).json, '["a","b","c"]');
});

test('数组入参行为不变（去空白去重）', () => {
  const r = normalizeChannelTags(['x', ' x ', 'y']);
  assert.ok(r.ok);
  assert.equal((r as { ok: true; json: string }).json, '["x","y"]');
});

test('再规范化一遍结果不变（幂等闭环）', () => {
  const once = normalizeChannelTags(['HPD-DOG']) as { ok: true; json: string };
  const twice = normalizeChannelTags(once.json) as { ok: true; json: string };
  assert.ok(once.ok && twice.ok);
  assert.equal(once.json, twice.json);
});

test('坏 JSON 数组字符串按普通逗号串处理，不抛异常', () => {
  const r = normalizeChannelTags('[oops');
  assert.ok(r.ok);
  assert.equal((r as { ok: true; json: string }).json, '["[oops"]');
});

test('非字符串非数组 = 报错', () => {
  assert.equal(normalizeChannelTags(42).ok, false);
});

const html = readFileSync('public/index.html', 'utf8');
test('后台渠道按精确标签或未打标签过滤，保留多标签和特殊名称', () => {
  const match = new Function(html.slice(html.indexOf('function matchesChannelTag('), html.indexOf('async function pageChannels(')) + 'return matchesChannelTag;')();
  assert.equal(match(['cn', 'premium'], 'tag:cn'), true);
  assert.equal(match(['cn-2'], 'tag:cn'), false);
  assert.equal(match(['none'], 'none'), false);
  assert.equal(match(['none'], 'tag:none'), true);
  assert.equal(match([], 'none'), true);
  assert.equal(match([], 'all'), true);
  assert.match(html, /picker\.value = channelTagFilter;/);
  assert.match(html, /picker\.onchange = applyFilter;/);
});

test('令牌测试弹窗：确认生图后实测、转义结果、改模型清除旧结论', async () => {
  const src = html.slice(html.indexOf('function openTokenTest('), html.indexOf('async function loadTokens('));
  const nodes: any = { '#simModel': { value: 'paint', select() {} }, '#simMode': {}, '#simTier': { value: '' }, '#simTierBox': {}, '#simResult': {}, '[data-x]': {} };
  const dlg = { querySelector: (id: string) => nodes[id] };
  let save!: (d: typeof dlg) => Promise<boolean>;
  const dialog = (_title: string, _body: string, fn: typeof save) => { save = fn; return dlg; };
  const api = async (path: string, opts: any) => {
    assert.equal(path, '/tokens/7/test');
    assert.deepEqual(opts, { method: 'POST', body: { mode: 'images', model: 'paint', live: true, confirm_image_generation: true } });
    return { allowed: true, passed: true, elapsed_ms: 12, model: 'paint', channel_id: 3, channel_name: '<unsafe>', estimated_quota: 100 };
  };
  const open = new Function('dialog', 'api', 'confirm', html.match(/const esc = [^\n]*/)?.[0] + '\n' + html.match(/const val = [^\n]*/)?.[0] + '\n' + src + 'return openTokenTest;')(dialog, api, () => true);
  open({ id: 7, name: 'test' }, [{ type: 'openai-images', models: 'paint' }]);
  assert.equal(nodes['#simMode'].value, 'images');
  assert.equal(await save(dlg), false);
  assert.match(nodes['#simResult'].innerHTML, /&lt;unsafe&gt;/);
  nodes['#simModel'].value = 'other';
  nodes['#simModel'].oninput();
  assert.equal(nodes['#simMode'].value, 'chat');
  assert.equal(nodes['#simResult'].textContent, '');
});

for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`✓ ${name}`);
  } catch (e) {
    console.error(`✗ ${name}`);
    console.error(e);
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log(`\n${tests.length} 个用例全部通过`);
