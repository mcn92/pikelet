// What ingest drops, it names: a document under MIN_CHUNK_TOKENS is skipped
// whole, and compile and append log which ones (describeDroppedDocs), so a
// short page never goes missing from a pack without a word. The
// golden-question checks live here too: an author's question that
// names no record, or a questions file that does not exist, is reported
// rather than dropped silently.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check, section } from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = (name) => pathToFileURL(path.resolve(here, '..', '..', 'packages', 'pikelet', 'src', name)).href;
const { chunkDocs, describeDroppedDocs, MIN_CHUNK_TOKENS } = await import(src('ingest.mjs'));
const { goldenQuestionUnmatched, loadGoldenQueries, pickGoldenQueries, MAX_GOLDENS } = await import(src('goldens.mjs'));

section('ingest: short documents are named');
{
  const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  const docs = [
    { id: 0, title: 'Long', sourcePath: 'long.md', text: words(MIN_CHUNK_TOKENS + 10) },
    { id: 1, title: 'Short', sourcePath: 'short.md', text: words(3) },
  ];
  const chunked = chunkDocs(docs, { targetTokens: 256, overlapPercent: 0 });
  check('the long document is kept and the short one dropped',
    chunked.length === 1 && chunked.dropped.length === 1 && chunked.dropped[0].sourcePath === 'short.md');
  check('the dropped document is named with its token count', describeDroppedDocs(chunked.dropped) === 'short.md (3 tokens)',
    describeDroppedDocs(chunked.dropped));
  check('nothing dropped describes as empty', describeDroppedDocs([]) === '' && describeDroppedDocs(undefined) === '');
  const many = Array.from({ length: 11 }, (_, i) => ({ sourcePath: `d${i}.md`, tokens: i }));
  check('a long list names the first eight and counts the rest',
    describeDroppedDocs(many).endsWith('d7.md (7 tokens), and 3 more') && !describeDroppedDocs(many).includes('d8.md'),
    describeDroppedDocs(many));
}

section('golden queries: questions that name no record are reported');
{
  const chunks = [{ title: 'How a .pikelet query runs' }, { title: 'Snapshot restore' }];
  check('a title that matches a record passes', goldenQuestionUnmatched({ sourceTitle: 'Snapshot restore' }, chunks) === null);
  check('an id inside the corpus passes', goldenQuestionUnmatched({ sourceId: 1 }, chunks) === null);
  const formatted = goldenQuestionUnmatched({ sourceTitle: 'How a `.pikelet` query runs' }, chunks);
  check('a title written with Markdown formatting is named, with the stripped title suggested',
    /no record is titled/.test(formatted || '') && formatted.includes('did you mean "How a .pikelet query runs"'), formatted);
  const missing = goldenQuestionUnmatched({ sourceTitle: 'Nothing like it' }, chunks);
  check('an unknown title is named without a suggestion', /no record is titled "Nothing like it"$/.test(missing || ''), missing);
  check('an out-of-range id is named', /expectId 7 is not a record id \(0-1\)/.test(goldenQuestionUnmatched({ sourceId: 7 }, chunks) || ''));

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pikelet-goldq-'));
  try {
    let err = null;
    try {
      await loadGoldenQueries({ runtime: { goldenQueries: 'nope.jsonl' } }, dir, () => {});
    } catch (e) { err = e; }
    check('a questions file that does not exist is an error naming it, not an empty list',
      /golden queries file not found: .*nope\.jsonl/.test(err?.message || ''), err?.message);
    await fs.writeFile(path.join(dir, 'q.jsonl'), `${JSON.stringify({ text: 'how do restores work', expectTitle: 'Snapshot restore' })}\n`);
    const loaded = await loadGoldenQueries({ runtime: { goldenQueries: 'q.jsonl' } }, dir, () => {});
    check('an existing questions file loads', loaded.length === 1 && loaded[0].sourceTitle === 'Snapshot restore');
    const messages = [];
    const log = (m) => messages.push(m);
    await fs.writeFile(path.join(dir, 'bad.jsonl'), 'not json\n{"text": "no expectation"}\n{"expectId": 1}\n');
    check('a line that is not a question is named, not dropped silently',
      (await loadGoldenQueries({ runtime: { goldenQueries: 'bad.jsonl' } }, dir, log)).length === 0 && messages.length === 3, JSON.stringify(messages));

    // The pack here answers every question with record 1.
    const pick = async (rows) => {
      messages.length = 0;
      await fs.writeFile(path.join(dir, 'own.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
      return pickGoldenQueries({ chunks: chunks.map((c) => ({ ...c, text: '' })), config: { runtime: { goldenQueries: 'own.jsonl' } },
        projectDir: dir, log, query: async () => [{ id: 1, title: 'Snapshot restore' }] });
    };
    const picked = await pick([{ text: 'misses', expectId: 0 }, { text: 'gone page', expectTitle: 'Deleted' },
      { text: 'passes', expectId: 1 }, { text: 'stale id', expectId: 9 }]);
    check('the author\'s failing questions are embedded in order and warned about',
      JSON.stringify(picked.goldens.slice(0, 3).map((g) => g.text)) === '["misses","gone page","passes"]' && picked.authoredFailed === 2
      && /"misses" fails: its source is not in the top 10/.test(messages[0]) && /"gone page" fails: no record is titled/.test(messages[1]),
      JSON.stringify([picked, messages]));
    check('an id outside the corpus is left out by name: a later layer could give it to another record',
      !picked.goldens.some((g) => g.text === 'stale id') && /"stale id" is not embedded: expectId 9/.test(messages[2]), messages[2]);
    const many = await pick(Array.from({ length: MAX_GOLDENS + 2 }, (_, i) => ({ text: `q${i}`, expectId: 0 })));
    check('questions past the cap are named', many.goldens.length === MAX_GOLDENS && messages.filter((m) => /at most 24/.test(m)).length === 2);
    check('no questions file configured is still an empty list', (await loadGoldenQueries({}, dir, () => {})).length === 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
