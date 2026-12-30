import type { ChannelRow, Env } from '../types';
import { channelDeclaredDecisionOnly } from './capability';
import { csv } from './channel';
import { modelProbeTargetSignature, parseModelProbeConfig, supportsModelProbe } from './model-probe-config';
import { mailRecipient, mailSenderIssues, webhookIssues } from './model-probe-runtime';
import { getOptions } from './options';

interface Notice {
  channel_id: number;
  model: string;
  transport: 'email' | 'webhook';
  phase: 'suspected' | 'recovered';
  incident_id: string;
  checked_at: number;
  reason: string | null;
  primary_probability: number | null;
  payload: string | null;
  target_signature: string;
  config_json: string;
}

// Bound retries within Resend's 24h idempotency window. Never serialize the
// channel, access keys, endpoint URLs, sampled answers or provider responses.
const WINDOW = 23 * 3600;
const RETRY = 300;
const match = `WHERE channel_id = ? AND model = ? AND transport = ? AND incident_id = ? AND phase = ? AND sent = 0`;

async function signature(secret: string, timestamp: string, body: string) {
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', key, utf8.encode(`${timestamp}.${body}`));
  return 'sha256=' + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

function payload(env: Env, row: Notice, expected: string, recipient: string | null) {
  if (row.transport === 'email') return JSON.stringify({
    from: env.MODEL_PROBE_MAIL_FROM!.trim(), to: [recipient],
    subject: `[One API] 模型指纹已恢复 · 渠道 #${row.channel_id}`,
    text: [`渠道：#${row.channel_id}`, `被测模型：${row.model}`, `首要预期模型：${expected}`,
      `检测时间：${new Date(row.checked_at * 1000).toISOString()}`, `事件：${row.incident_id}`,
      '本次检测已通过配置的模型指纹规则。该结果不是模型身份的证明。'].join('\n'),
  });
  return JSON.stringify({ event: `model_probe.${row.phase}`, incident_id: row.incident_id,
    channel_id: row.channel_id, model: row.model, checked_at: row.checked_at, expected_model: expected,
    primary_probability: row.primary_probability ?? undefined, reason: row.reason ?? undefined });
}

async function dispatch(env: Env, row: Notice, at: number, options: Awaited<ReturnType<typeof getOptions>>, decisions: Set<string>) {
  const key = [row.channel_id, row.model, row.transport, row.incident_id, row.phase] as const;
  const forget = () => env.DB.prepare(`DELETE FROM probe_notifications ${match}`).bind(...key).run();
  const channel = await env.DB.prepare('SELECT * FROM channels WHERE id = ? AND status = 1').bind(row.channel_id).first<ChannelRow>();
  const parsed = parseModelProbeConfig(JSON.parse(row.config_json));
  if (!parsed.ok || !parsed.config.enabled || !parsed.config.actions.includes(row.transport) || !channel ||
      !csv(channel.models).includes(row.model) || !supportsModelProbe(channel, row.model, options, decisions) ||
      await modelProbeTargetSignature(channel, row.model) !== row.target_signature) {
    await forget();
    return;
  }
  // Freeze the first request body so retries keep the exact same bytes and key.
  const recipient = row.transport === 'email' ? mailRecipient(env, parsed.config.mail_to) : null;
  if (row.transport === 'email' && !row.payload && !recipient) { await forget(); return; }
  const body = row.payload ?? payload(env, row, parsed.config.expected_model, recipient);
  const claim = await env.DB.prepare(`UPDATE probe_notifications SET next_at = ?, payload = ? ${match} AND next_at <= ?`)
    .bind(at + RETRY, body, ...key, at).run();
  if (claim.meta.changes !== 1) return;
  const headers = new Headers({'Content-Type': 'application/json', 'Idempotency-Key': `model-probe/${row.incident_id}/${row.phase}`});
  const webhook = row.transport === 'webhook';
  if (webhook) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    headers.set('X-OneAPI-Timestamp', timestamp);
    headers.set('X-OneAPI-Signature', await signature(env.MODEL_PROBE_WEBHOOK_SECRET!.trim(), timestamp, body));
  } else headers.set('Authorization', `Bearer ${env.RESEND_API_KEY!.trim()}`);
  try {
    const response = await fetch(webhook ? env.MODEL_PROBE_WEBHOOK_URL!.trim() : 'https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers, body,
    });
    void response.body?.cancel().catch(() => {});
    if (!response.ok) return;
  } catch { return; }
  if (row.phase === 'recovered') await forget();
  else await env.DB.prepare(`UPDATE probe_notifications SET sent = 1, payload = NULL ${match}`).bind(...key).run();
}

export async function sendProbeNotifications(env: Env, at: number): Promise<void> {
  if (env.MODEL_PROBE_ENABLED !== '1' || env.MAINTENANCE === 'on') return;
  let context: Promise<[Awaited<ReturnType<typeof getOptions>>, Set<string>]> | undefined;
  for (const transport of ['webhook', 'email'] as const) {
    if ((transport === 'email' ? mailSenderIssues(env) : webhookIssues(env)).length) continue;
    const due = await env.DB.prepare(`SELECT n.*, p.target_signature, p.config_json FROM probe_notifications n
      JOIN model_probes p ON n.channel_id = p.channel_id AND n.model = p.model
      WHERE n.sent = 0 AND n.transport = ? AND n.next_at <= ? AND p.enabled = 1
      ORDER BY n.next_at, n.channel_id, n.model LIMIT 2`).bind(transport, at).all<Notice>();
    if (!due.results?.length) continue;
    const [options, decisions] = await (context ??= Promise.all([getOptions(env), channelDeclaredDecisionOnly(env)]));
    await Promise.allSettled(due.results.map(async row => {
      if (at - row.checked_at >= WINDOW) {
        await env.DB.prepare(`DELETE FROM probe_notifications ${match}`).bind(row.channel_id, row.model, row.transport, row.incident_id, row.phase).run();
        return;
      }
      await dispatch(env, row, at, options, decisions);
    }));
  }
}
