import { spawnSync } from 'node:child_process';
import { loadArtifacts } from './detector.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { binary, detectorSha } = await loadArtifacts({});
if (!Buffer.from(binary).equals(await readFile('dist/detector.bin'))) throw new Error('Invalid staged artifact');
const wrangler = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const { status, error } = spawnSync(process.execPath, [wrangler, 'kv', 'key', 'put', `lmfpd:v2:${detectorSha}`,
  '--binding', 'CACHE', '--path', 'dist/detector.bin', '--config', 'dist/wrangler.jsonc', '--remote'], { stdio: 'inherit' });
if (error) throw error;
process.exitCode = status ?? 1;
