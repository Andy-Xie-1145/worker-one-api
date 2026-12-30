import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { check, request } from './fixture.mjs';

test('service-only Worker: fail closed on invalid inputs / untrusted KV; match Node SDK with static Wasm', async () => {
  const config = JSON.parse(await readFile('dist/wrangler.jsonc', 'utf8'));
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, []);
  // Node's default .wasm importer returns an instance, whereas Wrangler supplies a compiled module.
  // Replace just the import in this test; deploy always uses the static Wasm import.
  const source = (await readFile('dist/sdk.mjs', 'utf8')).replace("import rerankModule from './rerank.wasm';",
    "import { readFileSync } from 'node:fs'; const rerankModule = new WebAssembly.Module(readFileSync('dist/rerank.wasm'));");
  const script = (await readFile('worker.mjs', 'utf8')).replace("'./dist/sdk.mjs'", `'data:text/javascript;base64,${Buffer.from(source).toString('base64')}'`)
    .replace("'./contract.mjs'", JSON.stringify(new URL('./contract.mjs', import.meta.url).href));
  const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`);
  let artifact = null;
  const bytes = new Uint8Array(await readFile('dist/detector.bin'));
  const key = 'lmfpd:v2:' + createHash('sha256').update(bytes).digest('hex');
  const dispatch = req => worker.fetch(req, { CACHE: { get: async k => k === key ? artifact : null } });
  assert.equal((await dispatch(request('score', {}))).status, 400);
  assert.equal((await dispatch(request('challenges', { url: 'https://example.org' }))).status, 400);
  assert.equal((await dispatch(request('challenges', { x: 'x'.repeat(1100) }))).status, 413);
  assert.equal((await dispatch(new Request('https://other.test/score'))).status, 404);
  const score = () => dispatch(request('score', { outputs: [300, 301, 302].map(expected_count => ({ expected_count, text: '1' })) }));
  assert.equal((await score()).status, 503);
  bytes[0] ^= 1;
  artifact = bytes.buffer;
  assert.equal((await score()).status, 503);
  bytes[0] ^= 1;
  await check(dispatch);
});
