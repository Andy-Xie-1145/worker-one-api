import { type Env, type ChannelRow, ChannelStatusEnabled } from '../types';
import { getAdaptor } from '../relay';
import type { AdaptorContext, BuiltRequest, ChatRequest } from '../relay/adaptor';
import { csv, mapModel, parseConfig } from './channel';

/** Only the narrow, closed-set result of the official scorer leaves the sampling seam. */
export interface FingerprintAnalysis {
  decision: 'scored' | 'partial' | 'unscorable' | 'not_model';
  probability_status: 'reference_calibrated' | 'unavailable';
  prediction: string;
  results: Array<{ model: string; probability: number | null }>;
  model_version?: string;
  bank_version?: string;
}

interface Challenge { id: string; prompt: string; expected_count: number }
interface Output { text: string; expected_count: number }
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_UPSTREAM_BYTES = 256 * 1024;
const MAX_SCORER_BYTES = 96 * 1024;
const MAX_TOKENS = 8192;
const UPSTREAM_TIMEOUT_MS = 45_000;
const SCORER_TIMEOUT_MS = 10_000;
const encoder = new TextEncoder();

/** The scorer address is exclusively a deployment setting, never channel config or input. */
export function validateScorerUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || raw !== raw.trim()) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol === 'https:') return url;
    // Local-only development. Deployed Workers must use TLS to a private scorer ingress.
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return url;
  } catch { /* invalid configuration */ }
  return null;
}

function scorerEndpoint(base: URL, path: 'challenges' | 'score'): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path}`;
  return url.href;
}

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && encoder.encode(value).byteLength <= max;
}

/** Read a bounded body, including a chunked body without Content-Length, under the fetch signal. */
async function postJson(url: string, headers: HeadersInit, body: string, signal: AbortSignal, maxBytes: number, service?: Fetcher): Promise<unknown> {
  const init: RequestInit = { method: 'POST', body, headers, redirect: 'error', signal };
  const response = await (service ? service.fetch(url, init) : fetch(url, init));
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || response.redirected || !/^application\/json(?:\s*;|\s*$)/i.test(type)
      || Number(response.headers.get('content-length') ?? 0) > maxBytes || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Invalid probe response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let text = '';
  let size = 0;
  let completed = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Probe response too large');
      text += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    text += decoder.decode();
    completed = true;
    return JSON.parse(text);
  } finally {
    if (!completed) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** SDK v0.4.0 generates 3 independent IDs/counts in [292,332]. Reject other payloads. */
function parseChallenges(raw: unknown): Challenge[] | null {
  if (!record(raw) || !Array.isArray(raw.challenges) || raw.challenges.length !== 3) return null;
  const ids = new Set<string>();
  const counts = new Set<number>();
  const out: Challenge[] = [];
  for (const c of raw.challenges) {
    if (!record(c) || !boundedString(c.id, 128) || !/^probe-[1-3]-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(c.id) || ids.has(c.id)
        || !boundedString(c.prompt, 4096) || !c.prompt.trim() || !Number.isInteger(c.expected_count)
        || c.expected_count < 292 || c.expected_count > 332 || counts.has(c.expected_count)) return null;
    ids.add(c.id);
    counts.add(c.expected_count);
    out.push({ id: c.id, prompt: c.prompt, expected_count: c.expected_count });
  }
  return out;
}

const NATIVE_PATH: Readonly<Record<string, string>> = {
  openai: 'chat/completions', azure: 'chat/completions', 'openai-responses': 'responses', anthropic: 'messages', gemini: '',
};

function sampleRequest(channel: ChannelRow, model: string, challenge: Challenge): BuiltRequest & { body: string } {
  const upstreamModel = mapModel(channel, model);
  const config = { ...parseConfig(channel), no_auto_cache: true };
  // Keep the measurement on the model itself: only the official challenge, not the channel's
  // optional user-facing system prompt or previous conversation. Use native endpoints and auth.
  const ctx: AdaptorContext = {
    channel: { ...channel, system_prompt: '' }, upstreamModel, requestedModel: model,
    mode: 'chat', path: NATIVE_PATH[channel.type], config,
  };
  const req: ChatRequest = {
    model: upstreamModel, messages: [{ role: 'user', content: challenge.prompt }], stream: false,
    // New OpenAI reasoning models reject legacy max_tokens. Both are finite native output caps.
    ...((channel.type === 'openai' || channel.type === 'azure') && /(?:^|\/)(?:gpt-[5-9]|o[1-9])(?:[-./]|$)/i.test(upstreamModel)
      ? { max_completion_tokens: MAX_TOKENS } : { max_tokens: MAX_TOKENS }),
  };
  const adaptor = getAdaptor(channel.type);
  // The Responses native route supports disabling upstream retention. No tool, state or metadata.
  const built = channel.type === 'openai-responses'
    ? adaptor.passthrough!({ dialect: 'responses', body: {
      model: upstreamModel, input: req.messages, max_output_tokens: MAX_TOKENS, store: false,
    } }, req, ctx)!
    : adaptor.buildRequest(req, ctx);
  if (typeof built.body !== 'string') throw new Error('Expected a JSON sample request');
  return { ...built, body: built.body };
}

function textBlocks(parts: unknown, visibleType: string, ignoredTypes: string[] = []): string | null {
  if (!Array.isArray(parts) || !parts.length) return null;
  let text = '';
  for (const part of parts) {
    if (!record(part)) return null;
    if (ignoredTypes.includes(part.type)) continue;
    if (part.type !== visibleType || typeof part.text !== 'string') return null;
    text += part.text;
  }
  return text;
}

/** Check the original protocol finish status; converted hub responses may hide missing/truncated status. */
function completedText(type: string, data: unknown): string | null {
  if (!record(data) || data.error || data.type === 'error') return null;
  if (type === 'openai' || type === 'azure') {
    if (!Array.isArray(data.choices) || data.choices.length !== 1) return null;
    const c = data.choices[0];
    if (!record(c) || c.finish_reason !== 'stop' || !record(c.message) || c.message.refusal
        || c.message.function_call || (c.message.tool_calls && (!Array.isArray(c.message.tool_calls) || c.message.tool_calls.length))) return null;
    return typeof c.message.content === 'string' ? c.message.content : null;
  }
  if (type === 'anthropic') {
    if (data.stop_reason !== 'end_turn' && data.stop_reason !== 'stop') return null;
    return textBlocks(data.content, 'text', ['thinking', 'redacted_thinking']);
  }
  if (type === 'openai-responses') {
    if (data.status !== 'completed' || data.incomplete_details || !Array.isArray(data.output)) return null;
    let text = '';
    for (const item of data.output) {
      if (!record(item)) return null;
      if (item.type === 'reasoning') continue;
      if (item.type !== 'message' || (item.status !== undefined && item.status !== 'completed')) return null;
      const part = textBlocks(item.content, 'output_text');
      if (part === null) return null;
      text += part;
    }
    return text;
  }
  if (type === 'gemini') {
    const blocked = data.promptFeedback?.blockReason;
    if ((blocked && blocked !== 'BLOCK_REASON_UNSPECIFIED') || !Array.isArray(data.candidates) || data.candidates.length !== 1) return null;
    const c = data.candidates[0];
    if (c?.finishReason !== 'STOP' || !Array.isArray(c?.content?.parts)) return null;
    let text = '';
    for (const part of c.content.parts) {
      if (!record(part)) return null;
      if (part.thought === true) continue;
      if (typeof part.text !== 'string' || part.functionCall || part.functionResponse || part.inlineData || part.fileData) return null;
      text += part.text;
    }
    return text;
  }
  return null;
}

function parseAnalysis(raw: unknown): FingerprintAnalysis | null {
  if (!record(raw) || !['scored', 'partial', 'unscorable', 'not_model'].includes(raw.decision)
      || !['reference_calibrated', 'unavailable'].includes(raw.probability_status) || !boundedString(raw.prediction, 256)
      || !Array.isArray(raw.results) || raw.results.length > 256) return null;
  const results: FingerprintAnalysis['results'] = [];
  const ids = new Set<string>();
  for (const r of raw.results) {
    if (!record(r) || !boundedString(r.model, 256) || !r.model || ids.has(r.model)
        || !(r.probability === null || (typeof r.probability === 'number' && Number.isFinite(r.probability) && r.probability >= 0 && r.probability <= 1))) return null;
    if ((r.probability === null) !== (raw.probability_status === 'unavailable')) return null;
    ids.add(r.model);
    results.push({ model: r.model, probability: r.probability });
  }
  const ranked = raw.decision === 'scored' || raw.decision === 'partial';
  if ((ranked && (!results.length || raw.prediction !== results[0].model))
      || (!ranked && (results.length || raw.prediction))
      || (raw.probability_status === 'reference_calibrated' && raw.decision !== 'scored')) return null;
  // The official calibration is a probability distribution over the complete returned
  // ranking. Reject truncated, duplicated or internally inconsistent calibrated results.
  if (raw.probability_status === 'reference_calibrated' && (
    Math.abs(results.reduce((sum, r) => sum + r.probability!, 0) - 1) > 1e-6
      || results.some((r, i) => i > 0 && r.probability! > results[i - 1].probability!)
  )) return null;
  for (const version of [raw.model_version, raw.bank_version]) {
    if (version !== undefined && (!boundedString(version, 256) || !version)) return null;
  }
  return {
    decision: raw.decision, probability_status: raw.probability_status, prediction: raw.prediction, results,
    ...(raw.model_version ? { model_version: raw.model_version } : {}),
    ...(raw.bank_version ? { bank_version: raw.bank_version } : {}),
  };
}

/** One strict 3-reply round. No relay, client input, billing, retries, fallback or sample logs. */
export async function sampleModelFingerprint(env: Env, channel: ChannelRow, model: string): Promise<FingerprintAnalysis | null> {
  const base = env.LMFPD_SCORER ? new URL('https://scorer.internal') : validateScorerUrl(env.LMFPD_SCORER_URL);
  const token = env.LMFPD_SCORER_TOKEN ?? '';
  if (!base || (!env.LMFPD_SCORER && (typeof token !== 'string' || !/^[!-~]{1,512}$/.test(token)))
      || channel.status !== ChannelStatusEnabled || !channel.key || !Object.hasOwn(NATIVE_PATH, channel.type)
      || !csv(channel.models).includes(model)) return null;
  const scorerHeaders = { 'Content-Type': 'application/json', ...(!env.LMFPD_SCORER && { Authorization: `Bearer ${token}` }) };
  const controller = new AbortController();
  try {
    const challenges = parseChallenges(await postJson(scorerEndpoint(base, 'challenges'), scorerHeaders, '{}', AbortSignal.timeout(SCORER_TIMEOUT_MS), MAX_SCORER_BYTES, env.LMFPD_SCORER));
    if (!challenges) return null;
    // Construct/check all three destinations before sending any upstream request.
    const requests = challenges.map(c => sampleRequest(channel, model, c));
    for (const request of requests) {
      const url = new URL(request.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.origin === base.origin
          || (token && (url.href.includes(token) || request.body.includes(token)
          || Object.values(request.headers).some(value => String(value).includes(token))))) return null;
    }
    const signal = controller.signal;
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let outputs: Output[];
    try {
      outputs = await Promise.all(requests.map(async (request, i) => {
        const headers = new Headers(request.headers);
        headers.set('Accept', 'application/json');
        const data = await postJson(request.url, headers, request.body, signal, MAX_UPSTREAM_BYTES);
        const text = completedText(channel.type, data);
        // Do not relay an echoed credential even when an upstream places it in its visible text.
        // Preserve the original numeric text exactly, but reject explanations, URLs, code,
        // metadata, or anything ambiguously mixed with text. SDK does the actual number parsing.
        const credentials = [channel.key, token, ...Array.from(headers.values())
          .map(value => value.replace(/^Bearer\s+/i, ''))].filter(Boolean);
        if (!boundedString(text, MAX_OUTPUT_BYTES) || !/[0-9]/.test(text)
            || !/^[0-9\s,;.\-+\[\](){}、，；。：:]+$/u.test(text)
            || credentials.some(credential => text.includes(credential))) throw new Error('Incomplete probe output');
        return { text, expected_count: challenges[i].expected_count };
      }));
    } finally { clearTimeout(timer); controller.abort(); }
    return parseAnalysis(await postJson(scorerEndpoint(base, 'score'), scorerHeaders, JSON.stringify({ outputs }), AbortSignal.timeout(SCORER_TIMEOUT_MS), MAX_SCORER_BYTES, env.LMFPD_SCORER));
  } catch { return null; }
}
