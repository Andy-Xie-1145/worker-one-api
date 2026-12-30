import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadArtifacts } from './detector.mjs';
import { unstable_readConfig } from 'wrangler';

const gateway = unstable_readConfig({ config: '../../wrangler.jsonc' });
const cache = gateway.kv_namespaces.find(entry => entry.binding === 'CACHE');
if (!gateway.account_id || !cache?.id) throw new Error('Missing gateway account or CACHE');
const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
config.account_id = gateway.account_id;
config.kv_namespaces = [{ binding: 'CACHE', id: cache.id }];

// The npm SDK bundles its Wasm as a base64 string. Workers only accept a
// precompiled module. Extract only the pinned, offline SDK sections at build time.
const sdk = await readFile('node_modules/lmfpd-sdk/index.js', 'utf8');
if (createHash('sha256').update(sdk).digest('hex') !== '2b5811a23c500aef2eccd493175bb27ef634db02c745a151725bf872d6584b1c') {
  throw new Error('Unexpected SDK source; review the static module adapter before updating');
}
function section(from, to) {
  const first = sdk.indexOf(from), end = sdk.indexOf(to, first + from.length);
  if (first < 0 || end < 0) throw new Error(`Missing SDK section: ${from}`);
  return sdk.slice(first, end);
}
const wasm = Buffer.from(sdk.match(/var rerank_wasm_default = "([\w+/=]+)";/)[1], 'base64');
if (!WebAssembly.validate(wasm)) throw new Error('Invalid rerank module');
const { bank, binary, bankSha, detectorSha } = await loadArtifacts({});
const source = [
  '// Generated from lmfpd-sdk@0.4.0.',
  section('// shared/challenge-browser.js', '// shared/detect-request.ts'),
  section('// shared/fingerprint-core.js', '// shared/throughput.ts'),
  section('var minimumNumbers =', 'var acceptedSample ='),
  'const instance = new WebAssembly.Instance(rerankModule).exports; function kernel() { return instance; }',
  section('function packGroup(', '// shared/tokenizer-posterior.ts'),
  section('function englishAnalysis(', 'function scoreRound('),
  section('// sdk/ts/src/analysis.ts', '// sdk/ts/src/config.ts'),
  section('function decodeDetector(', '// sdk/ts/src/types.ts'),
  section('var DATA_SCHEMA =', 'async function readDir('),
  `const bank = ${bank.toString('utf8')};`,
  `export const digest = '${detectorSha}', key = 'lmfpd:v2:'+digest;`,
  `export const version = bank.built_at + '@${bankSha}:${detectorSha}';`,
  'export function decode(bytes) { return referenceData(bank, decodeDetector(bytes)).detector; }',
  'export function analyze(outputs, detector) { return analyzeOutputs(outputs, bank, detector, true); }',
  'export { generateChallenges };',
].join('\n');
await mkdir('dist', { recursive: true });
await Promise.all([
  writeFile('dist/wrangler.jsonc', JSON.stringify(config, null, 2)),
  writeFile('dist/rerank.wasm', wasm),
  writeFile('dist/detector.bin', binary),
  writeFile('dist/sdk.mjs', `import rerankModule from './rerank.wasm';\n${source}`),
]);
console.log(`Validated ${binary.length} bytes; CACHE key lmfpd:v2:${detectorSha}`);
