import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { sampleModelFingerprint, validateScorerUrl } from '../src/lib/model-probe-sample';
import type { ChannelRow, Env } from '../src/types';

const scorerToken = 'private-scorer-auth';
const upstreamToken = 'private-upstream-key';
const extraToken = 'private-extra-auth';
const nativeTypes = ['openai', 'azure', 'openai-responses', 'anthropic', 'gemini'];
const prompts = [292, 314, 332].map((expected_count, i) => ({ id: `probe-${i + 1}-${crypto.randomUUID()}`, prompt: `Official challenge ${i + 1}`, expected_count }));
const raw = ['1, 2, 3\n', '12\n35;169', '[170, 34, 18]'];
const result = { decision: 'scored', probability_status: 'reference_calibrated', prediction: 'reference-model', results: [{ model: 'reference-model', probability: 0.9 }, { model: 'other-model', probability: 0.1 }], bank_version: '2026-12-test', model_version: 'artifact-test' };
const tests: Array<ReturnType<typeof createServer>> = [];
async function listen(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void): Promise<string> {
  const server = createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  tests.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
after(async () => {
  await Promise.all(tests.map(server => { const done = once(server, 'close'); server.close(); server.closeAllConnections(); return done; }));
});

function makeChannel(type: string, base_url: string): ChannelRow {
  return { id: 9, type, status: 1, key: upstreamToken, name: 'private name', base_url, models: 'advertised, other', model_mapping: '{"advertised":"actual-model"}', config: JSON.stringify({ organization: 'private-organization', extra_headers: { 'x-extra-token': extraToken } }), system_prompt: 'private-configured-prompt', weight: 1, priority: 0, created_time: 0, test_time: 0, response_time: 0, balance: 0, tags: '[]', used_quota: 0, price_config: '' };
}
function response(res: ServerResponse, value: unknown) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}
async function readBody(req: IncomingMessage) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function nativeResponse(type: string, text: string): any {
  if (type === 'openai' || type === 'azure') return { choices: [{ message: { content: text, reasoning_content: 'private reasoning' }, finish_reason: 'stop' }], model: 'untrusted metadata', key: upstreamToken };
  if (type === 'openai-responses') return { status: 'completed', output: [{ type: 'reasoning', summary: [{ text: 'private reasoning' }] }, { type: 'message', status: 'completed', content: [{ type: 'output_text', text }] }] };
  if (type === 'anthropic') return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text }] };
  return { candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'private reasoning' }, { text }] } }] };
}

test('all 5 supported native protocols preserve exact mapping, auth and only numeric raw replies cross the boundary', async () => {
  for (const type of nativeTypes) {
    const upstreamRequests: any[] = [];
    const scorerRequests: any[] = [];
    const scorer = await listen(async (req, res) => {
      const body = await readBody(req);
      scorerRequests.push({ url: req.url, method: req.method, headers: req.headers, body });
      response(res, req.url === '/private/challenges' ? { challenges: prompts } : { ...result, diagnostics: 'must not escape' });
    });
    const upstream = await listen(async (req, res) => {
      const body = await readBody(req);
      upstreamRequests.push({ url: req.url, method: req.method, headers: req.headers, body });
      const prompt = type === 'gemini' ? body.contents[0].parts[0].text
        : type === 'openai-responses' ? body.input[0].content : body.messages[0].content;
      const i = prompts.findIndex(c => c.prompt === prompt);
      response(res, i < 0 ? { error: 'incorrect prompt' } : nativeResponse(type, raw[i]));
    });
    const env = { LMFPD_SCORER_URL: `${scorer}/private`, LMFPD_SCORER_TOKEN: scorerToken } as Env;
    const channel = makeChannel(type, upstream);
    assert.deepEqual(await sampleModelFingerprint(env, channel, 'advertised'), result, type);
    assert.equal(scorerRequests.length, 2);
    assert.equal(upstreamRequests.length, 3);
    for (const u of upstreamRequests) {
      assert.equal(u.method, 'POST');
      assert.ok(!JSON.stringify(u).includes(scorerToken));
      assert.ok(!JSON.stringify(u).includes(channel.system_prompt));
      if (type !== 'gemini') assert.equal(u.body.model, 'actual-model');
      if (type === 'gemini') {
        assert.equal(u.url, '/v1beta/models/actual-model:generateContent');
        assert.equal(u.headers['x-goog-api-key'], upstreamToken);
        assert.equal(u.body.generationConfig.maxOutputTokens, 8192);
      } else if (type === 'anthropic') {
        assert.equal(u.url, '/v1/messages');
        assert.equal(u.headers['x-api-key'], upstreamToken);
        assert.equal(u.body.max_tokens, 8192);
      } else if (type === 'azure') {
        assert.equal(u.url, '/openai/deployments/actual-model/chat/completions?api-version=2024-10-21');
        assert.equal(u.headers['api-key'], upstreamToken);
        assert.equal(u.body.max_tokens, 8192);
      } else {
        assert.equal(u.url, type === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions');
        assert.equal(u.headers.authorization, `Bearer ${upstreamToken}`);
        assert.equal(u.headers['x-extra-token'], extraToken);
        if (type === 'openai-responses') { assert.equal(u.body.store, false); assert.equal(u.body.max_output_tokens, 8192); }
        else assert.equal(u.body.max_tokens, 8192);
      }
    }
    assert.deepEqual(scorerRequests.map(r => ({ url: r.url, method: r.method, body: r.body })), [
      { url: '/private/challenges', method: 'POST', body: {} },
      { url: '/private/score', method: 'POST', body: { outputs: raw.map((text, i) => ({ text, expected_count: prompts[i].expected_count })) } },
    ]);
    for (const r of scorerRequests) {
      assert.equal(r.headers.authorization, `Bearer ${scorerToken}`);
      assert.ok(!JSON.stringify(r).includes(upstreamToken));
      assert.ok(!JSON.stringify(r).includes(extraToken));
      assert.ok(!JSON.stringify(r).includes(upstream));
    }
  }
});

test('rejects unsafe settings, unsupported/unmapped inputs and invalid challenges before upstream work', async () => {
  for (const url of ['http://example.invalid', 'ftp://127.0.0.1', 'https://user:pass@example.invalid', 'https://example.invalid/?q=1', 'https://example.invalid/#frag']) assert.equal(validateScorerUrl(url), null);
  assert.ok(validateScorerUrl('https://example.invalid/private'));
  assert.ok(validateScorerUrl('http://127.0.0.1:1234'));
  let scorerHits = 0, upstreamHits = 0;
  const scorer = await listen(async (req, res) => { scorerHits++; response(res, { challenges: [prompts[0], prompts[0], prompts[1]] }); });
  const upstream = await listen(async (req, res) => { upstreamHits++; response(res, {}); });
  const env = { LMFPD_SCORER_URL: scorer, LMFPD_SCORER_TOKEN: scorerToken } as Env;
  const channel = makeChannel('openai', upstream);
  assert.equal(await sampleModelFingerprint({ ...env, LMFPD_SCORER_TOKEN: '' }, channel, 'advertised'), null);
  assert.equal(await sampleModelFingerprint(env, { ...channel, type: 'openai-images' }, 'advertised'), null);
  assert.equal(await sampleModelFingerprint(env, channel, 'outside'), null);
  assert.equal(scorerHits, 0);
  assert.equal(await sampleModelFingerprint(env, channel, 'advertised'), null);
  assert.equal(scorerHits, 1);
  assert.equal(upstreamHits, 0);
});

test('truncation, refusal, nonnumeric/excess reply, invalid scorer results and redirects fail closed', async () => {
  let scores = 0, redirects = 0;
  const target = await listen((req, res) => { redirects++; response(res, {}); });
  let mode = 'normal';
  const scorer = await listen(async (req, res) => {
    if (req.url === '/challenges') {
      if (mode === 'scorer-redirect') { res.writeHead(307, { location: target }); res.end(); }
      else response(res, { challenges: prompts });
    } else { scores++; response(res, { ...result, results: [{ model: 'reference-model', probability: 1.2 }] }); }
  });
  const upstream = await listen(async (req, res) => {
    if (mode === 'upstream-redirect') { res.writeHead(307, { location: target }); res.end(); return; }
    if (mode === 'too-large') { res.writeHead(200, { 'content-type': 'application/json' }); res.write(' '.repeat(256 * 1024)); res.end('{}'); return; }
    const body = nativeResponse('openai', mode === 'url' ? 'https://example.invalid/?key=123' : '1,2,3');
    if (mode === 'truncated') body.choices[0].finish_reason = 'length';
    if (mode === 'refused') body.choices[0].message.refusal = 'not allowed';
    response(res, body);
  });
  const env = { LMFPD_SCORER_URL: scorer, LMFPD_SCORER_TOKEN: scorerToken } as Env;
  const channel = makeChannel('openai', upstream);
  for (const invalid of ['truncated', 'refused', 'url', 'too-large', 'upstream-redirect', 'scorer-redirect']) {
    mode = invalid;
    assert.equal(await sampleModelFingerprint(env, channel, 'advertised'), null, invalid);
  }
  assert.equal(scores, 0);
  assert.equal(redirects, 0);
  mode = 'normal';
  // Even a numeric credential reflected as apparently valid challenge output must not
  // be sent to the scorer; do not send a scorer credential to an accidentally shared channel.
  assert.equal(await sampleModelFingerprint(env, { ...channel, key: '1,2,3' }, 'advertised'), null);
  assert.equal(await sampleModelFingerprint(env, { ...channel, key: scorerToken }, 'advertised'), null);
  assert.equal(scores, 0);
  assert.equal(await sampleModelFingerprint(env, channel, 'advertised'), null);
  assert.equal(scores, 1);
});
