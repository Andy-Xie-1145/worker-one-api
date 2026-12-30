import type { ChannelRow } from '../types';
import { isDecisionOnlyModel } from './capability';
import { mapModel } from './channel';
import { buildProbeRequest } from './channel-probe';
import type { Options } from './options';

const TEXT_PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic', 'gemini', 'azure']);

export function supportsModelProbe(
  channel: Pick<ChannelRow, 'type' | 'model_mapping'>,
  model: string,
  options?: Options,
  channelDeclared?: Set<string>,
): boolean {
  return TEXT_PROTOCOLS.has(channel.type)
    && !isDecisionOnlyModel(model, options, channelDeclared)
    && !isDecisionOnlyModel(mapModel(channel, model), options, channelDeclared);
}

/** Private fingerprint of the effective text-probe destination; never persist the URL or headers. */
export async function modelProbeTargetSignature(channel: ChannelRow, model: string): Promise<string> {
  const upstreamModel = mapModel(channel, model);
  const probe = TEXT_PROTOCOLS.has(channel.type) ? buildProbeRequest(channel, upstreamModel) : null;
  let target: unknown;
  if (probe?.ok) {
    let url = probe.probe.url;
    try {
      const parsed = new URL(url);
      parsed.hash = '';
      url = parsed.href;
    } catch { /* Fingerprint the invalid URL too, so later repairs invalidate state. */ }
    const rawHeaders = Object.entries(probe.probe.built.headers);
    let headers: unknown = rawHeaders.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    try {
      const normalized = new Headers(probe.probe.built.headers);
      const pairs: [string, string][] = [];
      normalized.forEach((value, name) => pairs.push([name, value]));
      headers = pairs;
    } catch { /* Invalid headers can be fixed without retaining old evidence. */ }
    target = ['native', url, headers];
  } else {
    target = ['invalid', channel.base_url, channel.config, channel.key];
  }
  const bytes = new TextEncoder().encode(JSON.stringify([channel.type, upstreamModel, target]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const INTERVAL_HOURS = [2, 4, 6, 12, 24] as const;
const PROBE_ACTIONS = ['email', 'webhook', 'degrade'] as const;
export type ProbeAction = typeof PROBE_ACTIONS[number];
const CONFIG_FIELDS = new Set([
  'enabled', 'expected_model', 'fallback_models', 'direct_min', 'fallback_min', 'concentration_min',
  'concentration_max_models', 'interval_hours', 'actions', 'mail_to',
]);
export const MODEL_PROBE_MODEL_NAME_LIMIT = 256;

export interface ProbeConfig {
  enabled: boolean;
  actions: ProbeAction[];
  mail_to?: string;
  expected_model: string;
  fallback_models: string[];
  direct_min: number | null;
  fallback_min: number | null;
  concentration_min: number | null;
  concentration_max_models: number | null;
  interval_hours: typeof INTERVAL_HOURS[number];
}

function modelName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MODEL_PROBE_MODEL_NAME_LIMIT) return null;
  const name = value.trim();
  return /[\u0000-\u001f\u007f]/.test(name) ? null : name;
}

/** One bare mailbox, not a display name, header value, or address list. */
export function probeMailbox(value: string): boolean {
  return value.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(value);
}

/** Disabled drafts can omit calibration fields; no score thresholds are inferred. */
export function parseModelProbeConfig(input: unknown): { ok: true; config: ProbeConfig } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('config 必须是对象');
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some((field) => !CONFIG_FIELDS.has(field))) return fail('config 包含未知字段');
  const enabled = fields.enabled;
  if (typeof enabled !== 'boolean') return fail('enabled 必须是布尔值');

  // Old rows have no actions. Loading them must never opt a model into a routing change.
  const actions = fields.actions === undefined ? [] : fields.actions;
  if (!Array.isArray(actions) || actions.length > PROBE_ACTIONS.length ||
      actions.some((action) => !PROBE_ACTIONS.includes(action)) || new Set(actions).size !== actions.length) {
    return fail('actions 仅支持 email、webhook、degrade，不能重复');
  }
  const mailTo = fields.mail_to === undefined ? '' : typeof fields.mail_to === 'string' ? fields.mail_to.trim() : null;
  if (mailTo === null || (mailTo !== '' && !probeMailbox(mailTo))) return fail('收件地址必须是一个有效的邮箱');

  const expected = fields.expected_model === undefined ? '' : modelName(fields.expected_model);
  if (expected === null || (enabled && !expected)) return fail('expected_model 必须是有效的首要预期模型名');

  const rawFallbacks = fields.fallback_models === undefined ? [] : fields.fallback_models;
  if (!Array.isArray(rawFallbacks) || rawFallbacks.length > 32) return fail('fallback_models 必须是至多包含 32 项的模型列表');
  const fallbacks = new Set<string>();
  for (const raw of rawFallbacks) {
    const name = modelName(raw);
    if (!name || name === expected || fallbacks.has(name)) return fail('fallback_models 必须是有效且互不重复的模型名，不能包含首要预期模型');
    fallbacks.add(name);
  }

  const ratios = { direct_min: null, fallback_min: null, concentration_min: null } as Record<
    'direct_min' | 'fallback_min' | 'concentration_min', number | null
  >;
  for (const field of ['direct_min', 'fallback_min', 'concentration_min'] as const) {
    const value = fields[field];
    const applicable = field === 'direct_min' || fallbacks.size > 0;
    if (value == null) {
      if (applicable && enabled) return fail(`${field} 必填且必须大于等于 0、小于 1`);
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1 || (applicable && value === 1)) {
      return fail(`${field} 必须是 0 到 1 之间的数字${applicable ? '（不含 1）' : ''}`);
    }
    ratios[field] = value;
  }

  const maximum = fields.concentration_max_models ?? null;
  const minMax = fallbacks.size ? 3 : 1;
  if (maximum === null) {
    if (enabled && fallbacks.size) return fail('concentration_max_models 有回退模型时必填');
  } else if (typeof maximum !== 'number' || !Number.isInteger(maximum) || maximum < minMax || maximum > 10_000) {
    return fail(`concentration_max_models 必须是 ${minMax} 到 10000 的整数`);
  }
  const interval = INTERVAL_HOURS.find((hours) => hours === (fields.interval_hours === undefined ? 2 : fields.interval_hours));
  if (interval === undefined) return fail('interval_hours 仅支持 2、4、6、12 或 24 小时');

  return {
    ok: true,
    config: {
      enabled, actions: PROBE_ACTIONS.filter((action) => actions.includes(action)),
      ...(mailTo ? { mail_to: mailTo } : {}),
      expected_model: expected, fallback_models: [...fallbacks].sort(), ...ratios,
      concentration_max_models: maximum, interval_hours: interval,
    },
  };
}
