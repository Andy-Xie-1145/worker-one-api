import { createHash } from 'node:crypto';
import { readFile, stat, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decompress } from 'fzstd';
import { loadDetector } from 'lmfpd-sdk';

// Official lmfpd-data@0.0.1797796594110, 84 models; both bank and detector bytes are pinned.
const BANK_SHA = '41e0a98d7ec30ac24d2d9a37f82f14826a63100cdce81d387f183ac638c0f65f';
const DETECTOR_SHA = 'fcb574e118f6ed1a5d60594284125d9fa9c69ff1dc286b7b94fd7bf162646fd2';
const COMPRESSED_SHA = '9a2a6b9295aafc9d7ed07b3889ef5d0b61a63cdc6541f37da0235a8a4c27b095';
const packageDir = fileURLToPath(new URL('./node_modules/lmfpd-data/', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function readBounded(path, max) {
  const info = await stat(path);
  if (!info.isFile() || info.size > max) throw new Error('Invalid detector artifact size');
  const bytes = await readFile(path);
  if (bytes.length > max) throw new Error('Invalid detector artifact size');
  return bytes;
}

/** No runtime network access, even on cold start. The only alternative is a trusted local file pair. */
export async function loadArtifacts(env = process.env) {
  let bank, binary;
  const custom = env.LMFPD_DETECTOR_DIR;
  const bankSha = env.LMFPD_BANK_SHA256 || BANK_SHA;
  const detectorSha = env.LMFPD_DETECTOR_SHA256 || DETECTOR_SHA;
  if (!/^[a-f0-9]{64}$/.test(bankSha) || !/^[a-f0-9]{64}$/.test(detectorSha)
      || (!custom && (env.LMFPD_BANK_SHA256 || env.LMFPD_DETECTOR_SHA256))) throw new Error('Invalid detector configuration');
  if (custom) {
    // Local, operator-provisioned directory; never a URL received over HTTP. Both digests must
    // be supplied explicitly when opting into a newer bank/detector pair.
    if (/^[a-z]+:\/\//i.test(custom) || (!!env.LMFPD_BANK_SHA256 !== !!env.LMFPD_DETECTOR_SHA256)) throw new Error('Invalid detector source');
    bank = await readBounded(join(resolve(custom), 'unified_bank.json'), 4 * 1024 * 1024);
    binary = await readBounded(join(resolve(custom), 'shared_detector.bin'), 64 * 1024 * 1024);
  } else {
    bank = await readBounded(join(packageDir, 'bundle.json'), 64 * 1024);
    if (sha256(bank) !== BANK_SHA) throw new Error('Reference bank checksum mismatch');
    const manifest = JSON.parse(bank);
    const names = manifest.files['shared_detector.bin'].parts;
    if (manifest.schema !== 'lmfpd-data-v1' || manifest.detector_schema !== 'shared-detector-v2'
        || names.length !== 2 || !names.every((name, i) => name === `shared_detector.bin.9a2a6b9295aafc9d.${i}.zst`)) throw new Error('Invalid pinned bundle');
    const compressed = Buffer.concat(await Promise.all(names.map(name => readBounded(join(packageDir, 'chunks', name), 4 * 1024 * 1024))));
    if (sha256(compressed) !== COMPRESSED_SHA) throw new Error('Detector bundle checksum mismatch');
    binary = decompress(compressed);
  }
  if (sha256(bank) !== bankSha || sha256(binary) !== detectorSha) throw new Error('Detector checksum mismatch');
  return { bank, binary, bankSha, detectorSha };
}

export async function loadPinnedDetector(env = process.env) {
  const { bank, binary, bankSha, detectorSha } = await loadArtifacts(env);
  // SDK local source mode reads the same manifest/binary pair without network or background
  // refresh. A private snapshot ensures the verified bytes are what the SDK actually opens.
  const staging = await mkdtemp(join(tmpdir(), 'lmfpd-detector-'));
  try {
    await writeFile(join(staging, 'unified_bank.json'), bank, { mode: 0o600 });
    await writeFile(join(staging, 'shared_detector.bin'), binary, { mode: 0o600 });
    const detector = await loadDetector({ source: staging });
    // Bind any persisted evidence to both exact artifacts, including calibration changes
    // that might preserve the official built_at and embedded base model version.
    return { detector, bankVersion: `${detector.builtAt}@${bankSha}:${detectorSha}` };
  } finally { await rm(staging, { recursive: true, force: true }); }
}
