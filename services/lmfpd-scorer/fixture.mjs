import assert from 'node:assert/strict';
import { loadPinnedDetector } from './detector.mjs';
import { project } from './contract.mjs';

export const request = (endpoint, body) => new Request(`https://scorer.internal/${endpoint}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export async function check(fetcher) {
  const challenges = await fetcher(request('challenges', {}));
  if (!challenges.ok) throw new Error(`Challenges ${challenges.status}: ${(await challenges.text()).slice(0, 250)}`);
  const { challenges: rows } = await challenges.json();
  assert.equal(new Set(rows.map(row => row.expected_count)).size, 3);
  const { detector, bankVersion } = await loadPinnedDetector({});
  let seed = 33;
  const outputs = [299, 300, 309].map(expected_count => ({
    expected_count, text: Array.from({ length: expected_count }, (_, i) => 1 + (i % 2) * 190 + ((seed = seed * 16807 % 2147483647) % 165)).join(','),
  }));
  for (const samples of [outputs, outputs.map(row => ({ ...row, text: '1' })), outputs]) {
    const expected = project(detector.analyze(samples, { strict: true }), bankVersion);
    if (samples === outputs) assert.ok(expected.results.length >= 2, 'Fixture must exercise the Wasm ranker');
    const response = await fetcher(request('score', { outputs: samples }));
    if (!response.ok) throw new Error(`Score ${response.status}: ${(await response.text()).slice(0, 250)}`);
    const actual = await response.json();
    // Node and workerd can differ in the last bits of transcendental functions.
    // Check every rank, label and version exactly, allowing only rounding noise.
    assert.equal(actual.results.length, expected.results.length);
    for (const [i, row] of actual.results.entries()) {
      const p = expected.results[i].probability;
      assert.ok(Math.abs(row.probability - p) <= 1e-12 * Math.abs(p), `probability mismatch at ${i}`);
      row.probability = p;
    }
    assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)));
    console.log(`Official SDK match: ${expected.decision}, ${expected.results.length} models`);
  }
}
