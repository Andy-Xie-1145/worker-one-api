import { getPlatformProxy } from 'wrangler';
import { readFile, writeFile } from 'node:fs/promises';
import { check } from './fixture.mjs';

// This client is local only. Wrangler's remote bindings proxy handles the private
// service connection. Never deploy the proxy config or expose a listener.
const { account_id, compatibility_date, name } = JSON.parse(await readFile('dist/wrangler.jsonc', 'utf8'));
await writeFile('dist/smoke.jsonc', JSON.stringify({
  name: 'local-scorer-check', account_id, compatibility_date, workers_dev: false, preview_urls: false,
  services: [{ binding: 'SCORER', service: name, remote: true }],
}));
const proxy = await getPlatformProxy({ configPath: 'dist/smoke.jsonc', remoteBindings: true, persist: false });
try { await check(async req => proxy.env.SCORER.fetch(req.url, {
  method: req.method, headers: Object.fromEntries(req.headers), body: await req.text(),
})); }
finally { await proxy.dispose(); }
