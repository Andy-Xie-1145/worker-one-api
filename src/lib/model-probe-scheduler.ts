import { ChannelStatusEnabled, type ChannelRow, type Env } from '../types';
import { csv, mapModel } from './channel';
import { channelDeclaredDecisionOnly } from './capability';
import { getOptions } from './options';
import { modelProbeTargetSignature, parseModelProbeConfig, supportsModelProbe } from './model-probe-config';
import { evaluateModelProbe, type ProbeResult } from './model-probe-policy';
import type { FingerprintAnalysis } from './model-probe-sample';
import { modelProbeRuntimeReady } from './model-probe-runtime';

export type FingerprintSampler = (env: Env, channel: ChannelRow, model: string) => Promise<FingerprintAnalysis | null>;
interface ProbeRow {
  channel_id: number;
  model: string;
  version: number;
  target_signature: string;
  config_json: string;
  next_run_at: number;
  last_started_at: number;
  failure_streak: number;
  evidence_version: string | null;
  incident_id: string | null;
  mail_state: string | null;
  mail_first_at: number;
  mail_payload: string | null;
}
// At most two rounds at a time; each round can open three upstream connections.
const BATCH_SIZE = 2;
const MAIL_RETRY_SEC = 300;
// Resend's idempotency keys last 24h. Stop retrying before that window can lapse.
const MAIL_WINDOW_SEC = 23 * 3600;

const loadChannel = (env: Env, id: number) => env.DB.prepare('SELECT * FROM channels WHERE id = ? AND status = ?')
  .bind(id, ChannelStatusEnabled).first<ChannelRow>();

function makeMailBody(env: Env, channel: ChannelRow, model: string, expected: string, result: ProbeResult): string {
  const percentage = (score?: number) => score === undefined ? '—' : (100 * score).toFixed(2) + '%';
  const lines = [
    '连续两个有效探测轮次未达到配置的模型指纹要求。校准置信度仅在参考库内比较，不是模型身份的证明。',
    '', `渠道：#${channel.id} ${channel.name}`, `被测模型：${model}`, `上游请求模型：${mapModel(channel, model)}`,
    `首要预期模型：${expected}（${percentage(result.primary_probability)}）`, `榜首：${result.prediction ?? '—'}`,
    `未通过规则：${result.reason}`, `集中模型数：${result.concentration_count ?? '—'}`,
    `检测时间：${new Date(result.checked_at * 1000).toISOString()}`, `参考库版本：${result.bank_version ?? '—'}`,
    '', '候选：', ...(result.candidates ?? []).map(({model, probability}) => `${model}  ${percentage(probability)}`),
  ];
  return JSON.stringify({ from: env.MODEL_PROBE_MAIL_FROM!.trim(), to: [env.MODEL_PROBE_MAIL_TO!.trim()],
    subject: `[One API] 疑似模型降级 · 渠道 #${channel.id}`, text: lines.join('\n') });
}

async function runDueProbe(env: Env, row: ProbeRow, sample: FingerprintSampler, at: number, options: Awaited<ReturnType<typeof getOptions>>, decisionOnly: Set<string>): Promise<void> {
  const channel = await loadChannel(env, row.channel_id);
  if (!channel || !csv(channel.models).includes(row.model) || !supportsModelProbe(channel, row.model, options, decisionOnly)) {
    // Keep settings visible if a channel is later restored, but do not probe unsupported targets.
    await env.DB.prepare(`UPDATE model_probes SET next_run_at = ?
      WHERE channel_id = ? AND model = ? AND enabled = 1 AND version = ? AND next_run_at <= ?`)
      .bind(at + 7200, row.channel_id, row.model, row.version, at).run();
    return;
  }
  let raw: unknown;
  try { raw = JSON.parse(row.config_json); } catch { raw = null; }
  const parsed = parseModelProbeConfig(raw);
  if (!parsed.ok || !parsed.config.enabled) {
    await env.DB.prepare(`UPDATE model_probes SET next_run_at = ?, last_result_json = ?
      WHERE channel_id = ? AND model = ? AND version = ? AND enabled = 1 AND next_run_at <= ?`)
      .bind(at + 86400, JSON.stringify({status:'inconclusive', reason:'invalid_config', checked_at:at}), row.channel_id, row.model, row.version, at).run();
    return;
  }
  const rules = parsed.config;
  const interval = rules.interval_hours * 3600;
  const signature = await modelProbeTargetSignature(channel, row.model);
  const changed = signature !== row.target_signature;
  const token = crypto.randomUUID();
  const claim = await env.DB.prepare(`UPDATE model_probes SET next_run_at = ?, last_started_at = ?, run_token = ?,
      target_signature = ?, last_result_json = CASE WHEN ? THEN NULL ELSE last_result_json END,
      failure_streak = CASE WHEN ? THEN 0 ELSE failure_streak END,
      incident_id = CASE WHEN ? THEN NULL ELSE incident_id END,
      mail_state = CASE WHEN ? THEN NULL ELSE mail_state END,
      mail_first_at = CASE WHEN ? THEN 0 ELSE mail_first_at END,
      mail_next_at = CASE WHEN ? THEN 0 ELSE mail_next_at END,
      mail_payload = CASE WHEN ? THEN NULL ELSE mail_payload END
    WHERE channel_id = ? AND model = ? AND version = ? AND enabled = 1 AND next_run_at <= ?
      AND (last_started_at = 0 OR last_started_at <= ?)`)
    .bind(at + interval, at, token, signature, ...Array(7).fill(Number(changed)), row.channel_id, row.model, row.version, at, at - interval).run();
  if (claim.meta.changes !== 1) return;

  // Recheck the target just before sending and again before accepting evidence.
  const stillCurrent = async () => {
    const current = await loadChannel(env, row.channel_id);
    const run = await env.DB.prepare(`SELECT run_token FROM model_probes WHERE channel_id = ? AND model = ? AND version = ? AND enabled = 1`)
      .bind(row.channel_id, row.model, row.version).first<{run_token: string}>();
    return run?.run_token === token && current && csv(current.models).includes(row.model) &&
      supportsModelProbe(current, row.model, options, decisionOnly) && await modelProbeTargetSignature(current, row.model) === signature;
  };
  if (!await stillCurrent()) return;
  let analysis: FingerprintAnalysis | null;
  try { analysis = await sample(env, channel, row.model); } catch { analysis = null; }
  if (!await stillCurrent()) return;
  const result = evaluateModelProbe(rules, analysis, at);
  const evidenceVersion = result.status === 'inconclusive' ? (changed ? null : row.evidence_version)
    : JSON.stringify([result.bank_version ?? null, result.model_version ?? null]);
  const differentBank = result.status !== 'inconclusive' && row.evidence_version !== null && evidenceVersion !== row.evidence_version;
  const reset = changed || differentBank || result.status === 'pass';
  const streak = result.status === 'suspected' ? Math.min(2, (reset ? 0 : row.failure_streak) + 1) : reset ? 0 : row.failure_streak;
  const createIncident = result.status === 'suspected' && streak >= 2 && (reset || !row.incident_id);
  const incident = createIncident ? crypto.randomUUID() : null;
  const payload = incident ? makeMailBody(env, channel, row.model, rules.expected_model, result) : null;
  // Preserve a pending/sent incident when an inconclusive check temporarily masks it.
  await env.DB.prepare(`UPDATE model_probes SET run_token = NULL, last_result_json = ?, failure_streak = ?, evidence_version = ?,
      incident_id = CASE WHEN ? THEN ? ELSE incident_id END,
      mail_state = CASE WHEN ? THEN ? ELSE mail_state END,
      mail_first_at = CASE WHEN ? THEN 0 ELSE mail_first_at END,
      mail_next_at = CASE WHEN ? THEN ? ELSE mail_next_at END,
      mail_payload = CASE WHEN ? THEN ? ELSE mail_payload END
    WHERE channel_id = ? AND model = ? AND enabled = 1 AND version = ? AND run_token = ?`)
    .bind(JSON.stringify(result), streak, evidenceVersion, Number(reset || createIncident), incident,
      Number(reset || createIncident), incident ? 'pending' : null, Number(reset || createIncident),
      Number(reset || createIncident), incident ? at : 0, Number(reset || createIncident), payload,
      row.channel_id, row.model, row.version, token).run();
}

async function sendDueMail(env: Env, row: ProbeRow, at: number, options: Awaited<ReturnType<typeof getOptions>>, decisionOnly: Set<string>) {
  if (!row.incident_id || !row.mail_payload) return;
  const key = [row.channel_id, row.model, row.version, row.incident_id] as const;
  const restrict = `WHERE channel_id = ? AND model = ? AND enabled = 1 AND version = ? AND incident_id = ? AND mail_state = 'pending'`;
  const channel = await loadChannel(env, row.channel_id);
  if (!channel || !csv(channel.models).includes(row.model) || !supportsModelProbe(channel, row.model, options, decisionOnly) ||
      await modelProbeTargetSignature(channel, row.model) !== row.target_signature) {
    await env.DB.prepare(`UPDATE model_probes SET mail_state = 'expired', mail_payload = NULL ${restrict}`).bind(...key).run();
    return;
  }
  if (row.mail_first_at && at - row.mail_first_at >= MAIL_WINDOW_SEC) {
    await env.DB.prepare(`UPDATE model_probes SET mail_state = 'expired', mail_payload = NULL ${restrict}`).bind(...key).run();
    return;
  }
  const claim = await env.DB.prepare(`UPDATE model_probes SET mail_first_at = CASE WHEN mail_first_at = 0 THEN ? ELSE mail_first_at END,
      mail_next_at = ? ${restrict} AND mail_next_at <= ?`).bind(at, at + MAIL_RETRY_SEC, ...key, at).run();
  if (claim.meta.changes !== 1) return;
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`, 'Content-Type': 'application/json',
        'Idempotency-Key': `model-probe/${row.incident_id}` },
      body: row.mail_payload,
    });
    void response.body?.cancel().catch(() => {});
    if (!response.ok) return; // same body/idempotency key on retry; never log provider response
  } catch { return; }
  await env.DB.prepare(`UPDATE model_probes SET mail_state = 'sent', mail_payload = NULL ${restrict}`).bind(...key).run();
}

export async function runModelProbeTick(env: Env, sample: FingerprintSampler, at = Math.floor(Date.now() / 1000)): Promise<void> {
  if (!modelProbeRuntimeReady(env)) return;
  const due = await env.DB.prepare(`SELECT p.* FROM model_probes p JOIN channels c ON c.id = p.channel_id
      WHERE p.enabled = 1 AND c.status = 1 AND p.next_run_at <= ?
      ORDER BY p.next_run_at, p.channel_id, p.model LIMIT ?`).bind(at, BATCH_SIZE).all<ProbeRow>();
  let context: Promise<[Awaited<ReturnType<typeof getOptions>>, Set<string>]> | undefined;
  const capability = () => context ??= Promise.all([getOptions(env), channelDeclaredDecisionOnly(env)]);
  const report = (phase: string, outcomes: PromiseSettledResult<unknown>[]) => {
    const failures = outcomes.filter((r) => r.status === 'rejected').length;
    if (failures) console.error(`[model-probe] ${phase} failed for ${failures} pair(s)`);
  };
  if (due.results?.length) {
    const [options, decisionOnly] = await capability();
    report('round', await Promise.allSettled(due.results.map((row) => runDueProbe(env, row, sample, at, options, decisionOnly))));
  }
  const pending = await env.DB.prepare(`SELECT p.* FROM model_probes p JOIN channels c ON c.id = p.channel_id
      WHERE p.enabled = 1 AND c.status = 1 AND p.mail_state = 'pending' AND p.mail_next_at <= ?
      ORDER BY p.mail_next_at, p.channel_id, p.model LIMIT ?`).bind(at, BATCH_SIZE).all<ProbeRow>();
  if (pending.results?.length) {
    const [options, decisionOnly] = await capability();
    report('mail', await Promise.allSettled(pending.results.map((row) => sendDueMail(env, row, at, options, decisionOnly))));
  }
}
