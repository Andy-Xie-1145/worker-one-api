const MAX_BODY = 640 * 1024;  // 3 × 32 KiB text, including JSON escaping
const MAX_TEXT = 32 * 1024;
const MAX_ACTIVE = 8;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));

function validOutputs(value) {
  if (!onlyKeys(value, ['outputs']) || !Array.isArray(value.outputs) || value.outputs.length !== 3) return false;
  const counts = new Set();
  for (const output of value.outputs) {
    if (!onlyKeys(output, ['text', 'expected_count']) || !Number.isInteger(output.expected_count)
        || output.expected_count < 292 || output.expected_count > 332 || counts.has(output.expected_count)
        || typeof output.text !== 'string' || new TextEncoder().encode(output.text).length > MAX_TEXT || !/[0-9]/.test(output.text)
        || !/^[0-9\s,;.\-+\[\](){}、，；。：:]+$/u.test(output.text)) return false;
    counts.add(output.expected_count);
  }
  return true;
}

function project(a, bankVersion) {
  return {
    decision: a.decision, probability_status: a.probability_status, prediction: a.prediction,
    results: a.results.map(({ model, probability }) => ({ model, probability })),
    model_version: a.model_version.base_sha256, bank_version: bankVersion,
  };
}

export { MAX_BODY, MAX_ACTIVE, onlyKeys, validOutputs, project };
