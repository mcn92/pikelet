// The agent journal (docs/agent-journal.md): a private chain an agent may
// write notes to over MCP. Builds real journals (the inline encoder, no
// calibration) in a temp directory and drives the MCP server in-process.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { openPack } from 'pikelet-wasm/complete';
import {
    initJournal, shapeNote, appendNote, openJournalChain, latestNotes, compactJournal,
    resolveJournalDir, defaultJournalRoot, NOTE_LIMITS, reviewNotes, removeNote, journalReview,
} from '../packages/pikelet/src/journal.mjs';
import { runMcpServer, installMcpConfig } from '../packages/pikelet/src/mcp.mjs';

let passed = 0;
let failed = 0;
const check = (label, cond, detail = '') => {
    if (cond) { passed++; console.log(`  ok: ${label}`); }
    else { failed++; console.log(`  FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
};
const throwsLike = (label, fn, pattern) => {
    try { fn(); check(label, false, 'did not throw'); } catch (err) {
        check(label, pattern.test(String(err?.message)), String(err?.message).slice(0, 160));
    }
};
const rejectsLike = async (label, fn, pattern) => {
    try { await fn(); check(label, false, 'resolved'); } catch (err) {
        check(label, pattern.test(String(err?.message)), String(err?.message).slice(0, 160));
    }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-journal-'));
const quiet = () => {};
const meta = (i = 0) => ({ created: new Date(Date.UTC(2026, 9, 13, 12, 0, i)).toISOString(), authoredBy: { client: 'test' }, session: 's1' });

console.log('journal: naming and note validation');
{
    check('a bare name lives under ~/.pikelet/journals', resolveJournalDir('proj') === path.join(defaultJournalRoot(), 'proj'));
    check('a path is taken as a path', resolveJournalDir('./x/y') === path.resolve('./x/y'));
    throwsLike('a name with odd characters is refused', () => resolveJournalDir('a b'), /must be letters/);

    const ok = shapeNote({ kind: 'decision', title: 'T', text: 'Body', tags: ['A', 'a', 'b'] }, meta());
    check('a note becomes one record whose text starts with its title', ok.text === 'T\nBody' && ok.title === 'T');
    check('tags are lower-cased and de-duplicated', JSON.stringify(ok.note.tags) === '["a","b"]');
    check('server-set fields come from the server', ok.note.created === meta().created && ok.note.authoredBy.client === 'test' && ok.note.session === 's1');
    throwsLike('an unknown kind is refused', () => shapeNote({ kind: 'gossip', title: 'T', text: 'B' }, meta()), /kind must be one of/);
    throwsLike('a multi-line title is refused', () => shapeNote({ kind: 'todo', title: 'a\nb', text: 'B' }, meta()), /one line/);
    throwsLike('an empty body is refused', () => shapeNote({ kind: 'todo', title: 'T', text: '  ' }, meta()), /text must be/);
    throwsLike('an oversized body is refused',
        () => shapeNote({ kind: 'todo', title: 'T', text: 'x'.repeat(NOTE_LIMITS.textBytes + 1) }, meta()), /larger than/);
    throwsLike('a note cannot set its own author or time',
        () => shapeNote({ kind: 'todo', title: 'T', text: 'B', authoredBy: 'someone else' }, meta()), /does not take authoredBy/);
    throwsLike('a malformed source citation is refused',
        () => shapeNote({ kind: 'todo', title: 'T', text: 'B', sources: [{ identity: 'abc', id: 1 }] }, meta()), /sources\[0\]/);
    throwsLike('an unknown repo field is refused',
        () => shapeNote({ kind: 'todo', title: 'T', text: 'B', repo: { secrets: 'x' } }, meta()), /repo does not take/);
    const rule = shapeNote({ kind: 'preference', title: 'R', text: 'B', standing: true, supersedes: [3, 3, 1] }, meta());
    check('a standing note keeps the flag and its de-duplicated supersedes', rule.note.standing === true && JSON.stringify(rule.note.supersedes) === '[3,1]');
    check('an ordinary note carries neither field', !('standing' in ok.note) && !('supersedes' in ok.note));
    throwsLike('standing must be a boolean', () => shapeNote({ kind: 'todo', title: 'T', text: 'B', standing: 'yes' }, meta()), /standing must be/);
    throwsLike('supersedes must hold note ids', () => shapeNote({ kind: 'todo', title: 'T', text: 'B', supersedes: ['note-1'] }, meta()), /supersedes must be/);
}

console.log('journal: init, write, read, compact');
const dir = path.join(tmp, 'j');
{
    // compile writes its build lines straight to stdout/stderr; capture both.
    let printed = '';
    const writes = [process.stdout.write, process.stderr.write];
    process.stdout.write = process.stderr.write = (chunk, ...rest) => {
        printed += String(chunk);
        const cb = rest.find((r) => typeof r === 'function');
        if (cb) cb();
        return true;
    };
    try {
        await initJournal({ nameOrPath: dir, log: quiet });
    } finally {
        [process.stdout.write, process.stderr.write] = writes;
    }
    check('init prints no compile summary naming its staging file, and no flag notes',
        !/\.tmp\b|^Next:|no effect/m.test(printed), printed.slice(-400));
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8'));
    check('init writes a one-member journal', state.format === 'pikelet-journal-v1' && state.members.length === 1);
    await rejectsLike('init refuses to replace a journal without --force',
        () => initJournal({ nameOrPath: dir, log: quiet }), /already holds a journal/);

    const a = await appendNote(dir, shapeNote({ kind: 'decision', title: 'Reframe matchQuality as relevance',
        text: 'Fit the calibrator against off-topic queries; answerable none went from 12 of 44 to 0.', tags: ['calibration'],
        repo: { commits: ['c9927bf'] } }, meta(1)));
    const b = await appendNote(dir, shapeNote({ kind: 'dead-end', title: 'BGE-small gave no gain on small packs',
        text: 'Real kernel matched the simulation, but answers on the 68-record docs pack matched MiniLM.' }, meta(2)));
    check('notes get consecutive chain-global ids after the seed', a.id === 1 && b.id === 2, `${a.id}, ${b.id}`);

    const { chain } = await openJournalChain(dir);
    const latest = await latestNotes(chain, { limit: 10 });
    check('latest lists notes newest first, without the seed', latest.map((r) => r.id).join(',') === '2,1');
    check('latest filters by kind', (await latestNotes(chain, { kind: 'decision' })).map((r) => r.id).join(',') === '1');
    check('latest filters by tag', (await latestNotes(chain, { tag: 'CALIBRATION' })).map((r) => r.id).join(',') === '1');
    const rec = await chain.record(1);
    check('a note record keeps its metadata', rec.note?.kind === 'decision' && rec.note.repo?.commits?.[0] === 'c9927bf'
        && rec.note.created === meta(1).created, JSON.stringify(rec.note));
    const out = await chain.query('why did we stop using BGE', { k: 3 });
    check('search finds the note that answers', out.results[0]?.id === 2, out.results.map((r) => r.id).join(','));
    check('a chain query carries no verdict', !('matchQuality' in out) && !('calibration' in out) && !('calibrationStatus' in chain.info()));
    await chain.close();

    // Fill to the depth limit (base + 8 layers): the next write compacts first.
    for (let i = 0; i < 6; i++) {
        await appendNote(dir, shapeNote({ kind: 'measurement', title: `Run ${i}`, text: `Median ${100 + i} ms over twelve questions.` }, meta(3 + i)));
    }
    const before = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8')).members.length;
    const c = await appendNote(dir, shapeNote({ kind: 'summary', title: 'After compaction', text: 'Written after the journal folded.' }, meta(20)));
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8'));
    check('at depth 8 the next write compacts first', before === 9 && after.members.length === 2 && after.generation === 2,
        `${before} -> ${after.members.length} (generation ${after.generation})`);
    check('compaction removes the folded files', fs.readdirSync(dir).filter((f) => f.endsWith('.pikelet')).length === 2);
    const { chain: c2 } = await openJournalChain(dir);
    const all = await latestNotes(c2, { limit: 50 });
    check('every note survives compaction with its id', all.length === 9 && all[0].id === c.id && (await c2.record(1)).title === 'Reframe matchQuality as relevance');
    await c2.close();
    const folded = await compactJournal(dir, { log: quiet });
    check('compact folds the remaining layer', folded.members.length === 1);
}

console.log('journal: one writer at a time');
{
    const lock = path.join(dir, '.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    await rejectsLike('a live lock held past the wait refuses a second writer',
        () => appendNote(dir, shapeNote({ kind: 'todo', title: 'T', text: 'B' }, meta(30)), { lockWaitMs: 300 }), /is locked by process/);
    // A live lock released while a writer waits: the writer gets in.
    setTimeout(() => fs.rmSync(lock, { force: true }), 200);
    const waited = await appendNote(dir, shapeNote({ kind: 'todo', title: 'After a wait', text: 'The holder finished first.' }, meta(32)));
    check('a writer waits out a live lock', Number.isSafeInteger(waited.id) && !fs.existsSync(lock));
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    const w = await appendNote(dir, shapeNote({ kind: 'todo', title: 'After a stale lock', text: 'The dead writer\'s lock was taken over.' }, meta(31)));
    check('a lock left by a dead process is taken over', Number.isSafeInteger(w.id) && !fs.existsSync(lock));

    // A .lock that cannot be read is refused at once, not retried in a loop
    // that never reaches the deadline.
    fs.mkdirSync(lock);
    const t0 = Date.now();
    await rejectsLike('an unreadable lock is refused, not spun on',
        () => appendNote(dir, shapeNote({ kind: 'todo', title: 'T', text: 'B' }, meta(33)), { lockWaitMs: 60000 }), /cannot read the journal lock/);
    check('the refusal is immediate', Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
    fs.rmdirSync(lock);

    // Stale locks are broken under .lock.break: a live breaker excludes the
    // others, and one left by a dead breaker is itself broken.
    const brk = path.join(dir, '.lock.break');
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    fs.writeFileSync(brk, JSON.stringify({ pid: process.pid, at: Date.now() }));
    await rejectsLike('a stale lock is not broken while another breaker holds .lock.break',
        () => appendNote(dir, shapeNote({ kind: 'todo', title: 'T', text: 'B' }, meta(34)), { lockWaitMs: 300 }), /is locked by process/);
    fs.writeFileSync(brk, JSON.stringify({ pid: 2 ** 22 + 12346, at: Date.now() }));
    const b2 = await appendNote(dir, shapeNote({ kind: 'todo', title: 'After a dead breaker', text: 'Both stale locks were broken.' }, meta(35)));
    check('a .lock.break left by a dead breaker is broken too', Number.isSafeInteger(b2.id) && !fs.existsSync(lock) && !fs.existsSync(brk));
}

console.log('journal: recovery and concurrent writers');
{
    // Writers at once: each waits its turn and lands in its own layer —
    // never two writers on one layer file.
    const results = await Promise.allSettled([0, 1, 2].map((i) => appendNote(dir,
        shapeNote({ kind: 'todo', title: `Concurrent ${i}`, text: `Written by writer ${i}.` }, meta(40 + i)))));
    const won = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.id);
    const refused = results.filter((r) => r.status === 'rejected');
    check('concurrent writers all land, one after another',
        won.length === 3 && refused.length === 0,
        results.map((r) => r.status === 'fulfilled' ? r.value.id : r.reason?.message).join(' | '));
    const { chain } = await openJournalChain(dir);
    const titles = (await latestNotes(chain, { limit: 50 })).map((n) => n.title).filter((t) => t.startsWith('Concurrent'));
    check('every note a writer was told landed is in the chain', titles.length === won.length && new Set(won).size === won.length,
        `${titles.length} in chain, ${won.length} reported`);
    await chain.close();
    check('no lock is left behind', !fs.existsSync(path.join(dir, '.lock')));

    // A layer file left by a write that died before journal.json was updated.
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'journal.json'), 'utf8'));
    const orphan = `${state.members[0].replace(/\.pikelet$/, '')}.${String(state.members.length).padStart(4, '0')}.pikelet`;
    fs.writeFileSync(path.join(dir, orphan), 'half-written layer');
    const after = await appendNote(dir, shapeNote({ kind: 'todo', title: 'After an interrupted write', text: 'The orphan layer was cleared.' }, meta(50)));
    check('an orphan layer file does not block the next write', Number.isSafeInteger(after.id));

    // Replacing a journal that has layers clears them, so its first write
    // does not collide with the old chain's files.
    const re = path.join(tmp, 'reinit');
    await initJournal({ nameOrPath: re, log: quiet });
    await appendNote(re, shapeNote({ kind: 'todo', title: 'Old', text: 'Before re-init.' }, meta(51)));
    await initJournal({ nameOrPath: re, force: true, log: quiet });
    const fresh = await appendNote(re, shapeNote({ kind: 'todo', title: 'New', text: 'After re-init.' }, meta(52)));
    check('init --force on a journal with layers leaves it writable', fresh.id === 1, `id ${fresh.id}`);

    // A replacement that fails partway leaves the old journal as it was:
    // with the temp directory unavailable the new base cannot be built, and
    // the old chain must still be there and readable.
    await appendNote(re, shapeNote({ kind: 'todo', title: 'Kept', text: 'Must survive a failed re-init.' }, meta(53)));
    const before = fs.readFileSync(path.join(re, 'journal.json'), 'utf8');
    const tempKeys = process.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR'];
    const savedTmp = tempKeys.map((key) => [key, process.env[key]]);
    const unavailableTmp = path.join(tmp, 'no-such-dir');
    for (const key of tempKeys) process.env[key] = unavailableTmp;
    try {
        if (os.tmpdir() !== unavailableTmp) throw new Error('failed to override the temporary directory');
        await rejectsLike('init --force fails when the replacement cannot be built',
            () => initJournal({ nameOrPath: re, force: true, log: quiet }), /ENOENT|no such file/);
    } finally {
        for (const [key, value] of savedTmp) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
    check('a failed init --force leaves journal.json untouched', fs.readFileSync(path.join(re, 'journal.json'), 'utf8') === before);
    const kept = JSON.parse(before).members.every((m) => fs.existsSync(path.join(re, m)));
    check('a failed init --force keeps every chain file', kept);
    const { chain: keptChain } = await openJournalChain(re);
    const keptTitles = (await latestNotes(keptChain, { limit: 10 })).map((n) => n.title);
    await keptChain.close();
    check('notes written before a failed init --force are still readable', keptTitles.includes('Kept') && keptTitles.includes('New'), keptTitles.join(', '));
    check('a failed init --force leaves no temporary files', !fs.readdirSync(re).some((f) => f.endsWith('.tmp')));
}

console.log('journal: concurrent init');
{
    // Two inits race on a new directory. One creates the journal; the other
    // must refuse without --force, never reset the journal (and any note
    // already written to it) by committing a second base over it.
    const race = path.join(tmp, 'init-race');
    const results = await Promise.allSettled([
        initJournal({ nameOrPath: race, log: quiet }),
        initJournal({ nameOrPath: race, log: quiet }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const refused = results.filter((r) => r.status === 'rejected' && /already holds a journal/.test(r.reason?.message));
    check('of two racing inits, one creates and one refuses', ok === 1 && refused.length === 1,
        results.map((r) => r.status === 'rejected' ? r.reason?.message : 'ok').join(' | '));
    // The same with a note landing between them: the refused init cannot
    // have replaced the chain the note went into.
    const race2 = path.join(tmp, 'init-race-2');
    await initJournal({ nameOrPath: race2, log: quiet });
    const note = await appendNote(race2, shapeNote({ kind: 'todo', title: 'Survives', text: 'Written before a second init.' }, meta(59)));
    await rejectsLike('a later init without --force refuses', () => initJournal({ nameOrPath: race2, log: quiet }), /already holds a journal/);
    const { chain: c2 } = await openJournalChain(race2);
    const t2 = (await latestNotes(c2, { limit: 5 })).map((n) => n.title);
    await c2.close();
    check('the note written before the refused init is kept', Number.isSafeInteger(note.id) && t2.includes('Survives'), t2.join(', '));
}

console.log('journal: a paused writer keeps its lock');
if (process.platform === 'win32') {
    console.log('  skip: needs SIGSTOP');
} else {
    // Writer A is suspended mid-write (as a sleeping laptop would be), and
    // writer B's clock says the lock is ten minutes old. A live holder's lock
    // is never broken by age, so B waits and gives up, and A, on resuming,
    // commits. Breaking it would let A resume between its ownership check
    // and its commit and overwrite B.
    const lj = path.join(tmp, 'lostlock');
    await initJournal({ nameOrPath: lj, log: quiet });
    await appendNote(lj, shapeNote({ kind: 'todo', title: 'First', text: 'Before the race.' }, meta(60)));
    const journalSrc = new URL('../packages/pikelet/src/journal.mjs', import.meta.url).href;
    const childSrc = `
        import { appendNote, shapeNote } from ${JSON.stringify(journalSrc)};
        let told = false;
        const log = () => { if (!told) { told = true; process.stdout.write('BUILDING\\n'); } };
        try {
            await appendNote(${JSON.stringify(lj)}, shapeNote({ kind: 'todo', title: 'Writer A', text: 'Paused mid-write.' },
                { created: '2026-10-13T12:01:00.000Z', authoredBy: { client: 'test' }, session: 'a' }), { log });
            process.stdout.write('A-OK\\n');
        } catch (err) { process.stdout.write('A-ERR ' + err.message + '\\n'); }
    `;
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSrc], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    const exited = new Promise((r) => child.on('close', r));
    await new Promise((resolve, reject) => {
        child.stdout.on('data', (d) => { out += d; if (out.includes('BUILDING')) resolve(); });
        child.on('close', () => reject(new Error(`writer A exited before building: ${out}`)));
    });
    child.kill('SIGSTOP');
    // Move B's clock well past any lock age while A is suspended.
    const realNow = Date.now;
    const skew = 11 * 60 * 1000;
    Date.now = () => realNow() + skew;
    try {
        await rejectsLike('a paused live writer\'s lock is not broken, however old',
            () => appendNote(lj, shapeNote({ kind: 'todo', title: 'Writer B', text: 'Refused while A was paused.' }, meta(61)), { lockWaitMs: 300 }),
            /is locked by process/);
    } finally {
        Date.now = realNow;
    }
    child.kill('SIGCONT');
    await exited;
    check('writer A, on resuming, commits its note', /A-OK/.test(out), out.trim());
    const { chain: raced } = await openJournalChain(lj);
    const racedTitles = (await latestNotes(raced, { limit: 10 })).map((n) => n.title);
    await raced.close();
    check('A\'s note and the earlier one are in the chain', racedTitles.includes('Writer A') && racedTitles.includes('First'), racedTitles.join(', '));
    check('B\'s refused note is not in the chain', !racedTitles.includes('Writer B'));
    const st = JSON.parse(fs.readFileSync(path.join(lj, 'journal.json'), 'utf8'));
    check('every member journal.json lists exists', st.members.every((m) => fs.existsSync(path.join(lj, m))));
    check('the abandoned write leaves no temporary files', !fs.readdirSync(lj).some((f) => f.endsWith('.tmp')));
    const next = await appendNote(lj, shapeNote({ kind: 'todo', title: 'After the race', text: 'Still writable.' }, meta(62)));
    check('the journal stays writable after the race', Number.isSafeInteger(next.id));
}

console.log('journal: private file modes');
if (process.platform === 'win32') {
    console.log('  skip: Windows has no Unix modes');
} else {
    // Pointed at a folder that is not a journal (a shared project folder,
    // by mistake), compact, append and init fail without changing its mode
    // or leaving lock files: collaborators keep their access.
    const shared = path.join(tmp, 'shared-folder');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'README.md'), 'team notes\n');
    fs.chmodSync(shared, 0o755);
    const modeOf = (p) => (fs.statSync(p).mode & 0o777).toString(8);
    await rejectsLike('compact on a folder that is not a journal fails', () => compactJournal(shared, { log: quiet }), /is not a journal/);
    check('compact on a non-journal folder leaves its mode alone', modeOf(shared) === '755', modeOf(shared));
    await rejectsLike('append on a folder that is not a journal fails',
        () => appendNote(shared, shapeNote({ kind: 'todo', title: 'T', text: 'B' }, meta(70))), /is not a journal/);
    check('append on a non-journal folder leaves its mode alone', modeOf(shared) === '755', modeOf(shared));
    check('a failed compact or append leaves no lock files', !fs.readdirSync(shared).some((f) => f.startsWith('.lock')));
    await rejectsLike('init refuses a folder that holds other files', () => initJournal({ nameOrPath: shared, log: quiet }), /not empty and is not a journal/);
    check('a refused init leaves the folder\'s mode alone', modeOf(shared) === '755', modeOf(shared));
    check('a refused init writes nothing into the folder', fs.readdirSync(shared).join(',') === 'README.md', fs.readdirSync(shared).join(','));
    // A journal.json that is not a Pikelet journal's does not make the
    // folder a journal: init refuses it with or without --force.
    const foreignJson = path.join(tmp, 'foreign-json');
    fs.mkdirSync(foreignJson);
    fs.writeFileSync(path.join(foreignJson, 'journal.json'), '{"entries": []}\n');
    fs.writeFileSync(path.join(foreignJson, 'base-0001.pikelet'), 'not ours\n');
    fs.chmodSync(foreignJson, 0o755);
    await rejectsLike('init --force refuses a foreign journal.json',
        () => initJournal({ nameOrPath: foreignJson, force: true, log: quiet }), /not a pikelet-journal-v1 journal/);
    await rejectsLike('init without --force refuses a foreign journal.json the same way',
        () => initJournal({ nameOrPath: foreignJson, log: quiet }), /not a pikelet-journal-v1 journal/);
    check('a refused init --force leaves the foreign folder untouched',
        modeOf(foreignJson) === '755' && fs.readdirSync(foreignJson).sort().join(',') === 'base-0001.pikelet,journal.json'
        && fs.readFileSync(path.join(foreignJson, 'journal.json'), 'utf8') === '{"entries": []}\n',
        `${modeOf(foreignJson)} ${fs.readdirSync(foreignJson).join(',')}`);
    const emptyDir = path.join(tmp, 'empty-existing');
    fs.mkdirSync(emptyDir);
    await initJournal({ nameOrPath: emptyDir, log: quiet });
    check('init still takes an existing empty directory', fs.existsSync(path.join(emptyDir, 'journal.json')));

    // Under a permissive umask, init, append and compact still leave the
    // directory 0700 and every file 0600; a journal loosened from outside
    // is tightened again by the next write.
    const prevUmask = process.umask(0o022);
    try {
        const pdir = path.join(tmp, 'private');
        const modes = () => {
            const out = { dir: fs.statSync(pdir).mode & 0o777 };
            for (const f of fs.readdirSync(pdir)) out[f] = fs.statSync(path.join(pdir, f)).mode & 0o777;
            return out;
        };
        const allPrivate = (m) => m.dir === 0o700 && Object.entries(m).every(([k, v]) => k === 'dir' || v === 0o600);
        const show = (m) => JSON.stringify(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.toString(8)])));
        await initJournal({ nameOrPath: pdir, log: quiet });
        let m = modes();
        check('init leaves the directory 0700 and its files 0600', allPrivate(m), show(m));
        await appendNote(pdir, shapeNote({ kind: 'todo', title: 'Private', text: 'Mode check.' }, meta(70)));
        m = modes();
        check('a note leaves every file 0600', allPrivate(m) && Object.keys(m).length === 4, show(m));
        await compactJournal(pdir, { log: quiet });
        m = modes();
        check('compaction leaves every file 0600', allPrivate(m), show(m));
        fs.chmodSync(pdir, 0o755);
        for (const f of fs.readdirSync(pdir)) fs.chmodSync(path.join(pdir, f), 0o644);
        await appendNote(pdir, shapeNote({ kind: 'todo', title: 'Tightened', text: 'Loosened from outside.' }, meta(71)));
        m = modes();
        check('a write tightens a loosened journal', allPrivate(m), show(m));
        const lines = [];
        await initJournal({ nameOrPath: path.join(tmp, 'private-2'), log: (l) => lines.push(l) });
        check('no permissions warning where modes are enforced', !lines.some((l) => /does not enforce/.test(l)), lines.join(' | '));
    } finally {
        process.umask(prevUmask);
    }
}

console.log('journal: alongside a single corpus pack');
{
    // --journal added to a one-pack server: get_record and verify_pack
    // without `pack` still mean the corpus, as they did before.
    const corpusDir = path.join(tmp, 'corpus');
    await initJournal({ nameOrPath: corpusDir, log: quiet });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const replies = [];
    let buffer = '';
    stdout.on('data', (d) => {
        buffer += d;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, idx))); buffer = buffer.slice(idx + 1); }
    });
    const done = runMcpServer({
        packPaths: [path.join(corpusDir, 'base-0001.pikelet')], journal: dir, openPack,
        serverVersion: '0.0.0-test', stdin, stdout, log: quiet,
    });
    const waitFor = (id) => new Promise((resolve, reject) => {
        const deadline = Date.now() + 60000;
        const timer = setInterval(() => {
            const hit = replies.find((r) => r.id === id);
            if (hit) { clearInterval(timer); resolve(hit); }
            else if (Date.now() > deadline) { clearInterval(timer); reject(new Error(`no reply for ${id}`)); }
        }, 5);
    });
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_record', arguments: { id: 0 } } })}\n`);
    const g = (await waitFor(1)).result;
    check('get_record without pack reads the one corpus pack', !g.isError && JSON.parse(g.content[0].text).title === 'Journal: corpus',
        g.content[0].text.slice(0, 160));
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'verify_pack', arguments: {} } })}\n`);
    const v = (await waitFor(2)).result;
    check('verify_pack without pack verifies the one corpus pack', !v.isError, v.content[0].text.slice(0, 160));
    stdin.end();
    await done;
}

console.log('journal: not held up by a stalled pack');
{
    // The journal is local: a pack on a stalled host must not keep the
    // journal tools waiting past the grace period.
    let fail;
    const stalled = new Promise((_, reject) => { fail = reject; });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const replies = [];
    let buffer = '';
    stdout.on('data', (d) => {
        buffer += d;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, idx))); buffer = buffer.slice(idx + 1); }
    });
    const done = runMcpServer({
        packPaths: ['stalled.pikelet'], journal: dir,
        openPack: async (target, ...rest) => (String(target).endsWith('stalled.pikelet') ? stalled : openPack(target, ...rest)),
        serverVersion: '0.0.0-test', toolsListGraceMs: 50, stdin, stdout, log: quiet,
    });
    const waitFor = (id) => new Promise((resolve, reject) => {
        const deadline = Date.now() + 60000;
        const timer = setInterval(() => {
            const hit = replies.find((r) => r.id === id);
            if (hit) { clearInterval(timer); resolve(hit); }
            else if (Date.now() > deadline) { clearInterval(timer); reject(new Error(`no reply for ${id}`)); }
        }, 5);
    });
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'latest', arguments: { limit: 1 } } })}\n`);
    const l = (await waitFor(1)).result;
    check('latest answers while another pack is still mounting', l && !l.isError, l?.content?.[0]?.text?.slice(0, 160));
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_packs', arguments: {} } })}\n`);
    const lp = JSON.parse((await waitFor(2)).result.content[0].text);
    check('list_packs serves the journal and names the pack still mounting',
        lp.packs.length === 1 && lp.packs[0].journal === true && lp.mounting?.[0] === 'stalled.pikelet', JSON.stringify(lp.mounting));
    fail(new Error('host stalled'));
    stdin.end();
    const exit = await done.then(() => null, (err) => err);
    check('the stalled pack still fails the exit status', exit?.exitCode === 1);
}

console.log('journal: MCP tools');
{
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const replies = [];
    let nonJson = 0;
    let buffer = '';
    stdout.on('data', (d) => {
        buffer += d;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            // Every byte on stdout is protocol: append and compact log to the
            // server's log, never here.
            try { replies.push(JSON.parse(line)); } catch { nonJson++; }
        }
    });
    const done = runMcpServer({
        packPaths: [], journal: dir, openPack,
        serverVersion: '0.0.0-test', stdin, stdout, log: quiet,
    });
    const send = (m) => stdin.write(`${JSON.stringify(m)}\n`);
    const waitFor = (id) => new Promise((resolve, reject) => {
        const deadline = Date.now() + 60000;
        const timer = setInterval(() => {
            const hit = replies.find((r) => r.id === id);
            if (hit) { clearInterval(timer); resolve(hit); }
            else if (Date.now() > deadline) { clearInterval(timer); reject(new Error(`no reply for ${id}`)); }
        }, 5);
    });
    const call = async (id, name, args) => {
        send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
        const r = await waitFor(id);
        return { error: r.result?.isError === true, body: r.result?.isError ? r.result.content[0].text : JSON.parse(r.result.content[0].text) };
    };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1.2.3' } } });
    await waitFor(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (await waitFor(2)).result.tools.map((t) => t.name);
    check('a journal adds write_note and latest to the tools', tools.includes('write_note') && tools.includes('latest'), tools.join(','));

    const w = await call(3, 'write_note', { kind: 'handoff', title: 'Handoff over MCP', text: 'Goal, state, next steps.', tags: ['mcp'] });
    check('write_note returns a citation', !w.error && Number.isSafeInteger(w.body.citation?.id) && /^[0-9a-f]{64}$/.test(w.body.citation.identity), JSON.stringify(w.body).slice(0, 200));
    const l = await call(4, 'latest', { limit: 1 });
    check('the next read sees the note (the server remounted)', l.body.notes?.[0]?.id === w.body.citation.id && l.body.notes[0].title === 'Handoff over MCP');
    check('the author is the client from initialize', l.body.notes?.[0]?.authoredBy?.client === 'test-client' && l.body.notes[0].authoredBy.clientVersion === '1.2.3');
    const s = await call(5, 'search', { query: 'handoff over mcp', k: 2 });
    const sec = s.body.sections?.[0];
    check('search labels journal results as agent-written', sec?.journal === true && sec.results[0]?.agentWritten === true
        && sec.results[0]?.note?.kind === 'handoff' && typeof s.body.journalNote === 'string' && !s.body.unscoredWarning);
    const g = await call(6, 'get_record', { id: w.body.citation.id });
    check('get_record returns the full note', g.body.note?.kind === 'handoff' && g.body.text?.includes('Goal, state'));
    const bad = await call(7, 'write_note', { kind: 'handoff', title: 'T', text: 'B', created: '1999-01-01' });
    check('a note cannot set server fields over MCP', bad.error && /does not take created/.test(bad.body));
    const lp = await call(8, 'list_packs', {});
    check('list_packs marks the journal writable', lp.body.packs?.[0]?.journal === true && lp.body.packs[0].writable === true);
    check('the citation does not promise its identity resolves later',
        /compaction replaces that head/.test(w.body.note) && !/stay valid/.test(w.body.note), w.body.note);

    // Another session writes, then compacts: this server sees both without
    // restarting.
    const other = await appendNote(dir, shapeNote({ kind: 'decision', title: 'Written by another session', text: 'Not through this server.' }, meta(60)));
    const l2 = await call(9, 'latest', { limit: 1 });
    check('a note another session wrote is seen on the next call', l2.body.notes?.[0]?.id === other.id, JSON.stringify(l2.body.notes?.[0]).slice(0, 160));
    await compactJournal(dir, { log: quiet });
    const l3 = await call(10, 'latest', { limit: 2 });
    const g2 = await call(11, 'get_record', { id: w.body.citation.id });
    check('after a compaction elsewhere the server reopens and ids still hold',
        l3.body.notes?.[0]?.id === other.id && g2.body.title === 'Handoff over MCP', JSON.stringify(l3.body).slice(0, 160));

    // A modern request names its client in its own _meta.
    send({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: {
        name: 'write_note', arguments: { kind: 'todo', title: 'From a modern client', text: 'Stateless request.' },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'modern-client', version: '9.9' } } } });
    const m = await waitFor(12);
    check('a modern write_note succeeds', m.result && !m.result.isError, JSON.stringify(m).slice(0, 200));
    const l4 = await call(13, 'latest', { limit: 1 });
    check('a modern request is authored by its own clientInfo',
        l4.body.notes?.[0]?.authoredBy?.client === 'modern-client' && l4.body.notes[0].authoredBy.clientVersion === '9.9',
        JSON.stringify(l4.body.notes?.[0]?.authoredBy));

    // Calls run concurrently: searches and reads in flight while a write
    // remounts the journal must finish on the chain they started with.
    const burst = [];
    for (let i = 0; i < 3; i++) {
        burst.push({ id: 30 + i * 3, name: 'write_note', args: { kind: 'measurement', title: `Burst note ${i}`, text: `Concurrent write ${i}.` } });
        burst.push({ id: 31 + i * 3, name: 'search', args: { query: 'handoff over mcp', k: 2 } });
        burst.push({ id: 32 + i * 3, name: 'get_record', args: { id: w.body.citation.id } });
    }
    for (const b of burst) send({ jsonrpc: '2.0', id: b.id, method: 'tools/call', params: { name: b.name, arguments: b.args } });
    const burstReplies = await Promise.all(burst.map((b) => waitFor(b.id)));
    const failedCalls = burstReplies.filter((r) => !r.result || r.result.isError);
    check('writes interleaved with reads all succeed', failedCalls.length === 0, JSON.stringify(failedCalls).slice(0, 300));
    const l5 = await call(40, 'latest', { limit: 5 });
    const burstTitles = (l5.body.notes || []).map((n) => n.title).filter((x) => x.startsWith('Burst note')).sort();
    check('every concurrent write landed exactly once', burstTitles.join('|') === 'Burst note 0|Burst note 1|Burst note 2', burstTitles.join('|'));

    // Standing notes: an agent proposes, the user approves. Approved notes
    // are listed ahead of the newest notes until superseded by an approved
    // note, however many notes come after them.
    const r1 = await call(41, 'write_note', { kind: 'preference', title: 'Rule: no dependencies', text: 'Built-ins only.', standing: true });
    const r2 = await call(42, 'write_note', { kind: 'preference', title: 'Rule: changelog v1', text: 'Old convention.', standing: true });
    check('write_note reports a standing note as proposed and says the user approves it',
        r1.body.standing === 'proposed' && /pikelet journal review/.test(r1.body.standingNote), JSON.stringify(r1.body).slice(0, 300));
    for (let i = 0; i < 4; i++) await call(43 + i, 'write_note', { kind: 'todo', title: `Later note ${i}`, text: 'Newer than the rules.' });
    const l5b = await call(51, 'latest', { limit: 2 });
    check('a proposed standing note is not listed as standing, only counted',
        (l5b.body.standing || []).length === 0 && /2 proposed standing note/.test(l5b.body.standingProposed || ''),
        JSON.stringify(l5b.body).slice(0, 300));
    const l5c = await call(52, 'latest', { kind: 'preference', limit: 2 });
    check('latest shows no proposal, even filtered to its kind: it only counts them',
        !(l5c.body.notes || []).some((n) => n.title.startsWith('Rule:')) && /2 proposed standing note/.test(l5c.body.standingProposed || '')
        && !/Built-ins only|Old convention|Rule: /.test(JSON.stringify([l5b.body, l5c.body])),
        JSON.stringify(l5c.body).slice(0, 300));
    await reviewNotes(dir, { approve: [r1.body.citation.id, r2.body.citation.id] });
    const l6 = await call(47, 'latest', { limit: 2 });
    check('an unfiltered latest leads with the approved standing notes, newest first',
        (l6.body.standing || []).map((n) => n.id).join(',') === `${r2.body.citation.id},${r1.body.citation.id}`
        && l6.body.standing[0].title === 'Rule: changelog v1' && l6.body.standing[0].gist === 'Old convention.' && !('preview' in l6.body.standing[0])
        && !l6.body.standingProposed,
        JSON.stringify(l6.body.standing).slice(0, 200));
    check('the newest notes still follow, without repeating a standing one', l6.body.notes?.map((n) => n.title).join('|') === 'Later note 3|Later note 2');
    const r3 = await call(48, 'write_note', { kind: 'preference', title: 'Rule: changelog v2', text: 'New convention.', standing: true, supersedes: [r2.body.citation.id] });
    const l7a = await call(53, 'latest', { standing: true });
    check('an unapproved note does not retire an approved one',
        l7a.body.standing?.map((n) => n.id).join(',') === `${r2.body.citation.id},${r1.body.citation.id}`, JSON.stringify(l7a.body).slice(0, 200));
    // An agent's ordinary note superseding a rule is a proposal too.
    const r4 = await call(54, 'write_note', { kind: 'decision', title: 'Drop the dependency rule', text: 'Retire it.', supersedes: [r1.body.citation.id] });
    await rejectsLike('a note that proposes nothing cannot be approved',
        () => reviewNotes(dir, { approve: [w.body.citation.id] }), /not a standing note awaiting review/);
    await reviewNotes(dir, { approve: [r3.body.citation.id], decline: [r4.body.citation.id] });
    const l7 = await call(49, 'latest', { standing: true });
    check('approving a superseding note retires the one it supersedes; a declined one retires nothing',
        l7.body.standing?.map((n) => n.id).join(',') === `${r3.body.citation.id},${r1.body.citation.id}`
        && l7.body.standing[0].supersedes?.[0] === r2.body.citation.id && l7.body.standing[0].standing === 'approved' && !l7.body.notes,
        JSON.stringify(l7.body).slice(0, 200));
    await reviewNotes(dir, { decline: [r1.body.citation.id] });
    const l7b = await call(55, 'latest', { standing: true });
    check('declining an approved note takes it out of force', l7b.body.standing?.map((n) => n.id).join(',') === `${r3.body.citation.id}`,
        JSON.stringify(l7b.body.standing).slice(0, 200));
    const afterDecline = await call(58_001, 'latest', { limit: 50 });
    const filteredAfterDecline = await call(58_002, 'latest', { kind: 'decision', limit: 50 });
    const declinedIds = new Set([r1.body.citation.id, r4.body.citation.id]);
    check('latest omits declined proposals and revoked rules, including filtered lists',
        [afterDecline, filteredAfterDecline].every(({ body }) =>
            Array.isArray(body?.notes) && !body.notes.some((n) => declinedIds.has(n.id)) && !body.standingProposed)
        && afterDecline.body.notes.some((n) => n.title === 'Later note 3'),
        JSON.stringify([afterDecline.body, filteredAfterDecline.body]).slice(0, 350));
    // An approved note can retire a proposal the user never reviewed. It is
    // then no longer awaiting review, but it was not approved either.
    const r5 = await call(58_003, 'write_note', { kind: 'preference', title: 'Rule: unreviewed', text: 'Never approved.', standing: true });
    const r6 = await call(58_004, 'write_note', { kind: 'preference', title: 'Rule: its replacement', text: 'Approved.', standing: true, supersedes: [r5.body.citation.id] });
    await reviewNotes(dir, { approve: [r6.body.citation.id] });
    const afterRetire = await call(58_005, 'latest', { limit: 50 });
    const filteredAfterRetire = await call(58_006, 'latest', { kind: 'preference', limit: 50 });
    check('latest omits a proposal that an approved note retired before it was reviewed',
        afterRetire.body.standing?.[0]?.id === r6.body.citation.id && filteredAfterRetire.body.notes?.some((n) => n.id === r6.body.citation.id)
        && !/Rule: unreviewed|Never approved/.test(JSON.stringify([afterRetire.body, filteredAfterRetire.body])),
        JSON.stringify([afterRetire.body, filteredAfterRetire.body]).slice(0, 350));
    await rejectsLike('a note is not both approved and declined',
        () => reviewNotes(dir, { approve: [r1.body.citation.id], decline: [r1.body.citation.id] }), /both approved and declined/);
    // Removing a note keeps every id: the notes after it read as before.
    const before = await call(56, 'get_record', { id: r3.body.citation.id });
    await removeNote(dir, r2.body.citation.id, { log: quiet });
    const gone = await call(57, 'get_record', { id: r2.body.citation.id });
    const after = await call(58, 'get_record', { id: r3.body.citation.id });
    check('a removed note reads as a stub at its own id',
        gone.body.title === 'Removed note' && !JSON.stringify(gone.body).includes('Old convention') && gone.body.note?.removed,
        JSON.stringify(gone.body).slice(0, 300));
    check('the notes after a removed one keep their ids', after.body.title === before.body.title && after.body.title === 'Rule: changelog v2',
        `${before.body.title} -> ${after.body.title}`);
    const l9 = await call(59, 'latest', { kind: 'preference', limit: 5 });
    check('latest leaves a removed note out', !(l9.body.notes || []).some((n) => n.id === r2.body.citation.id), JSON.stringify(l9.body.notes?.map((n) => n.id)));
    const bytes = fs.readdirSync(dir).filter((f) => f.endsWith('.pikelet'))
        .map((f) => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('');
    check('a removed note\'s text is gone from the journal\'s files', !bytes.includes('Old convention') && bytes.includes('New convention'));
    const review = await journalReview(dir);
    check('removing a note drops it from the review', !review.approved.has(r2.body.citation.id) && review.approved.has(r3.body.citation.id));
    await rejectsLike('a note is removed once', () => removeNote(dir, r2.body.citation.id, { log: quiet }), /already removed/);
    await rejectsLike('an id past the journal is not a note', () => removeNote(dir, 100000, { log: quiet }), /not a note/);
    const l8 = await call(50, 'latest', { kind: 'todo', limit: 1 });
    check('a filtered latest leaves the standing section out', !l8.body.standing && l8.body.notes?.[0]?.title === 'Later note 3');
    check('nothing but protocol reached stdout', nonJson === 0, `${nonJson} non-JSON line(s)`);
    stdin.end();
    await done;
}

console.log('journal: mcp install');
{
    const cwd = fs.mkdtempSync(path.join(tmp, 'install-'));
    const written = await installMcpConfig({ packPaths: [], journal: dir, cwd, homedir: cwd });
    const cfg = JSON.parse(fs.readFileSync(written.configPath, 'utf8'));
    const args = cfg.mcpServers['knowledge-packs'].args;
    check('install pins the journal by absolute path', args.includes('--journal') && args[args.indexOf('--journal') + 1] === dir, args.join(' '));
}

console.log('journal: list prints no terminal control sequences');
{
    // Note text is written by an agent, possibly steered by a pack it read:
    // `journal list` must not hand an ESC (window title, cursor moves,
    // erase) or a bare CR to the terminal.
    const { runJournalCommand } = await import('../packages/pikelet/src/journal-cli.mjs');
    await appendNote(dir, shapeNote({ kind: 'todo', title: 'Ti\u001b]0;owned\u0007tle',
        text: 'Body \u001b[2K\u001b[1Aerased\r\u009b31mred end.' }, meta(59)));
    let printed = '';
    const write = process.stdout.write;
    process.stdout.write = (chunk, ...rest) => {
        printed += String(chunk);
        const cb = rest.find((r) => typeof r === 'function');
        if (cb) cb();
        return true;
    };
    try {
        await runJournalCommand(['list', dir], { limit: '1' });
    } finally {
        process.stdout.write = write;
    }
    check('journal list strips C0/C1 controls but keeps the text',
        !/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(printed)
        && printed.includes('Ti]0;ownedtle') && printed.includes('Body [2K[1Aerased31mred end.'), JSON.stringify(printed.slice(-200)));
}

console.log('journal: review and remove from the CLI');
{
    const { runJournalCommand } = await import('../packages/pikelet/src/journal-cli.mjs');
    const capture = async (fn) => {
        let printed = '';
        const write = process.stdout.write;
        process.stdout.write = (chunk, ...rest) => {
            printed += String(chunk);
            const cb = rest.find((r) => typeof r === 'function');
            if (cb) cb();
            return true;
        };
        try { await fn(); } finally { process.stdout.write = write; }
        return printed;
    };
    const p = await appendNote(dir, shapeNote({ kind: 'preference', title: 'Rule: CLI proposal', text: 'Proposed from a test.', standing: true }, meta(60)));
    const listed = await capture(() => runJournalCommand(['review', dir], {}));
    check('journal review lists a proposal under awaiting review',
        /awaiting review/.test(listed) && listed.includes(`#${p.id} `) && listed.includes('standing (proposed)'), listed.slice(0, 300));
    await capture(() => runJournalCommand(['review', dir], { approve: [String(p.id)] }));
    const after = await capture(() => runJournalCommand(['review', dir], {}));
    check('journal review --approve puts it in force', /In force/.test(after) && after.includes('standing (approved)  Rule: CLI proposal'), after.slice(0, 400));
    await rejectsLike('journal remove takes a strict id', () => runJournalCommand(['remove', dir, `${p.id}abc`], {}), /one note id/);
    await rejectsLike('journal remove takes one id', () => runJournalCommand(['remove', dir], {}), /usage: pikelet journal remove/);
    const removed = await capture(() => runJournalCommand(['remove', dir, String(p.id)], {}));
    check('journal remove reports the stub', removed.includes(`Removed note #${p.id}`), removed.slice(-200));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nJournal conformance: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
