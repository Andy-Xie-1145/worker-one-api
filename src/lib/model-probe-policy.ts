import { MODEL_PROBE_MODEL_NAME_LIMIT, type ProbeConfig } from './model-probe-config';

import type { FingerprintAnalysis } from './model-probe-sample';
export interface ProbeResult {
  status: 'pass' | 'suspected' | 'inconclusive';
  reason: string;
  checked_at: number;
  prediction?: string;
  primary_probability?: number;
  concentration_count?: number;
  candidates?: Array<{model: string; probability: number}>;
  bank_version?: string;
  model_version?: string;
}

const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MODEL_PROBE_MODEL_NAME_LIMIT && !/[\u0000-\u001f\u007f]/.test(value);
const TOTAL_EPSILON = 1e-8;

/** Compare exact decimal representations only near a floating-point accumulation boundary. */
function prefixExceeds(sum: number, candidates: Array<{probability: number}>, count: number, threshold: number): boolean {
  if (Math.abs(sum - threshold) > 1e-12) return sum > threshold;
  const asDecimal = (n: number) => {
    const [mantissa, exponent] = String(n).split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    return [BigInt(whole + fraction), fraction.length - Number(exponent ?? 0)] as const;
  };
  const values = [asDecimal(threshold), ...candidates.slice(0, count).map(({probability}) => asDecimal(probability))];
  const scale = values.reduce((max, [,places]) => Math.max(max, places), 0);
  const [limit, ...terms] = values.map(([digits, places]) => digits * 10n ** BigInt(scale - places));
  return terms.reduce((total, term) => total + term, 0n) > limit;
}

export function evaluateModelProbe(rules: ProbeConfig, analysis: FingerprintAnalysis | null, checked_at: number): ProbeResult {
  const result = (status: ProbeResult['status'], reason: string, evidence: Partial<ProbeResult> = {}): ProbeResult => ({ ...evidence, status, reason, checked_at });
  if (!analysis) return result('inconclusive', 'sampling_or_scoring_failed');
  if (analysis.decision !== 'scored' || analysis.probability_status !== 'reference_calibrated') return result('inconclusive', 'missing_calibrated_probabilities');
  const rows = analysis.results;
  if (!Array.isArray(rows) || !rows.length || rows.length > 4096) return result('inconclusive', 'invalid_distribution');
  const candidates: Array<{model: string; probability: number}> = [];
  const seen = new Set<string>();
  let sum = 0;
  for (const row of rows) {
    if (!validId(row?.model) || seen.has(row.model) || typeof row.probability !== 'number' ||
        !Number.isFinite(row.probability) || row.probability < 0 || row.probability > 1) return result('inconclusive', 'invalid_distribution');
    seen.add(row.model);
    sum += row.probability;
    candidates.push({model: row.model, probability: row.probability});
  }
  candidates.sort((a, b) => b.probability - a.probability);
  const [top, second] = candidates;
  if (Math.abs(sum - 1) > TOTAL_EPSILON || analysis.prediction !== top.model && top.probability !== second?.probability) return result('inconclusive', 'invalid_distribution');
  if (second && top.probability === second.probability) return result('inconclusive', 'tie_for_first');
  const primary = candidates.find((row) => row.model === rules.expected_model);
  const evidence = {
    prediction: top.model, primary_probability: primary?.probability,
    candidates: candidates.slice(0, 10),
    ...(validId(analysis.bank_version) ? {bank_version: analysis.bank_version} : {}),
    ...(validId(analysis.model_version) ? {model_version: analysis.model_version} : {}),
  };
  if (!primary) return result('inconclusive', 'expected_model_absent', evidence);
  if (top.model === primary.model) {
    return rules.direct_min !== null && primary.probability > rules.direct_min
      ? result('pass', 'primary_pass', evidence) : result('suspected', 'primary_below_direct_threshold', evidence);
  }
  if (!rules.fallback_models.includes(top.model)) return result('suspected', 'unexpected_top_model', evidence);

  const { fallback_min, concentration_min, concentration_max_models } = rules;
  if (fallback_min === null || concentration_min === null || concentration_max_models === null) {
    return result('inconclusive', 'missing_fallback_thresholds', evidence);
  }
  let accumulated = 0;
  let count = 0;
  let exceeds = false;
  for (; count < candidates.length; count++) {
    accumulated += candidates[count].probability;
    if (prefixExceeds(accumulated, candidates, count + 1, concentration_min)) {
      exceeds = true;
      const boundary = candidates[count].probability;
      do { count++; } while (count < candidates.length && candidates[count].probability === boundary);
      break;
    }
  }
  const withCount = { ...evidence, concentration_count: count };
  if (primary.probability <= fallback_min) return result('suspected', 'primary_below_fallback_threshold', withCount);
  if (!exceeds || count >= concentration_max_models) return result('suspected', 'too_diffuse', withCount);
  const concentrated = candidates.slice(0, count);
  if (!concentrated.includes(primary)) return result('suspected', 'primary_outside_concentration', withCount);
  if (concentrated.some(({model}) => model !== primary.model && !rules.fallback_models.includes(model))) {
    return result('suspected', 'unapproved_concentration_member', withCount);
  }
  return result('pass', 'fallback_pass', withCount);
}
