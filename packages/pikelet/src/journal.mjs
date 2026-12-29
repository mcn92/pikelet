// A journal: a private .pikelet chain an agent may write notes to through
// MCP (docs/agent-journal.md). Each note is one record, appended as its own
// immutable layer; the chain is compacted back into one base before it
// reaches the producer depth limit.
//
// On disk a journal is a directory:
//   journal.json        format, name, creation time, the chain's member
//                       files, base first, and the user's review of
//                       notes (which are approved, which declined)
//   base-NNNN.pikelet   the current base (NNNN counts compactions)
//   base-NNNN.LLLL.pikelet  its layers, one note each
//   .lock               held while a write or compaction runs
//
// The directory is kept 0700 and its files 0600 whatever the umask: notes
// can hold conversation-derived and internal material.

import fs from 'node:fs/promises';
import fssync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CliError } from './common.mjs';

export const JOURNAL_FORMAT = 'pikelet-journal-v1';
// A reviewed journal: agents are served only the notes the user approved
// (`gate: 'all'`). It has its own format name so that a pikelet from before
// the gate refuses the journal; it would skip an unknown field and serve
// every note.
export const REVIEWED_JOURNAL_FORMAT = 'pikelet-journal-v2';
const GATE_ALL = 'all';
export const NOTE_KINDS = Object.freeze(['handoff', 'decision', 'dead-end', 'measurement', 'summary', 'todo', 'preference']);
export const NOTE_LIMITS = Object.freeze({
  titleChars: 200,
  textBytes: 16 * 1024,
  tags: 20,
  tagChars: 40,
  sources: 20,
  repoListItems: 50,
  repoItemChars: 300,
  supersedes: 20,
});

// How many standing notes still in force an unfiltered `latest` lists, by
// title, ahead of the newest notes: enough that a journal's rules all fit,
// a few kilobytes even at the cap.
export const STANDING_LIMIT = 200;
// One note per layer, and a chain may be at most this deep (the producer
// limit append enforces, LAYERED_PROFILE.md 6.1): at this depth the journal
// compacts before writing the next note.
const MAX_DEPTH = 8;
const LOCK_WAIT_MS = 30 * 1000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const quietLog = () => {};

export function defaultJournalRoot() {
  return path.join(os.homedir(), '.pikelet', 'journals');
}

// A bare name lives under the default root; anything that looks like a path
// is taken as one.
export function resolveJournalDir(nameOrPath) {
  if (typeof nameOrPath !== 'string' || !nameOrPath.trim()) {
    throw new CliError('a journal is named by a name or a directory path');
  }
  const v = nameOrPath.trim();
  if (v.includes('/') || v.includes('\\') || v.startsWith('.') || path.isAbsolute(v)) return path.resolve(v);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) {
    throw new CliError(`journal name ${JSON.stringify(v)} must be letters, digits, '.', '_' or '-'`);
  }
  return path.join(defaultJournalRoot(), v);
}

function gitRepoContaining(dir) {
  let cur = path.resolve(dir);
  for (;;) {
    if (fssync.existsSync(path.join(cur, '.git'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

async function readState(dir) {
  let text;
  try {
    text = await fs.readFile(path.join(dir, 'journal.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new CliError(`${dir} is not a journal (no journal.json); create one with \`pikelet journal init\``);
    throw err;
  }
  const state = JSON.parse(text);
  if (![JOURNAL_FORMAT, REVIEWED_JOURNAL_FORMAT].includes(state.format) || !Array.isArray(state.members) || !state.members.length) {
    throw new CliError(`${dir}/journal.json is not a ${JOURNAL_FORMAT} or ${REVIEWED_JOURNAL_FORMAT} journal`);
  }
  // Refused rather than guessed at: reading either mismatch as an ordinary
  // journal would serve notes the user has not approved.
  if (state.gate !== (state.format === REVIEWED_JOURNAL_FORMAT ? GATE_ALL : undefined)) {
    throw new CliError(`${dir}/journal.json: gate ${JSON.stringify(state.gate)} does not belong to format ${state.format}`);
  }
  for (const m of state.members) {
    if (typeof m !== 'string' || m.includes('/') || m.includes('\\')) {
      throw new CliError(`${dir}/journal.json lists a member outside the journal directory: ${JSON.stringify(m)}`);
    }
  }
  return state;
}

// A rename is durable only once its directory is flushed. Without this a
// power loss after compaction can keep the old members' unlinks but lose the
// renames that replaced them. Platforms that cannot open or fsync a directory
// (Windows) skip it.
async function fsyncDir(dir) {
  let handle;
  try {
    handle = await fs.open(dir, 'r');
    await handle.sync();
  } catch (error) {
    if (!['EISDIR', 'EPERM', 'EINVAL', 'EACCES', 'EBADF'].includes(error.code)) throw error;
  } finally {
    await handle?.close();
  }
}

async function writeState(dir, state) {
  const tmp = path.join(dir, `journal.json.${process.pid}.tmp`);
  const handle = await fs.open(tmp, 'w', FILE_MODE);
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, path.join(dir, 'journal.json'));
  await fsyncDir(dir);
}

/** The chain's member files, absolute, base first. */
export async function journalMembers(dir) {
  const state = await readState(dir);
  return state.members.map((m) => path.join(dir, m));
}

// One writer at a time: two local sessions appending to the same journal
// would otherwise fork the chain. A writer that finds the lock held by a live
// process waits for it, up to LOCK_WAIT_MS: agents finishing a session at the
// same moment each get their note in rather than a refusal. A lock left by a
// dead process is broken; a lock held by a live one never is, however old,
// so a holder cannot lose the lock between checking it and committing (a
// suspended laptop resumes still owning it). A live holder that never
// finishes is reported by pid when the wait runs out.
//
// The holder record is written whole under a private name and hard-linked
// into place: link fails with EEXIST when .lock exists, and a contender never
// reads a lock that exists but is still empty (an empty lock used to parse as
// stale and be taken over from a live writer).
async function withLock(dir, fn, { waitMs = LOCK_WAIT_MS } = {}) {
  const lockPath = path.join(dir, '.lock');
  const token = crypto.randomBytes(8).toString('hex');
  const body = JSON.stringify({ pid: process.pid, at: Date.now(), token });
  const mine = path.join(dir, `.lock.${process.pid}.${token}`);
  const deadline = Date.now() + waitMs;
  let pause = 20;
  await fs.writeFile(mine, body, { mode: FILE_MODE });
  try {
    for (;;) {
      try {
        await fs.link(mine, lockPath);
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      const raw = await readLockFile(lockPath);
      // Released between our link and our read: try again.
      if (raw === null) continue;
      const holder = parseLock(raw);
      if (isStaleLock(holder)) {
        // Broken under .lock.break, so this cannot remove a lock some other
        // contender took after breaking the same stale one.
        if (await breakStaleLock(dir, lockPath, raw, token)) continue;
      }
      if (Date.now() >= deadline) {
        throw new CliError(`journal ${dir} is locked by process ${holder?.pid ?? '?'}; another session has been writing to it for over ${Math.round(waitMs / 1000)}s. `
          + `If that process is not a pikelet writer (its pid was reused), remove ${lockPath}`);
      }
      // Jittered backoff so waiting writers do not retry in lockstep.
      await new Promise((r) => setTimeout(r, Math.min(pause * (0.5 + Math.random()), Math.max(0, deadline - Date.now()))));
      pause = Math.min(pause * 2, 250);
    }
  } finally {
    await fs.rm(mine, { force: true });
  }
  // Only a dead holder's lock is broken, so a live writer keeps it to the
  // end. fn still checks before committing, in case .lock was removed by
  // hand while it ran, and aborts rather than commit unlocked.
  const assertOwned = async () => {
    if (await readLockFile(lockPath).catch(() => null) !== body) {
      throw new CliError(`lost the lock on journal ${dir} (.lock was removed or replaced while this write ran); this write was abandoned and the journal is unchanged`);
    }
  };
  try {
    return await fn({ assertOwned, token });
  } finally {
    // Release only our own lock: one broken as stale is not ours to remove.
    if (await readLockFile(lockPath).catch(() => null) === body) await fs.rm(lockPath, { force: true });
  }
}

// A lock's contents, or null when there is none. Any other failure (.lock is
// a directory, or unreadable) is thrown: retrying it would spin until killed.
async function readLockFile(lockPath) {
  try {
    return await fs.readFile(lockPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new CliError(`cannot read the journal lock ${lockPath}: ${err.message}`);
  }
}

function parseLock(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

// Unparseable, or held by a process that no longer exists. Age is not a
// test: a live holder past any age could still be about to commit.
function isStaleLock(holder) {
  if (!holder || !Number.isSafeInteger(holder.pid)) return true;
  try { process.kill(holder.pid, 0); return false; } catch (e) { return e.code !== 'EPERM'; }
}

// Remove the stale lock `raw`, if .lock still holds it. Breakers take
// .lock.break first, so between the check and the removal no other breaker
// can free .lock for a new holder, and a dead holder cannot release it.
// Returns false when another breaker is at work (the caller waits and looks
// again). A .lock.break left by a dead breaker is itself broken; two
// breakers judging it stale at once is the one window left, and it needs a
// breaker to have died mid-break.
async function breakStaleLock(dir, lockPath, raw, token) {
  const breakPath = path.join(dir, '.lock.break');
  const breakBody = JSON.stringify({ pid: process.pid, at: Date.now(), token });
  const mine = path.join(dir, `.lock.break.${process.pid}.${token}`);
  await fs.writeFile(mine, breakBody, { mode: FILE_MODE });
  try {
    try {
      await fs.link(mine, breakPath);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const other = await readLockFile(breakPath);
      if (other !== null && isStaleLock(parseLock(other))) await fs.rm(breakPath, { force: true });
      return false;
    }
  } finally {
    await fs.rm(mine, { force: true });
  }
  try {
    if (await readLockFile(lockPath) === raw) await fs.rm(lockPath, { force: true });
    return true;
  } finally {
    if (await readLockFile(breakPath).catch(() => null) === breakBody) await fs.rm(breakPath, { force: true });
  }
}

// A chain file: a base or one of its layers.
const CHAIN_FILE = /^base-\d{4}(\.\d{4})?\.pikelet$/;
// Files a journal directory can hold without journal.json: chain files, a
// staged build or journal.json write, and lock files, all left by an
// interrupted init or write.
const JOURNAL_LEFTOVER = /^(base-\d{4}(\.\d{4})?\.pikelet(\.[0-9a-f]+\.tmp)?|journal\.json\.\d+\.tmp|\.lock(\.break)?(\.\d+\.[0-9a-f]+)?)$/;

// Checked immediately before a write is committed: this writer still holds
// the lock, and journal.json still lists the chain it read. Either failing
// means another writer has changed the journal since, and committing would
// overwrite it.
async function assertUnchanged(dir, expected, assertOwned) {
  await assertOwned();
  const now = await readState(dir);
  if (now.generation !== expected.generation || JSON.stringify(now.members) !== JSON.stringify(expected.members)) {
    throw new CliError(`journal ${dir} changed while this write was in progress; it was abandoned and the other write kept`);
  }
}

// Build a chain file under a private name, check the journal is still ours
// and unchanged, then move it into place. A writer that lost the lock
// therefore never overwrites a file another writer committed, and an
// abandoned build leaves only its own temporary file, which is removed.
async function buildInPlace(dir, finalName, token, build, beforeCommit) {
  const staged = path.join(dir, `${finalName}.${token}.tmp`);
  try {
    const result = await build(staged);
    await beforeCommit();
    await fs.rename(staged, path.join(dir, finalName));
    await fsyncDir(dir);
    return result;
  } finally {
    await fs.rm(staged, { force: true });
  }
}

// Tighten the journal directory to 0700 and its chain files and journal.json
// to 0600. Run before a write, so a journal made before modes were enforced
// is closed off before anything new lands in it, and after, because compile,
// append and compact create their outputs under the umask. Filesystems
// without Unix modes (FAT, some mounted Windows drives) accept the chmod and
// keep the old mode; that is reported once per directory, not fatal.
// Windows has no such modes.
const warnedOpen = new Set();
async function makePrivate(dir, log) {
  if (process.platform === 'win32') return;
  await fs.chmod(dir, DIR_MODE);
  for (const f of await fs.readdir(dir)) {
    if (f === 'journal.json' || CHAIN_FILE.test(f)) await fs.chmod(path.join(dir, f), FILE_MODE);
  }
  const mode = (await fs.stat(dir)).mode & 0o777;
  if ((mode & 0o077) && !warnedOpen.has(dir)) {
    warnedOpen.add(dir);
    log(`warning: ${dir} stays mode ${mode.toString(8)} after chmod ${DIR_MODE.toString(8)}; this filesystem does not enforce Unix permissions, so other local users may be able to read the journal`);
  }
}

/**
 * Create an empty journal: a base holding one seed record (append needs a
 * base with at least one record). With `reviewAll`, agents are served only
 * the notes the user approves. Replacing such a journal keeps that setting,
 * so --force alone cannot drop it.
 */
export async function initJournal({ nameOrPath, force = false, reviewAll = false, log = (l) => console.log(l) }) {
  const dir = resolveJournalDir(nameOrPath);
  const statePath = path.join(dir, 'journal.json');
  // A journal.json that is not a Pikelet journal's (a project's own config,
  // say) makes the directory foreign: --force replaces journals, nothing else.
  const isJournal = async () => {
    if (!fssync.existsSync(statePath)) return false;
    try {
      await readState(dir);
      return true;
    } catch {
      throw new CliError(`${dir} holds a journal.json that is not a ${JOURNAL_FORMAT} journal; journal init will not replace it, even with --force. `
        + 'Name a new directory, or a bare name for one under ~/.pikelet/journals');
    }
  };
  const existing = await isJournal();
  if (existing && !force) throw new CliError(`${dir} already holds a journal; pass --force to replace it`);
  // init makes its directory 0700, so it only takes a directory that is, or
  // is becoming, a journal: a new or empty one, an existing journal, or one
  // holding only what an interrupted init or write leaves behind. Pointed at
  // a shared folder by mistake, it refuses before changing anything.
  if (!existing) {
    let entries = [];
    try { entries = await fs.readdir(dir); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const foreign = entries.filter((f) => !JOURNAL_LEFTOVER.test(f));
    if (foreign.length) {
      throw new CliError(`${dir} is not empty and is not a journal (it holds ${foreign.slice(0, 3).map((f) => JSON.stringify(f)).join(', ')}${foreign.length > 3 ? ', ...' : ''}); `
        + 'journal init makes its directory private (0700), so it only creates a journal in a new or empty directory. '
        + 'Name a new directory, or a bare name for one under ~/.pikelet/journals');
    }
  }
  const repo = gitRepoContaining(dir);
  if (repo) {
    log(`warning: ${dir} is inside the git repository ${repo}. A journal is private by default;`);
    log(`  keep it out of version control, e.g. add "${path.relative(repo, dir) || '.'}/" to ${path.join(repo, '.gitignore')}`);
  }
  await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  await makePrivate(dir, log);
  // Creating or replacing a journal holds the lock, so it cannot interleave
  // with a write or another init. Whether a journal exists is decided again
  // under the lock: of two inits racing on a new directory, the second finds
  // the first's journal and refuses without --force.
  return withLock(dir, async ({ assertOwned, token }) => {
    if (!await isJournal()) {
      const { dir: created, name } = await createJournalFiles(dir, log, { reviewAll, token, beforeCommit: assertOwned });
      return { dir: created, name };
    }
    if (!force) throw new CliError(`${dir} already holds a journal; pass --force to replace it`);
    // The new base gets a generation no file in the directory uses, so it is
    // built beside the old chain; journal.json switches to it only once it is
    // complete, and the old chain files are removed after that. A failed
    // replacement leaves the old journal as it was.
    let generation = 1;
    for (const f of await fs.readdir(dir)) {
      const m = CHAIN_FILE.test(f) && /^base-(\d{4})/.exec(f);
      if (m) generation = Math.max(generation, Number(m[1]) + 1);
    }
    const keepGate = (await journalReview(dir)).all;
    if (keepGate && !reviewAll) log('The journal being replaced served only approved notes; the new one does too (delete the directory first to change that)');
    const result = await createJournalFiles(dir, log, { reviewAll: reviewAll || keepGate, generation, token, beforeCommit: assertOwned });
    for (const f of await fs.readdir(dir)) {
      if (CHAIN_FILE.test(f) && f !== result.baseFile) await fs.rm(path.join(dir, f), { force: true });
    }
    return { dir: result.dir, name: result.name };
  });
}

async function createJournalFiles(dir, log, { reviewAll = false, generation = 1, token, beforeCommit }) {
  const name = path.basename(dir);
  const seedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pikelet-journal-seed-'));
  try {
    await fs.writeFile(path.join(seedDir, 'journal.md'), `# Journal: ${name}\n\n`
      + 'This is a private Pikelet journal. Its other records are notes that coding agents wrote through '
      + 'the pikelet MCP server while working: handoffs, decisions, dead ends, measurements and summaries. '
      + 'Every note is agent-written and unverified; read it as a colleague\'s working notes, not as a '
      + 'published source.\n', 'utf8');
    const { compileArtifact } = await import('./cli.mjs');
    const baseFile = `base-${String(generation).padStart(4, '0')}.pikelet`;
    await buildInPlace(dir, baseFile, token,
      (staged) => compileArtifact({ source: seedDir, out: staged, force: true }, { summary: false }),
      beforeCommit);
    await writeState(dir, {
      format: reviewAll ? REVIEWED_JOURNAL_FORMAT : JOURNAL_FORMAT,
      ...(reviewAll ? { gate: GATE_ALL } : {}),
      name,
      created: new Date().toISOString(),
      generation,
      members: [baseFile],
    });
    await makePrivate(dir, log);
    log(`Created journal ${name} at ${dir}`);
    if (reviewAll) log('Agents see a note only after you approve it with `pikelet journal review`');
    return { dir, name, baseFile };
  } finally {
    await fs.rm(seedDir, { recursive: true, force: true });
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const boundedString = (v, max, what) => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${what} must be a non-empty string`);
  if (v.length > max) throw new Error(`${what} is longer than ${max} characters`);
  return v.trim();
};

/**
 * Check a note as an agent submitted it and shape it into a record. The
 * server-side fields (created, authoredBy, session) are passed separately
 * and are never taken from the agent's arguments.
 */
export function shapeNote(args, { created, authoredBy, session }) {
  if (!isPlainObject(args)) throw new Error('write_note takes an object');
  const kind = args.kind;
  if (!NOTE_KINDS.includes(kind)) throw new Error(`kind must be one of ${NOTE_KINDS.join(', ')}`);
  const title = boundedString(args.title, NOTE_LIMITS.titleChars, 'title');
  if (title.includes('\n')) throw new Error('title must be one line');
  if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text must be a non-empty string');
  if (Buffer.byteLength(args.text, 'utf8') > NOTE_LIMITS.textBytes) {
    throw new Error(`text is larger than ${NOTE_LIMITS.textBytes} bytes; split it into several notes`);
  }
  const text = args.text.trim();
  let tags = [];
  if (args.tags !== undefined) {
    if (!Array.isArray(args.tags) || args.tags.length > NOTE_LIMITS.tags) throw new Error(`tags must be an array of at most ${NOTE_LIMITS.tags} strings`);
    tags = [...new Set(args.tags.map((t, i) => boundedString(t, NOTE_LIMITS.tagChars, `tags[${i}]`).toLowerCase()))];
  }
  let repo;
  if (args.repo !== undefined) {
    if (!isPlainObject(args.repo)) throw new Error('repo must be an object');
    repo = {};
    for (const key of ['repository', 'branch']) {
      if (args.repo[key] !== undefined) repo[key] = boundedString(args.repo[key], NOTE_LIMITS.repoItemChars, `repo.${key}`);
    }
    for (const key of ['commits', 'files', 'versions']) {
      if (args.repo[key] === undefined) continue;
      if (!Array.isArray(args.repo[key]) || args.repo[key].length > NOTE_LIMITS.repoListItems) {
        throw new Error(`repo.${key} must be an array of at most ${NOTE_LIMITS.repoListItems} strings`);
      }
      repo[key] = args.repo[key].map((v, i) => boundedString(v, NOTE_LIMITS.repoItemChars, `repo.${key}[${i}]`));
    }
    const unknown = Object.keys(args.repo).filter((k) => !['repository', 'branch', 'commits', 'files', 'versions'].includes(k));
    if (unknown.length) throw new Error(`repo does not take ${unknown.join(', ')}`);
  }
  let sources;
  if (args.sources !== undefined) {
    if (!Array.isArray(args.sources) || args.sources.length > NOTE_LIMITS.sources) {
      throw new Error(`sources must be an array of at most ${NOTE_LIMITS.sources} citations`);
    }
    sources = args.sources.map((s, i) => {
      if (!isPlainObject(s) || !/^[0-9a-f]{64}$/i.test(String(s.identity)) || !Number.isSafeInteger(s.id) || s.id < 0) {
        throw new Error(`sources[${i}] must be { identity: <pack sha256>, id: <record id> }`);
      }
      return { identity: String(s.identity).toLowerCase(), id: s.id, ...(typeof s.pack === 'string' ? { pack: s.pack.slice(0, 100) } : {}) };
    });
  }
  if (args.standing !== undefined && typeof args.standing !== 'boolean') throw new Error('standing must be true or false');
  let supersedes;
  if (args.supersedes !== undefined) {
    if (!Array.isArray(args.supersedes) || args.supersedes.length > NOTE_LIMITS.supersedes
      || !args.supersedes.every((v) => Number.isSafeInteger(v) && v >= 0)) {
      throw new Error(`supersedes must be an array of at most ${NOTE_LIMITS.supersedes} note ids`);
    }
    supersedes = [...new Set(args.supersedes)];
  }
  const unknown = Object.keys(args).filter((k) => !['kind', 'title', 'text', 'tags', 'repo', 'sources', 'standing', 'supersedes'].includes(k));
  if (unknown.length) throw new Error(`write_note does not take ${unknown.join(', ')}`);
  const note = {
    kind, created, authoredBy, session, tags,
    ...(args.standing ? { standing: true } : {}),
    ...(supersedes?.length ? { supersedes } : {}),
    ...(repo && Object.keys(repo).length ? { repo } : {}),
    ...(sources?.length ? { sources } : {}),
  };
  // The title is the record's first line, as a document chunk's heading is,
  // so search and grounding see it with the body.
  const id = `note-${created}-${crypto.randomBytes(3).toString('hex')}`;
  return {
    id, docId: id, title, headingPath: [kind], url: null, anchor: null,
    sourcePath: `journal/${kind}/${created}`,
    text: `${title}\n${text}`,
    note,
  };
}

// `replace` (record id -> chunk) rewrites those records in the new base and
// keeps every id; `update` changes the rest of the state written with it.
async function compactLocked(dir, state, log, { assertOwned, token }, { replace, update = (s) => s } = {}) {
  const { compactChain } = await import('./compact.mjs');
  const generation = (state.generation || 1) + 1;
  const baseFile = `base-${String(generation).padStart(4, '0')}.pikelet`;
  const written = await buildInPlace(dir, baseFile, token,
    (staged) => compactChain({ head: state.members.map((m) => path.join(dir, m)), out: staged, force: true }, { log, replace }),
    () => assertUnchanged(dir, state, assertOwned));
  const old = state.members;
  const next = update({ ...state, generation, members: [baseFile], lastCompacted: new Date().toISOString() });
  // writeState flushes journal.json and the directory, so the new base and the
  // state naming it are on disk before the members they replace are removed.
  await writeState(dir, next);
  for (const m of old) await fs.rm(path.join(dir, m), { force: true });
  return { state: next, written };
}

/** Fold the journal's layers back into one base. */
export async function compactJournal(nameOrPath, { log = (l) => console.log(l), lockWaitMs } = {}) {
  const dir = resolveJournalDir(nameOrPath);
  // Confirm this is a journal before locking or tightening anything: run on
  // the wrong directory, it must fail without writing a lock file into it or
  // changing its mode.
  await readState(dir);
  return withLock(dir, async (owner) => {
    const state = await readState(dir);
    await makePrivate(dir, log);
    if (state.members.length === 1) {
      log('The journal is already a single base; nothing to compact');
      return { dir, members: state.members };
    }
    const { state: next } = await compactLocked(dir, state, log, owner);
    await makePrivate(dir, log);
    return { dir, members: next.members };
  }, { waitMs: lockWaitMs });
}

/**
 * Append one shaped note (from shapeNote) as a new layer, compacting first
 * when the chain is at the depth limit. Returns the note's chain-global id
 * and the new head's identity.
 */
export async function appendNote(nameOrPath, record, { log = quietLog, lockWaitMs } = {}) {
  const dir = resolveJournalDir(nameOrPath);
  // As in compactJournal: not a journal means no lock file and no chmod.
  await readState(dir);
  return withLock(dir, async (owner) => {
    let state = await readState(dir);
    await makePrivate(dir, log);
    if (state.members.length - 1 >= MAX_DEPTH) {
      log(`Journal at depth ${state.members.length - 1}: compacting before the next note`);
      ({ state } = await compactLocked(dir, state, log, owner));
    }
    const base = state.members[0].replace(/\.pikelet$/, '');
    const layerFile = `${base}.${String(state.members.length).padStart(4, '0')}.pikelet`;
    const { appendLayer } = await import('./append.mjs');
    // The layer is built under a private name and moved into place only after
    // checking that the journal is still ours and unchanged. A file already
    // at layerFile is not in the chain (members.length indexes past its last
    // layer): a write that died between the layer and journal.json. The
    // rename replaces it, but only once the check has passed, so a writer
    // that lost the lock cannot mistake a committed layer for debris.
    const written = await buildInPlace(dir, layerFile, owner.token,
      (staged) => appendLayer({
        parent: state.members.map((m) => path.join(dir, m)),
        out: staged,
      }, { chunks: [record], log }),
      () => assertUnchanged(dir, state, owner.assertOwned));
    await writeState(dir, { ...state, members: [...state.members, layerFile] });
    await makePrivate(dir, log);
    return { id: written.rowBase, identity: written.identity, dir };
  }, { waitMs: lockWaitMs });
}

/**
 * Notes newest first, read from an open chain (layer-reader's
 * openPikeletChain), leaving out the ids in `skip`.
 */
export async function latestNotes(chain, { kind, tag, limit = 10, skip = null } = {}) {
  const info = chain.info();
  const out = [];
  for (let id = info.records - 1; id >= 0 && out.length < limit; id--) {
    if (skip?.has(id)) continue;
    const r = await chain.record(id);
    if (!r || r.tombstoned || !r.note || r.note.removed) continue;
    if (kind && r.note.kind !== kind) continue;
    if (tag && !(r.note.tags || []).includes(String(tag).toLowerCase())) continue;
    out.push(r);
  }
  return out;
}

// The user's review of notes, from journal.json. Agents write only through
// write_note, which never touches it, so an agent can propose a standing
// note but only the user puts one in force. `all` is set for a reviewed
// journal, where every note waits for approval and not just standing ones.
const reviewIds = (v) => (Array.isArray(v) ? v.filter((x) => Number.isSafeInteger(x) && x >= 0) : []);
export function reviewOf(state) {
  return { approved: new Set(reviewIds(state?.review?.approved)), declined: new Set(reviewIds(state?.review?.declined)), all: state?.gate === GATE_ALL };
}
const NO_REVIEW = Object.freeze({ approved: new Set(), declined: new Set(), all: false });

/**
 * Whether an agent may be served record `id`: always, except in a reviewed
 * journal, where it must be approved. Record 0 is the seed init wrote, not a
 * note. An allowlist of ids, so a record nobody has judged is held.
 */
export const servable = (review, id) => !review.all || id === 0 || review.approved.has(id);

/** The user's review of a journal's notes, read fresh from journal.json. */
export async function journalReview(nameOrPath) {
  return reviewOf(await readState(resolveJournalDir(nameOrPath)));
}

/**
 * Standing notes, newest first. A note written with `standing: true` is a
 * proposal until the user approves it (`pikelet journal review --approve`);
 * an approved one is in force until the user removes or declines it, or
 * approves a later note that lists it in `supersedes`. Returns the first
 * `limit` in force, how many are in force, the proposals awaiting review
 * (unreviewed standing notes, and unreviewed notes that would retire one in
 * force), and the ids of every standing note the user has not approved, which
 * includes a proposal retired unreviewed by an approved note. In a reviewed
 * journal (`review.all`) every note is a proposal until approved, so
 * `proposed` and `unapproved` cover ordinary notes too.
 */
export async function standingNotes(chain, { limit = STANDING_LIMIT, review = NO_REVIEW } = {}) {
  const info = chain.info();
  const notes = [];
  for (let id = info.records - 1; id >= 0; id--) {
    const r = await chain.record(id);
    if (r && !r.tombstoned && r.note && !r.note.removed) notes.push(r);
  }
  const retired = new Set();
  for (const r of notes) {
    if (!review.approved.has(r.id)) continue;
    for (const old of r.note.supersedes || []) if (old < r.id) retired.add(old);
  }
  const inForce = notes.filter((r) => r.note.standing && review.approved.has(r.id) && !retired.has(r.id));
  const inForceIds = new Set(inForce.map((r) => r.id));
  const proposed = notes.filter((r) => !review.approved.has(r.id) && !review.declined.has(r.id) && !retired.has(r.id)
    && (review.all || r.note.standing || (r.note.supersedes || []).some((old) => old < r.id && inForceIds.has(old))));
  const unapproved = notes.filter((r) => (review.all || r.note.standing) && !review.approved.has(r.id)).map((r) => r.id);
  // What the user has approved, standing or not: what a decline can undo.
  const approved = notes.filter((r) => review.approved.has(r.id) && (review.all || inForceIds.has(r.id))).map((r) => r.id);
  return { notes: inForce.slice(0, limit), total: inForce.length, proposed, unapproved, approved };
}

/**
 * Record the user's decision on notes. `approve` puts a proposed standing
 * note in force (and retires what it supersedes) and, in a reviewed journal,
 * lets agents read an ordinary one; `decline` rejects a proposal or takes
 * back an approval, without deleting the note. Returns the ids changed.
 */
export async function reviewNotes(nameOrPath, { approve = [], decline = [] } = {}, { lockWaitMs } = {}) {
  const dir = resolveJournalDir(nameOrPath);
  await readState(dir);
  const both = approve.filter((id) => decline.includes(id));
  if (both.length) throw new CliError(`note #${both[0]} cannot be both approved and declined`);
  return withLock(dir, async (owner) => {
    const state = await readState(dir);
    const review = reviewOf(state);
    const { openPikeletChain } = await import('pikelet-wasm/complete/layer-reader.mjs');
    const chain = await openPikeletChain(state.members.map((m) => path.join(dir, m)));
    try {
      // A declined proposal may still be approved later, so it counts as open.
      const open = await standingNotes(chain, { review: { ...review, declined: new Set() } });
      const approvable = new Set(open.proposed.map((r) => r.id));
      const revocable = new Set((await standingNotes(chain, { review })).approved);
      for (const id of approve) {
        if (review.approved.has(id)) throw new CliError(`note #${id} is already approved`);
        if (!approvable.has(id)) throw new CliError(`note #${id} is not a ${review.all ? '' : 'standing '}note awaiting review (see pikelet journal review)`);
      }
      for (const id of decline) {
        if (!approvable.has(id) && !revocable.has(id)) {
          throw new CliError(`note #${id} is neither awaiting review nor ${review.all ? 'approved' : 'in force'} (see pikelet journal review)`);
        }
      }
    } finally {
      await chain.close();
    }
    for (const id of approve) { review.approved.add(id); review.declined.delete(id); }
    for (const id of decline) { review.declined.add(id); review.approved.delete(id); }
    const sorted = (set) => [...set].sort((a, b) => a - b);
    await owner.assertOwned();
    await writeState(dir, { ...state, review: { approved: sorted(review.approved), declined: sorted(review.declined) } });
    return { dir, approved: approve, declined: decline };
  }, { waitMs: lockWaitMs });
}

/**
 * Remove a note: its record becomes a stub ("Removed note", with its kind
 * and creation time) and the journal is compacted at once, so the note's
 * text and vector leave the journal's files when this returns. Every id is
 * kept, so citations and `supersedes` lists still name the notes they did.
 */
export async function removeNote(nameOrPath, id, { log = (l) => console.log(l), lockWaitMs } = {}) {
  const dir = resolveJournalDir(nameOrPath);
  if (!Number.isSafeInteger(id) || id < 0) throw new CliError('a note is named by its id, a non-negative integer');
  await readState(dir);
  return withLock(dir, async (owner) => {
    const state = await readState(dir);
    await makePrivate(dir, log);
    const { openPikeletChain } = await import('pikelet-wasm/complete/layer-reader.mjs');
    const chain = await openPikeletChain(state.members.map((m) => path.join(dir, m)));
    let old;
    try {
      old = id < chain.info().records ? await chain.record(id) : null;
    } finally {
      await chain.close();
    }
    if (!old || old.tombstoned || !old.note) throw new CliError(`#${id} is not a note in this journal`);
    if (old.note.removed) throw new CliError(`note #${id} was already removed on ${old.note.removed.slice(0, 10)}`);
    const removed = new Date().toISOString();
    const stub = {
      id: old.docId, docId: old.docId, title: 'Removed note', headingPath: ['removed'], url: null, anchor: null,
      sourcePath: 'journal/removed',
      text: `Removed note\nThe user removed this note from the journal on ${removed.slice(0, 10)}.`,
      note: { kind: old.note.kind, created: old.note.created, removed, tags: [] },
    };
    const { state: next } = await compactLocked(dir, state, log, owner, {
      replace: new Map([[id, stub]]),
      update: (s) => {
        const review = reviewOf(s);
        review.approved.delete(id);
        review.declined.delete(id);
        return s.review ? { ...s, review: { approved: [...review.approved], declined: [...review.declined] } } : s;
      },
    });
    await makePrivate(dir, log);
    return { dir, id, members: next.members };
  }, { waitMs: lockWaitMs });
}

export async function openJournalChain(nameOrPath) {
  const dir = resolveJournalDir(nameOrPath);
  const members = await journalMembers(dir);
  const { openPikeletChain } = await import('pikelet-wasm/complete/layer-reader.mjs');
  const chain = await openPikeletChain(members);
  return { dir, chain };
}
