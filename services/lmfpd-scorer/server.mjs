import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { generateChallenges } from 'lmfpd-sdk';
import { loadPinnedDetector } from './detector.mjs';

// Bound both on wire and after JSON parsing. No data from a request can configure a
// detector, invoke the SDK's live detect/requestSample APIs, or select a remote endpoint.
const MAX_BODY = 640 * 1024;  // 3 × 32 KiB text, including JSON escaping
const MAX_TEXT = 32 * 1024;
const BODY_TIMEOUT = 5_000;
const MAX_ACTIVE = 8;
const sha = value => createHash('sha256').update(value).digest();
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));

function validOutputs(value) {
  if (!onlyKeys(value, ['outputs']) || !Array.isArray(value.outputs) || value.outputs.length !== 3) return false;
  const counts = new Set();
  for (const output of value.outputs) {
    if (!onlyKeys(output, ['text', 'expected_count']) || !Number.isInteger(output.expected_count)
        || output.expected_count < 292 || output.expected_count > 332 || counts.has(output.expected_count)
        || typeof output.text !== 'string' || Buffer.byteLength(output.text) > MAX_TEXT || !/[0-9]/.test(output.text)
        || !/^[0-9\s,;.\-+\[\](){}、，；。：:]+$/u.test(output.text)) return false;
    counts.add(output.expected_count);
  }
  return true;
}

class Rejected extends Error {
  constructor(status) { super('Rejected scorer request'); this.status = status; }
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const complete = (error, value) => {
      clearTimeout(timer);
      req.off('data', data);
      req.off('end', end);
      req.off('error', failed);
      req.off('aborted', failed);
      if (error) { req.pause(); reject(error); }
      else resolve(value);
    };
    const data = chunk => {
      size += chunk.length;
      if (size > limit) return complete(new Rejected(413));
      chunks.push(chunk);
    };
    const end = () => {
      try {
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
        complete(null, value);
      } catch { complete(new Rejected(400)); }
    };
    const failed = () => complete(new Rejected(400));
    const timer = setTimeout(() => complete(new Rejected(408)), BODY_TIMEOUT);
    req.on('data', data);
    req.once('end', end);
    req.once('error', failed);
    req.once('aborted', failed);
  });
}

function json(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    // An early rejection does not drain unknown or unbounded request bodies.
    ...(status >= 400 ? { Connection: 'close' } : {}),
  });
  res.end(body);
}
const error = (res, status) => json(res, status, { error: 'scorer request rejected' });

/** Exported construction seam for local tests; production starts only after bank verification. */
export function createScorerServer({ token, detector, bankVersion }) {
  if (typeof token !== 'string' || !/^[!-~]{1,512}$/.test(token)) throw new Error('Invalid scorer token');
  const expected = sha(`Bearer ${token}`);
  let active = 0;
  const handler = async (req, res) => {
    // A peer may close/reset its socket after an early rejected or timed-out body. Keep
    // error listeners even after readJson removes its per-request listeners.
    req.on('error', () => {});
    res.on('error', () => {});
    // Never print raw input, tokens, errors, URLs, or output. A missing/incorrect token fails closed.
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !timingSafeEqual(sha(auth), expected)) return error(res, 401);
    if (req.url !== '/challenges' && req.url !== '/score') return error(res, 404);
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return error(res, 405); }
    if (typeof req.headers['content-type'] !== 'string' || !/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'])
        || req.headers['content-encoding']) return error(res, 415);
    const limit = req.url === '/challenges' ? 1024 : MAX_BODY;
    if (Number(req.headers['content-length'] ?? 0) > limit) return error(res, 413);
    if (active >= MAX_ACTIVE) return error(res, 503);
    active++;
    try {
      const body = await readJson(req, limit);
      if (req.url === '/challenges') {
        if (!onlyKeys(body, [])) return error(res, 400);
        return json(res, 200, { challenges: generateChallenges(3) });
      }
      if (!validOutputs(body)) return error(res, 400);
      const a = detector.analyze(body.outputs, { strict: true });
      // Keep the SDK calibration and exact model IDs; exclude its diagnostics, parsed samples,
      // evidence text and every field the Worker doesn't need for the comparison.
      return json(res, 200, {
        decision: a.decision, probability_status: a.probability_status, prediction: a.prediction,
        results: a.results.map(({ model, probability }) => ({ model, probability })),
        model_version: a.model_version.base_sha256, bank_version: bankVersion,
      });
    } catch (err) { return error(res, err instanceof Rejected ? err.status : 503); }
    finally { active--; }
  };
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000, keepAliveTimeout: 3000, maxHeaderSize: 8192 }, handler);
  server.maxConnections = 32;
  server.maxRequestsPerSocket = 16;
  server.setTimeout(10_000, socket => socket.destroy());
  server.on('checkContinue', (_req, res) => error(res, 417));
  return server;
}

async function main() {
  const token = process.env.LMFPD_SCORER_TOKEN;
  if (typeof token !== 'string' || !/^[!-~]{1,512}$/.test(token)) throw new Error('Invalid scorer token');
  const host = process.env.LMFPD_SCORER_HOST || '127.0.0.1';
  const port = Number(process.env.LMFPD_SCORER_PORT || '8789');
  if (!['127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid scorer bind address');
  const { detector, bankVersion } = await loadPinnedDetector();
  const server = createScorerServer({ token, detector, bankVersion });
  server.on('error', () => {
    console.error('lmfpd-scorer listener failed');
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.info('lmfpd-scorer ready'));
  const stop = () => server.closeAllConnections();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => { server.close(); stop(); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('lmfpd-scorer startup failed; verify token and detector configuration');
    process.exitCode = 1;
  });
}
