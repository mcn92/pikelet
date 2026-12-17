// usage: node scripts/stage-package-docs.mjs <package-dir-name> [--clean]
// npm prepack/postpack helper: copies the repository's CHANGELOG.md,
// FORMAT.md, LICENSE, NOTICE and README.md into packages/<name>/ so the
// published tarball carries them without the repo keeping duplicate copies;
// --clean removes them again. Relative links in the Markdown files are
// rewritten to GitHub URLs at the release tag (v<version>), because on
// npmjs.com a relative link resolves against the package's directory, where
// the targets do not exist.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [name, flag] = process.argv.slice(2);
if (!name) {
  console.error('usage: node scripts/stage-package-docs.mjs <package-dir-name> [--clean]');
  process.exit(2);
}
const target = path.join(ROOT, 'packages', name);
if (!fs.existsSync(path.join(target, 'package.json'))) {
  console.error(`no package at ${target}`);
  process.exit(2);
}
const { version } = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
const REPO = 'https://github.com/mcn92/pikelet';

// `](relative)` and `](relative#anchor)` -> the file or folder on GitHub at
// tag v<version>. Absolute URLs, mailto: and in-page anchors are left alone.
function absoluteLinks(markdown, ref) {
  return markdown.replace(/\]\((?![a-z][a-z0-9+.-]*:|#|\/)([^)\s]+)\)/gi, (whole, link) => {
    const [file, anchor] = link.split('#');
    const resolved = path.posix.normalize(file);
    if (resolved.startsWith('..')) throw new Error(`link ${link} leaves the repository`);
    const kind = fs.existsSync(path.join(ROOT, resolved)) && fs.statSync(path.join(ROOT, resolved)).isDirectory() ? 'tree' : 'blob';
    return `](${REPO}/${kind}/v${ref}/${resolved.replace(/\/$/, '')}${anchor !== undefined ? `#${anchor}` : ''})`;
  });
}

const FILES = ['API.md', 'CHANGELOG.md', 'FORMAT.md', 'LICENSE', 'NOTICE', 'README.md'];
for (const file of FILES) {
  const dest = path.join(target, file);
  if (flag === '--clean') {
    fs.rmSync(dest, { force: true });
  } else {
    const source = path.join(ROOT, file);
    if (file.endsWith('.md')) fs.writeFileSync(dest, absoluteLinks(fs.readFileSync(source, 'utf8'), version));
    else fs.copyFileSync(source, dest);
  }
}
console.error(`${flag === '--clean' ? 'removed' : 'staged'} ${FILES.join(', ')} ${flag === '--clean' ? 'from' : 'into'} packages/${name}/`);
