// `pikelet journal <init|list|review|remove|compact>`: the user's side of the
// journal (docs/agent-journal.md). Agents write through MCP; people create,
// read, review and fold journals here.

import { CliError } from './common.mjs';
import { printLine } from './terminal-text.mjs';
import {
  NOTE_KINDS, initJournal, compactJournal, openJournalChain, latestNotes,
  standingNotes, journalReview, reviewNotes, removeNote,
} from './journal.mjs';

const SUBCOMMANDS = ['init', 'list', 'review', 'remove', 'compact'];

// Strict, as append's --remove is: `12abc` or `1,2` must not name note 12 or 1.
function noteId(raw, what) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new CliError(`${what} takes one note id (a non-negative integer), got ${raw}`);
  }
  return Number(text);
}

// Characters a terminal shows as nothing or acts on: controls, and the
// invisible and direction-changing ones a note could hide text with. A model
// reads them, so the reviewer sees them, as their code points.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu;
const visible = (text) => String(text).replace(/\r\n/g, '\n')
  .replace(INVISIBLE, (c) => (c === '\n' || c === '\t' ? c : `\\u{${c.codePointAt(0).toString(16)}}`));

// Everything an agent will be served once the note is approved, uncut: the
// body, and the anchors and sources, which are the writer's text too. Every
// line after the first is indented, so a body cannot pass for another note.
function printForReview(r, status) {
  const n = r.note;
  const lines = [
    `by ${n.authoredBy?.client ?? 'unknown'}${n.authoredBy?.clientVersion ? ` ${n.authoredBy.clientVersion}` : ''}`,
    ...(n.tags?.length ? [`tags: ${n.tags.join(', ')}`] : []),
    ...(n.supersedes?.length ? [`supersedes: ${n.supersedes.map((id) => `#${id}`).join(', ')}`] : []),
    ...Object.entries(n.repo ?? {}).map(([key, v]) => `repo ${key}: ${[].concat(v).join(', ')}`),
    ...(n.sources ?? []).map((s) => `source: ${s.pack ? `${s.pack} ` : ''}${s.identity} #${s.id}`),
    ...String(r.text || '').split('\n').slice(1),
  ];
  printLine(`\n#${r.id}  ${n.created}  ${n.kind}${n.standing ? '  standing' : ''} (${status})  ${visible(r.title).replace(/\n/g, ' ')}`);
  for (const line of visible(lines.join('\n')).split('\n')) printLine(`    ${line}`);
}

function printNote(r, standing) {
  const n = r.note;
  printLine(`\n#${r.id}  ${n.created}  ${n.kind}${standing ? `  ${r.note.standing ? 'standing ' : ''}(${standing})` : ''}  ${r.title}`);
  printLine(`    by ${n.authoredBy?.client ?? 'unknown'}${n.tags?.length ? `  tags: ${n.tags.join(', ')}` : ''}`
    + `${n.supersedes?.length ? `  supersedes: ${n.supersedes.map((id) => `#${id}`).join(', ')}` : ''}`);
  const body = String(r.text || '').split('\n').slice(1).join(' ');
  printLine(`    ${body.slice(0, 240)}${body.length > 240 ? '…' : ''}`);
}

export async function runJournalCommand(positionals, flags) {
  const [sub, target, ...rest] = positionals;
  if (!sub || !SUBCOMMANDS.includes(sub)) {
    throw new CliError(`usage: pikelet journal <${SUBCOMMANDS.join('|')}> <name|dir>`);
  }
  if (!target) throw new CliError(`pikelet journal ${sub} needs a journal name or directory`);
  if (sub === 'remove' ? rest.length !== 1 : rest.length) {
    throw new CliError(sub === 'remove'
      ? 'usage: pikelet journal remove <name|dir> <id> (one note at a time)'
      : `pikelet journal ${sub} takes one journal; got ${[target, ...rest].join(' ')}`);
  }
  if (sub === 'init') {
    await initJournal({ nameOrPath: target, force: flags.force === true, reviewAll: flags['review-all'] === true });
    return;
  }
  if (sub === 'compact') {
    await compactJournal(target);
    return;
  }
  if (sub === 'remove') {
    const id = noteId(rest[0], 'journal remove');
    await removeNote(target, id);
    printLine(`Removed note #${id}: its text is gone from the journal's files, and #${id} now reads "Removed note".`);
    return;
  }
  if (sub === 'review') {
    const approve = [].concat(flags.approve ?? []).map((v) => noteId(v, '--approve'));
    const decline = [].concat(flags.decline ?? []).map((v) => noteId(v, '--decline'));
    if (approve.length || decline.length) {
      await reviewNotes(target, { approve, decline });
      const { all } = await journalReview(target);
      for (const id of approve) printLine(`Approved #${id}: ${all ? 'agents can now read it, and a standing note is listed first.' : 'later sessions are shown it as a standing note.'}`);
      for (const id of decline) printLine(`Declined #${id}: it stays in the journal, ${all ? 'and agents cannot read it.' : 'and latest leaves it out.'}`);
      return;
    }
    const review = await journalReview(target);
    const { dir, chain } = await openJournalChain(target);
    try {
      const standing = await standingNotes(chain, { review, limit: Number.MAX_SAFE_INTEGER });
      printLine(`${dir}: ${standing.total} standing note(s) in force, ${standing.proposed.length} awaiting review`);
      if (review.all) printLine('Agents can read only the notes you approve.');
      if (standing.proposed.length) {
        printLine(review.all
          ? '\nAwaiting review (an agent wrote these; no agent can read them until approved):'
          : '\nAwaiting review (an agent proposed these; none is shown to later sessions as standing until approved):');
        for (const r of standing.proposed) printForReview(r, 'proposed');
      }
      if (standing.notes.length) {
        printLine('\nIn force (listed first to every session that calls latest):');
        for (const r of standing.notes) printForReview(r, 'approved');
      }
      printLine('\npikelet journal review <journal> --approve <id> puts a proposal in force (and retires the notes it supersedes);'
        + ' --decline <id> rejects it, or takes back an approval;'
        + ' pikelet journal remove <journal> <id> deletes a note.');
    } finally {
      await chain.close();
    }
    return;
  }
  // list
  if (flags.kind !== undefined && !NOTE_KINDS.includes(flags.kind)) {
    throw new CliError(`--kind must be one of ${NOTE_KINDS.join(', ')}`);
  }
  const limit = flags.limit === undefined ? 20 : Number(flags.limit);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new CliError('--limit must be a positive integer');
  const review = await journalReview(target);
  const { dir, chain } = await openJournalChain(target);
  try {
    const notes = await latestNotes(chain, { kind: flags.kind, tag: flags.tag, limit });
    const info = chain.info();
    printLine(`${dir}: ${notes.length} note(s) shown, ${info.liveRecords - 1} in the journal, identity ${info.identity.slice(0, 12)}…`);
    for (const r of notes) {
      const status = !r.note.standing && !review.all ? null : review.approved.has(r.id) ? 'approved' : review.declined.has(r.id) ? 'declined' : 'proposed';
      printNote(r, status);
    }
  } finally {
    await chain.close();
  }
}
