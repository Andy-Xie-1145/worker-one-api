import { analyze, decode, digest, generateChallenges, key, version } from './dist/sdk.mjs';
import { MAX_BODY, MAX_ACTIVE, onlyKeys, validOutputs, project } from './contract.mjs';

// Only store completed data. A pending KV operation belongs to its own request
// context, so concurrent cold-start requests fail transiently rather than sharing I/O.
let detector, loading = false, active = 0;
async function getDetector(cache) {
  if (detector) return detector;
  if (loading) throw new Error('Detector busy');
  loading = true;
  try {
    const bytes = await cache.get(key, { type: 'arrayBuffer', cacheTtl: 86400 });
    if (!bytes || bytes.byteLength !== 12459328) throw new Error('Detector unavailable');
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== digest) throw new Error('Invalid detector');
    detector = decode(new Uint8Array(bytes));
    return detector;
  } finally { loading = false; }
}

const reply = (status, body = { error: 'scorer request rejected' }) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin !== 'https://scorer.internal' || url.search || !['/score', '/challenges'].includes(url.pathname)) return reply(404);
    if (request.method !== 'POST') return reply(405);
    if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') ?? '') || request.headers.has('content-encoding')) return reply(415);
    const challenges = url.pathname === '/challenges';
    const limit = challenges ? 1024 : MAX_BODY;
    if (Number(request.headers.get('content-length')) > limit) return reply(413);
    if (active >= MAX_ACTIVE) return reply(503);
    active++;
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let size = 0, text = '', body;
      try {
        for await (const chunk of request.body) {
          size += chunk.byteLength;
          if (size > limit) return reply(413);
          text += decoder.decode(chunk, { stream: true });
        }
        body = JSON.parse(text + decoder.decode());
      } catch { return reply(400); }
      if (challenges) return onlyKeys(body, []) ? reply(200, { challenges: generateChallenges(3) }) : reply(400);
      if (!validOutputs(body)) return reply(400);
      return reply(200, project(analyze(body.outputs, await getDetector(env.CACHE)), version));
    } catch { return reply(503); }
    finally { active--; }
  },
};
