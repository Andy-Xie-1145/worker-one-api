import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getExchangeRates } from '../src/lib/exchange-rates';

const now = Date.parse('2026-12-20T12:00:00Z');
const hour = 3_600_000;
const rates = { USD: 1, CNY: 7, EUR: 0.9, HKD: 7.8, JPY: 150 };
const rows = () => Object.entries(rates).filter(([currency]) => currency !== 'USD')
  .map(([quote, rate]) => ({ base: 'USD', quote, rate, date: '2026-12-20' }));
const quote = (date = '2026-12-20', fetched_at = now - 2 * hour) => ({ rates, date, fetched_at });
function cache(initial: unknown = null) {
  let value = initial;
  const puts: Array<[string, string]> = [];
  const kv = {
    get: async (_key: string, _type: string) => value,
    put: async (key: string, json: string) => { puts.push([key, json]); value = JSON.parse(json); },
  };
  return { env: { CACHE: kv as unknown as KVNamespace }, puts };
}

test('ECB payload is validated, cached and reused for one hour', async (t) => {
  const { env, puts } = cache();
  const fetcher = t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.match(String(input), /base=USD&quotes=CNY,EUR,HKD,JPY&providers=ECB/);
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    return Response.json(rows());
  });
  const result = await getExchangeRates(env, now);
  assert.deepEqual(result, { rates, date: '2026-12-20', fetched_at: now, source: 'ecb' });
  assert.equal(puts.length, 1);
  assert.deepEqual(JSON.parse(puts[0][1]), quote('2026-12-20', now));
  assert.deepEqual(await getExchangeRates(env, now + hour - 1), result);
  assert.equal(fetcher.mock.callCount(), 1);
});

test('malformed payloads, HTTP errors and network failures fall back to static rates', async (t) => {
  const cases: Array<() => Promise<Response>> = [
    async () => Response.json(rows().slice(1)),
    async () => Response.json(rows().map((r, i) => i ? r : { ...r, rate: -1 })),
    async () => Response.json(rows().map((r, i) => i ? r : { ...r, base: 'EUR' })),
    async () => Response.json(rows().map((r, i) => i ? r : { ...r, date: '2026-12-19' })),
    async () => Response.json(rows().map((r) => ({ ...r, date: '2026-12-21' }))),
    async () => new Response('bad', { status: 503 }),
    async () => new Response('{bad'),
    async () => { throw new Error('offline'); },
  ];
  const fetcher = t.mock.method(globalThis, 'fetch', async () => cases.shift()!());
  for (let i = 0; i < 8; i++) {
    const { env, puts } = cache();
    const result = await getExchangeRates(env, now);
    assert.equal(result.source, 'static');
    assert.equal(result.rates.CNY, 6.7);
    assert.equal(result.date, null);
    assert.equal(puts.length, 0);
  }
  assert.equal(fetcher.mock.callCount(), 8);
});

test('KV last-good quote survives failure until date expiry; invalid cache is ignored', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const { env } = cache(quote());
  assert.deepEqual(await getExchangeRates(env, now), { ...quote(), source: 'last_good' });
  assert.equal((await getExchangeRates(env, now + 14 * 24 * hour)).source, 'static');
  for (const invalid of [quote('2026-12-05'), { ...quote(), rates: { ...rates, JPY: 0 } }, quote('2026-12-20', now + 1)]) {
    assert.equal((await getExchangeRates(cache(invalid).env, now)).source, 'static');
  }
  const fresh = quote('2026-12-20', now - hour + 1);
  assert.deepEqual(await getExchangeRates(cache(fresh).env, now), { ...fresh, source: 'ecb' });
});

test('failure cooldown suppresses retries and concurrent calls share one fetch', async (t) => {
  const { env } = cache(quote());
  let release!: (response: Response) => void;
  let started!: () => void;
  let called = new Promise<void>((resolve) => { started = resolve; });
  const fetcher = t.mock.method(globalThis, 'fetch', () => new Promise<Response>((resolve) => { release = resolve; started(); }));
  const first = getExchangeRates(env, now);
  const second = getExchangeRates(env, now);
  await called;
  assert.equal(fetcher.mock.callCount(), 1);
  release(new Response('', { status: 503 }));
  assert.deepEqual(await first, await second);
  assert.equal((await getExchangeRates(env, now + 5 * 60_000 - 1)).source, 'last_good');
  assert.equal(fetcher.mock.callCount(), 1);
  called = new Promise<void>((resolve) => { started = resolve; });
  const retry = getExchangeRates(env, now + 5 * 60_000);
  await called;
  assert.equal(fetcher.mock.callCount(), 2);
  release(Response.json(rows()));
  assert.equal((await retry).source, 'ecb');
});
