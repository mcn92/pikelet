// Inputs a crawled site or a source tree can contain that must neither drop
// content nor stop or stall a compile: code inside MDX, prose that starts
// like an ESM statement, invalid numeric character references, and robots.txt
// rules built to backtrack. Also the passage tokenizer's handling of format
// characters inside a word.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, section } from './harness.mjs';
import { extractMarkdown, extractHtml, parseRobots } from '../../packages/pikelet/src/ingest.mjs';
import { createWordPiece } from '../../packages/pikelet-wasm/complete/wordpiece.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

section('markdown: MDX machinery is stripped only outside code, and only when it is machinery');
{
  const text = extractMarkdown([
    "import Tabs from '@theme/Tabs';",
    "import './styles.css'",
    'export const meta = { a: 1 };',
    '',
    '# Title',
    '',
    'export controls apply to this product.',
    'import duties are charged at the border.',
    '',
    '```python',
    'import os',
    'export PATH=/bin',
    'xs: Vec<T> = []',
    '```',
    '',
    'Inline `Vec<T>` and prose Vec<T> both stay.',
    '',
    '<Tabs groupId="os">',
    'Inside the tab.',
    '</Tabs>',
  ].join('\n')).text;
  check('import and export lines inside a fenced block are kept', /import os/.test(text) && /export PATH=\/bin/.test(text), text);
  check('Vec<T> is kept in a fenced block, an inline code span and prose', (text.match(/Vec<T>/g) || []).length === 3, text);
  check('prose lines that start with "export" or "import" are kept',
    /export controls apply/.test(text) && /import duties are charged/.test(text), text);
  check('MDX imports, exports and component tags are still removed',
    !/@theme|styles\.css|const meta|<Tabs|<\/Tabs/.test(text) && /Inside the tab/.test(text), text);
}

section('html: an invalid numeric character reference decodes to U+FFFD');
{
  let out;
  try {
    out = extractHtml('<p>a &#x110000; b &#99999999999; c &#xD800; d &#0; e &#x41;&#66;</p>').text;
  } catch (error) {
    out = `threw ${error.name}`;
  }
  check('out-of-range, surrogate and NUL references become U+FFFD; valid ones decode',
    out === 'a � b � c � d � e AB', JSON.stringify(out));
}

section('robots.txt: wildcard rules match in bounded time');
{
  const robots = parseRobots([
    'User-agent: *',
    `Disallow: /${'*a'.repeat(12)}*b`,
    'Disallow: /private',
    'Allow: /private/ok$',
    'Disallow: /*.pdf$',
  ].join('\n'));
  const started = Date.now();
  const allowed = robots.allows(`https://site.test/${'a'.repeat(300)}`);
  const ms = Date.now() - started;
  check('a many-wildcard rule against a 300-character path returns at once', allowed === true && ms < 200, `${ms} ms`);
  check('the same rule still matches a path it covers', robots.allows(`https://site.test/${'a'.repeat(20)}b`) === false);
  check('a plain rule matches as a prefix', robots.allows('https://site.test/private/x') === false);
  check('$ anchors the end',
    robots.allows('https://site.test/private/ok') === true && robots.allows('https://site.test/private/ok2') === false);
  check('*.pdf$ matches the end only',
    robots.allows('https://site.test/a/b.pdf') === false && robots.allows('https://site.test/a/b.pdf?x=1') === true);
}

section('tokenizer: format characters inside a word are removed, as BERT\'s clean_text does');
{
  const wp = createWordPiece(fs.readFileSync(path.join(ROOT, 'packages/pikelet/src/inline-encoder/vocab.txt'), 'utf8'));
  const plain = JSON.stringify(wp.encode('information'));
  check('a soft hyphen inside a word does not make it [UNK]', JSON.stringify(wp.encode('infor­mation')) === plain);
  check('a zero-width space inside a word does not make it [UNK]', JSON.stringify(wp.encode('infor​mation')) === plain);
  check('tab and newline still separate words', JSON.stringify(wp.encode('a\tb\nc')) === JSON.stringify(wp.encode('a b c')));
  // HF BertNormalizer keeps unassigned code points (the word becomes [UNK])
  // and does not know format characters newer than its tables; the clean set
  // is fixed, so neither depends on the runtime's Unicode version.
  const UNK = 100;
  check('an unassigned code point is kept, as HF keeps it', wp.encode('a͸b').includes(UNK));
  check('a format character newer than HF\'s tables (U+0890) is kept', wp.encode('a࢐b').includes(UNK));
}
