import type { Env } from '../types';

const CURRENCIES = ['CNY', 'EUR', 'HKD', 'JPY'] as const;
type Rates = Record<'USD' | typeof CURRENCIES[number], number>;
type Quote = { rates: Rates; date: string; fetched_at: number };
export type ExchangeRates = { rates: Rates; date: string | null; fetched_at: number | null; source: 'ecb' | 'last_good' | 'static' };

const ENDPOINT = `https://api.frankfurter.dev/v2/rates?base=USD&quotes=${CURRENCIES.join(',')}&providers=ECB`;
const CACHE_KEY = 'pricing:fx:ecb:usd:v1';
const HOUR = 3600_000;
const MAX_AGE = 14 * 24 * HOUR;
// Approximate emergency rates, not a current quote or a billing setting.
const STATIC_RATES: Rates = { USD: 1, CNY: 6.7, EUR: 0.94, HKD: 7.84, JPY: 163 };

function validRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.001 && value <= 100_000;
}

function validDate(date: unknown, now: number): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date);
  return Number.isFinite(time) && now - time >= 0 && now - time <= MAX_AGE
    && new Date(time).toISOString().slice(0, 10) === date;
}

function validQuote(q: Quote | null, now: number): q is Quote {
  return !!q && validDate(q.date, now) && Number.isFinite(q.fetched_at) && q.fetched_at > 0 && q.fetched_at <= now
    && q.rates?.USD === 1 && CURRENCIES.every((currency) => validRate(q.rates[currency]));
}

async function fetchQuote(now: number): Promise<Quote> {
  const response = await fetch(ENDPOINT, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`Exchange rates upstream HTTP ${response.status}`);
  const rows = await response.json<Array<{ base: string; quote: string; date: string; rate: number }>>();
  if (!Array.isArray(rows) || rows.length !== CURRENCIES.length) throw new Error('Incomplete exchange rates');
  const date = rows[0]?.date;
  const rates = { USD: 1 } as Rates;
  if (!validDate(date, now)) throw new Error('Invalid exchange rate date');
  for (const currency of CURRENCIES) {
    const row = rows.find((entry) => entry?.quote === currency);
    if (row?.base !== 'USD' || row.date !== date || !validRate(row.rate)) throw new Error('Invalid exchange rate');
    rates[currency] = row.rate;
  }
  return { rates, date, fetched_at: now };
}

type Local = { last: Quote | null; cooldown: number; pending?: Promise<ExchangeRates> };
const memo = new WeakMap<KVNamespace, Local>();
const withSource = (quote: Quote | null, source: 'ecb' | 'last_good'): ExchangeRates => quote
  ? { ...quote, source }
  : { rates: STATIC_RATES, date: null, fetched_at: null, source: 'static' };

/** Pricing-editor snapshots only. Never call this from metering or relay requests. */
export async function getExchangeRates(env: Pick<Env, 'CACHE'>, now = Date.now()): Promise<ExchangeRates> {
  let state = memo.get(env.CACHE);
  if (!state) { state = { last: null, cooldown: 0 }; memo.set(env.CACHE, state); }
  if (!validQuote(state.last, now)) state.last = null;
  if (state.pending) return state.pending;
  if (state.last && now - state.last.fetched_at < HOUR) return withSource(state.last, 'ecb');
  if (now < state.cooldown) return withSource(state.last, 'last_good');
  const local = state;
  local.pending = (async () => {
    const cached = await env.CACHE.get<Quote>(CACHE_KEY, 'json').catch(() => null);
    if (validQuote(cached, now) && (!local.last || cached.date > local.last.date || (cached.date === local.last.date && cached.fetched_at > local.last.fetched_at))) {
      local.last = cached;
    }
    if (local.last && now - local.last.fetched_at < HOUR) return withSource(local.last, 'ecb');
    try {
      const quote = await fetchQuote(now);
      if (local.last && quote.date < local.last.date) throw new Error('Older exchange rate date');
      local.last = quote;
      await env.CACHE.put(CACHE_KEY, JSON.stringify(quote)).catch(() => {});
      return withSource(quote, 'ecb');
    } catch {
      local.cooldown = now + 5 * 60_000;
      return withSource(local.last, 'last_good');
    }
  })();
  try { return await local.pending; } finally { local.pending = undefined; }
}
