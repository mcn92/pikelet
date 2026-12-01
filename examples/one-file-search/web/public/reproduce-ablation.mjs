#!/usr/bin/env node
// Reproduces the ablation and mutation numbers from the README's "What
// happens if the answer is changed or removed from the file?" section.
// veyra.pikelet, veyra-ablated.pikelet, and veyra-chamber43.pikelet are
// byte-for-byte identical except for one source record ("The Tovash
// project is housed in Chamber 17."): veyra-ablated.pikelet has that
// record removed, veyra-chamber43.pikelet has it edited to say Chamber 43
// instead. Same question, same encoder, same code path — only the file's
// contents differ. (This reproduces the retrieval side only — the top
// passage and grounding.uncovered, the asked-for words no top passage
// contains. The paired LLM-session claims in docs/veyra-ablation.md were
// run separately and aren't scripted here.)
//
// Usage: node examples/one-file-search/web/public/reproduce-ablation.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPikeletFile } from 'pikelet-wasm/complete';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QUESTION = 'What chamber is the Tovash project housed in?';

if (!fs.existsSync(path.join(HERE, 'veyra.pikelet'))) {
    console.error(
        'Veyra demo packs not found. Fetch them first:\n\n  npm run demo:veyra\n'
    );
    process.exit(1);
}

async function run(label, file) {
    const search = await openPikeletFile(path.join(HERE, file));
    const out = await search.query(QUESTION, { k: 5 });
    const top = (out.results[0]?.preview || out.results[0]?.text || '').split('\n')[0];
    const uncovered = JSON.stringify(out.grounding?.uncovered ?? []);
    console.log(`${label}: uncovered ${uncovered.padEnd(22)} top passage: ${top.slice(0, 80)}`);
    await search.close();
}

await run('full pack     ', 'veyra.pikelet');
await run('ablated pack  ', 'veyra-ablated.pikelet');
await run('chamber43 pack', 'veyra-chamber43.pikelet');
