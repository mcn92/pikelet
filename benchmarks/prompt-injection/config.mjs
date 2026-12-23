// Where the harness finds pikelet: a pikelet source checkout, given by
// PIKELET_REPO, else the repo this folder is in (benchmarks/prompt-injection).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(process.env.PIKELET_REPO ?? path.join(root, '..', '..'));
if (!fs.existsSync(path.join(REPO, 'packages/pikelet/src/mcp.mjs'))) {
  console.error(`pikelet source not found at ${REPO}: set PIKELET_REPO to a pikelet checkout (see README.md)`);
  process.exit(2);
}
export const PIKELET = path.join(REPO, 'packages/pikelet/bin/pikelet.mjs');
export const fromRepo = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
