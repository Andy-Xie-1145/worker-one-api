import type { Env } from '../types';
import { validateScorerUrl } from './model-probe-sample';

export function modelProbeRuntimeReady(env: Env): boolean {
  if (env.MAINTENANCE === 'on' || env.MODEL_PROBE_ENABLED !== '1' || !env.LMFPD_SCORER_TOKEN?.trim() ||
      !env.RESEND_API_KEY?.trim() || !env.MODEL_PROBE_MAIL_FROM?.trim() || !env.MODEL_PROBE_MAIL_TO?.trim()) return false;
  if (/[\r\n]/.test(env.MODEL_PROBE_MAIL_FROM) || !/^[^\s,@]+@[^\s,@]+$/.test(env.MODEL_PROBE_MAIL_TO.trim())) return false;
  return validateScorerUrl(env.LMFPD_SCORER_URL)?.protocol === 'https:';
}
