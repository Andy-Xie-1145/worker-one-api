import type { Env } from '../types';
import { INFLIGHT_STALE_SEC, INFLIGHT_STALE_NONSTREAM_SEC } from './inflight';
import { quotaToUSD } from './pricing';

export const TRACE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const safeCodes = new Set(['no_channel', 'acl_denied', 'all_channels_denied_403', 'model_price_not_configured', 'pricing_eval_failed', 'all_channels_failed', 'stream_idle_timeout', 'stream_interrupted', 'inband_upstream_error']);
const safeStages = new Set(['no_channel', 'acl_denied', 'deny403', 'pricing', 'build', 'network', 'upstream', 'stream', 'quota']);
const code = (s: unknown) => typeof s === 'string' && safeCodes.has(s) ? s : null;
const status = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;

type ChannelRef = { channel_id: number | null; channel_name: string | null };
type EventRow = ChannelRef & {
  model_name: string; upstream_model: string; trace_protocol: string | null;
  trace_kind: 'attempt' | 'skip' | 'stream'; stage: string;
  status: number; attempt: number; elapsed_ms: number; error_code: string;
};
type Evidence = Pick<EventRow, 'model_name' | 'trace_protocol' | 'status' | 'error_code'>;
type LogRow = ChannelRef & {
  model_name: string; upstream_model: string; trace_protocol: string | null; trace_attempt: number | null;
  trace_outcome: 'gateway_finished' | 'stream_failed' | 'client_cancelled' | null;
  quota: number; prompt_tokens: number; completion_tokens: number;
};
type ActiveRow = ChannelRef & { model_name: string; protocol: string; phase: string; stream: number; started_at: number };
const channel = (row: ChannelRef) => row.channel_id && row.channel_id > 0
  ? { id: row.channel_id, name: row.channel_name || String(row.channel_id) } : null;
const ATTEMPT_LIMIT = 100;

/** Read only bounded, explicitly selected data; errors deliberately propagate. */
export async function readRequestTrace(env: Env, requestId: string) {
  const now = Math.floor(Date.now() / 1000);
  // The terminal rows are looked up independently, so clipping the attempt list cannot clip the outcome.
  const last = (kind: 'terminal' | 'stream') => env.DB.prepare(`SELECT model_name, trace_protocol, status, error_code
    FROM relay_events WHERE request_id = ? AND trace_kind = ? ORDER BY id DESC LIMIT 1`).bind(requestId, kind);
  const results = await env.DB.batch([
    env.DB.prepare(`SELECT e.model_name, e.upstream_model, e.trace_protocol, e.trace_kind, e.stage, e.status, e.attempt, e.elapsed_ms, e.error_code, e.channel_id, c.name AS channel_name
      FROM relay_events e LEFT JOIN channels c ON c.id = e.channel_id
      WHERE e.request_id = ? AND e.trace_kind IN ('attempt', 'skip', 'stream') ORDER BY e.attempt ASC, e.id ASC LIMIT ?`).bind(requestId, ATTEMPT_LIMIT + 1),
    env.DB.prepare(`SELECT l.model_name, l.upstream_model, l.trace_protocol, l.trace_attempt, l.trace_outcome, l.quota, l.prompt_tokens, l.completion_tokens, l.channel_id, c.name AS channel_name
      FROM logs l LEFT JOIN channels c ON c.id = l.channel_id
      WHERE l.request_id = ? AND l.type = 2 ORDER BY l.id ASC LIMIT 1`).bind(requestId),
    env.DB.prepare(`SELECT model_name, protocol, phase, stream, started_at, channel_id, channel_name FROM inflight_requests WHERE request_id = ?
      AND started_at >= CASE WHEN stream = 1 AND phase = 'stream' THEN ? ELSE ? END LIMIT 1`)
      .bind(requestId, now - INFLIGHT_STALE_SEC, now - INFLIGHT_STALE_NONSTREAM_SEC),
    last('terminal'),
    last('stream'),
  ]);
  if (results.length !== 5 || results.some((result) => !result.success)) throw new Error('Trace query failed');
  const events = results[0].results as EventRow[];
  const log = results[1].results[0] as LogRow | undefined;
  const inflight = results[2].results[0] as ActiveRow | undefined;
  const terminal = results[3].results[0] as Evidence | undefined;
  const stream = results[4].results[0] as Evidence | undefined;
  if (!events.length && !log && !inflight && !terminal && !stream) return null;
  const visible = events.slice(0, ATTEMPT_LIMIT);
  let kind: 'gateway_finished' | 'stream_failed' | 'client_cancelled' | 'failed' | 'unknown' = 'unknown';
  let evidence: Evidence | undefined;
  if (log?.trace_outcome === 'client_cancelled') kind = 'client_cancelled';
  else if (log?.trace_outcome === 'stream_failed' || stream) { kind = 'stream_failed'; evidence = stream; }
  else if (log?.trace_outcome === 'gateway_finished') kind = 'gateway_finished';
  else if (terminal) { kind = 'failed'; evidence = terminal; }
  return {
    request_id: requestId,
    model_name: log?.model_name || inflight?.model_name || evidence?.model_name || visible.find((e) => e.model_name)?.model_name || null,
    protocol: log?.trace_protocol || inflight?.protocol || evidence?.trace_protocol || visible.find((e) => e.trace_protocol)?.trace_protocol || null,
    active: !!inflight,
    inflight: inflight ? { phase: inflight.phase, stream: inflight.stream === 1, started_at: inflight.started_at, channel: channel(inflight) } : null,
    attempts: visible.map((e) => ({
      kind: e.trace_kind, attempt: e.attempt, channel: channel(e), upstream_model: e.upstream_model || null,
      status: status(e.status), elapsed_ms: e.trace_kind === 'skip' ? null : e.elapsed_ms,
      elapsed_scope: e.trace_kind === 'skip' ? null : e.trace_kind === 'stream' ? 'request' : 'attempt',
      reason: safeStages.has(e.stage) ? e.stage : null, error_code: code(e.error_code),
    })),
    outcome: { kind, status: status(evidence?.status), error_code: code(evidence?.error_code) },
    settlement: log ? { quota: log.quota, cost_usd: quotaToUSD(log.quota), model_name: log.model_name, upstream_model: log.upstream_model || null,
      channel: channel(log), prompt_tokens: log.prompt_tokens, completion_tokens: log.completion_tokens, attempt: log.trace_attempt ?? null } : null,
    attempts_truncated: events.length > ATTEMPT_LIMIT,
  };
}
