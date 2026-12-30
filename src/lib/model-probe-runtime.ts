import type { Env } from '../types';
import { validateScorerUrl } from './model-probe-sample';
import { probeMailbox } from './model-probe-config';

export function probeIssues(env: Env): string[] {
  const issues: string[] = [];
  if (env.MODEL_PROBE_ENABLED !== '1') issues.push('全局开关未开启');
  if (env.MAINTENANCE === 'on') issues.push('维护模式');
  if (!env.LMFPD_SCORER) {
    if (validateScorerUrl(env.LMFPD_SCORER_URL)?.protocol !== 'https:') issues.push('评分服务 HTTPS 地址');
    if (!env.LMFPD_SCORER_TOKEN?.trim()) issues.push('评分服务令牌');
  }
  return issues;
}

export function webhookIssues(env: Env): string[] {
  const issues: string[] = [];
  try {
    const url = new URL(env.MODEL_PROBE_WEBHOOK_URL ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) issues.push('Webhook HTTPS 地址');
  } catch { issues.push('Webhook HTTPS 地址'); }
  if (!env.MODEL_PROBE_WEBHOOK_SECRET?.trim()) issues.push('Webhook 签名密钥');
  return issues;
}

export function mailSenderIssues(env: Env): string[] {
  const issues: string[] = [];
  if (!env.RESEND_API_KEY?.trim()) issues.push('Resend API Key');
  if (!env.MODEL_PROBE_MAIL_FROM?.trim() || /[\r\n]/.test(env.MODEL_PROBE_MAIL_FROM)) issues.push('发件地址');
  return issues;
}

export function mailRecipient(env: Env, override?: string): string | null {
  const value = override || env.MODEL_PROBE_MAIL_TO?.trim() || '';
  return probeMailbox(value) ? value : null;
}

export function mailIssues(env: Env): string[] {
  const issues = mailSenderIssues(env);
  if (!mailRecipient(env)) issues.push('收件地址');
  return issues;
}

export function modelProbeRuntimeReady(env: Env): boolean {
  return probeIssues(env).length === 0;
}
