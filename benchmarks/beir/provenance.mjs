// What a scored run needs to be reproduced: the code revision, the exact
// inputs, the configuration, and the artifact it searched. Every query-*.mjs
// spreads provenance() into its run file and score.py copies it into
// results/, refusing a run that lacks it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' }).trim();

export const sha256Bytes = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * @param {object} args
 * @param {string[]} args.inputs  files the ranking depends on; each is hashed
 * @param {string|null} args.packHash  the .pikelet identity (E, H), the sketch
 *   artifact's sha256 (G), or null for a configuration that searches neither
 * @param {object} [args.settings]  resolved settings beyond config.json
 */
export async function provenance({ inputs, packHash, settings = {} }) {
  const hashes = {};
  for (const file of [...inputs].sort()) hashes[path.relative(HERE, file).split(path.sep).join('/')] = await sha256File(file);
  return {
    pikelet_commit: git('rev-parse', 'HEAD'),
    // True when tracked code differs from that commit, so the commit alone
    // does not reproduce the run. results/ is output, not code.
    pikelet_dirty: git('status', '--porcelain', '--untracked-files=no', '--',
      'packages', 'benchmarks/beir', ':(exclude)benchmarks/beir/results') !== '',
    config_snapshot: {
      file: JSON.parse(readFileSync(path.join(HERE, 'config.json'), 'utf8')),
      script: path.basename(process.argv[1]),
      args: process.argv.slice(2),
      ...settings,
    },
    pack_hash: packHash,
    input_sha256: hashes,
  };
}
