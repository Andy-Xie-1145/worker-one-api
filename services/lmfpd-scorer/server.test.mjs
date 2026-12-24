import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { loadPinnedDetector } from './detector.mjs';
import { createScorerServer } from './server.mjs';

const token = 'test-scorer-token-only';
let detector, bankVersion, server, base;
before(async () => {
  // Offline, real pinned artifact and official SDK; no model or network API calls.
  ({ detector, bankVersion } = await loadPinnedDetector({}));
  assert.equal(detector.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(bankVersion, '2026-12-18T17:45:14.810Z@41e0a98d7ec30ac24d2d9a37f82f14826a63100cdce81d387f183ac638c0f65f:fcb574e118f6ed1a5d60594284125d9fa9c69ff1dc286b7b94fd7bf162646fd2');
  server = createScorerServer({ token, detector, bankVersion });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed; }
});
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const post = (path, body, h = headers) => fetch(base + path, { method: 'POST', headers: h, body: JSON.stringify(body), redirect: 'error' });

test('requires token and only permits exact authenticated POST /challenges and /score', async () => {
  assert.equal((await post('/challenges', {}, { 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await post('/challenges', {}, { ...headers, Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await fetch(base + '/challenges', { headers })).status, 405);
  assert.equal((await post('/challenges?x=1', {})).status, 404);
  assert.equal((await post('/detect', {})).status, 404);
  assert.equal((await post('/challenges', { url: 'https://example.invalid' })).status, 400);
});

test('uses actual SDK challenge generation and strict detector analysis; returns narrow projection', async () => {
  const challenge = await post('/challenges', {});
  assert.equal(challenge.status, 200);
  const { challenges } = await challenge.json();
  assert.equal(challenges.length, 3);
  assert.equal(new Set(challenges.map(c => c.id)).size, 3);
  assert.equal(new Set(challenges.map(c => c.expected_count)).size, 3);
  assert.ok(challenges.every(c => c.expected_count >= 292 && c.expected_count <= 332 && c.prompt.length > 0));
  // Synthetic numeric fixtures only. Keep exactly the same method and strict option as the SDK.
  let random = 12345;
  const outputs = challenges.map(c => ({ expected_count: c.expected_count, text: Array.from({ length: c.expected_count }, (_, i) => {
    random = (random * 16807) % 2147483647;
    return random % 150 + (i % 2 === 0 ? 1 : 206);
  }).join(', ') }));
  const expected = detector.analyze(outputs, { strict: true });
  // A deliberately alternating synthetic sequence exercises the real ranking/Wasm and
  // calibration paths; no claim about the identity of an actual model follows from it.
  assert.equal(expected.decision, 'scored');
  assert.equal(expected.probability_status, 'reference_calibrated');
  assert.equal(expected.results.length, 84);
  const response = await post('/score', { outputs });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    decision: expected.decision, probability_status: expected.probability_status, prediction: expected.prediction,
    results: expected.results.map(({ model, probability }) => ({ model, probability })),
    model_version: expected.model_version.base_sha256, bank_version: bankVersion,
  });
  const short = await post('/score', { outputs: outputs.map(o => ({ ...o, text: '1,2,3' })) });
  assert.equal((await short.json()).decision, 'unscorable');
});

test('rejects arbitrary input, oversize, partial arrays and non-distinct counts', async () => {
  const outputs = [300, 301, 302].map(expected_count => ({ expected_count, text: '1, 2, 3' }));
  for (const bad of [
    { outputs, apiKey: 'example' }, { outputs, url: 'https://example.invalid' },
    { outputs: outputs.slice(0, 2) }, { outputs: outputs.map(o => ({ ...o, expected_count: 300 })) },
    { outputs: outputs.map(o => ({ ...o, text: '1,2,3 https://example.invalid' })) },
    { outputs: outputs.map(o => ({ ...o, text: '9'.repeat(32769) })) },
    { outputs: outputs.map(o => ({ ...o, apiKey: 'example' })) },
  ]) assert.equal((await post('/score', bad)).status, 400);
  assert.equal((await post('/challenges', { junk: 'x'.repeat(2000) })).status, 413);
  assert.equal((await post('/score', { outputs }, { ...headers, 'Content-Type': 'text/plain' })).status, 415);
  const chunked = await new Promise((resolve, reject) => {
    const req = request(base + '/challenges', { method: 'POST', headers }, res => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.write(' '.repeat(600));
    req.write(' '.repeat(600));
    req.end('{}');
  });
  assert.equal(chunked, 413, 'streaming bodies without Content-Length are bounded too');
});
