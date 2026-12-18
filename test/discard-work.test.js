'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { run } = require('../scripts/discard-work');
const { createRepo, fakeDeps, gitEnv, writeRecord } = require('./helpers');

const KEY = 'APP-12';
const BRANCH = `t2pr/${KEY}`;
const FEATURE = 'feat: show the status [APP-12]';

/*
 * A worktree with `finished` recorded parts out of `parts`, and unfinished
 * work: a changed, a new and a deleted file, and an ignored one.
 */
function setup(t, { parts = 2, finished = 1 } = {}) {
  const repo = createRepo({ config: { featureTypes: ['Story'] }, files: { 'keep.txt': 'keep\n', 'gone.txt': 'gone\n' } });
  t.after(repo.cleanup);
  const wt = path.join(repo.dir, '.t2pr', 'worktrees', KEY);
  const runDir = path.join(repo.dir, '.t2pr', 'runs', KEY);
  repo.git('worktree', 'add', '-q', '-b', BRANCH, wt, 'origin/main');
  const wtGit = (...args) => {
    const result = childProcess.spawnSync('git', args, { cwd: wt, env: gitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(wt, name)), { recursive: true });
    fs.writeFileSync(path.join(wt, name), content);
  };
  for (let n = 1; n <= finished; n += 1) {
    write(`src/part${n}.js`, `${n}\n`);
    wtGit('add', '-A');
    wtGit('commit', '-q', '-m', parts === 1 ? 'fix: show the sum [APP-12]' : `${FEATURE} (part ${n})`);
  }
  const record = writeRecord(repo, KEY, { parts, kind: parts === 1 ? 'bug' : 'feature' });
  fs.writeFileSync(path.join(runDir, 'body.md'), 'body');
  fs.writeFileSync(path.join(runDir, 'pr-body.md'), 'short body');
  // Unfinished work.
  write('keep.txt', 'changed\n');
  write('src/new.js', 'new\n');
  fs.rmSync(path.join(wt, 'gone.txt'));
  write('.t2pr/ignored.txt', 'ignored\n');
  const head = wtGit('rev-parse', 'HEAD').trim();

  async function discard(to, options = {}) {
    const deps = fakeDeps({ cwd: repo.dir, exec: options.exec });
    const argv = options.argv || ['--key', KEY, '--run', options.run || 'run-1', '--to', to];
    const code = run(argv, deps);
    if (code !== 0) {
      assert.equal(deps.out(), '');
      assert.match(deps.err(), /^([^\r\n]+\n)+$/);
    }
    return { code, err: deps.err(), json: () => JSON.parse(deps.out()) };
  }

  const savedRefs = () => repo.git('for-each-ref', '--format=%(refname)', 'refs/t2pr/').split('\n').filter(Boolean);
  const status = () => wtGit('status', '--porcelain', '--untracked-files=all');
  return { repo, wt, wtGit, runDir, record, head, discard, savedRefs, status };
}

// Nothing changed: the work, the commits and the record are as before.
function assertUntouched(f) {
  assert.equal(f.wtGit('rev-parse', 'HEAD').trim(), f.head);
  assert.equal(fs.readFileSync(path.join(f.wt, 'keep.txt'), 'utf8'), 'changed\n');
  assert.ok(fs.existsSync(path.join(f.wt, 'src/new.js')));
  assert.ok(fs.existsSync(path.join(f.runDir, 'run.json')));
}

test('--to part saves everything, returns to the last finished commit, and keeps the record', async (t) => {
  const f = setup(t);
  const result = await f.discard('part');
  assert.equal(result.code, 0, result.err);
  const { saved, restore, remove } = result.json();
  assert.match(saved, /^refs\/t2pr\/saved\/APP-12\/\d{8}T\d{9}Z$/);
  assert.ok(!saved.includes(':'));
  assert.equal(restore, `git branch t2pr-saved/${KEY}-${saved.split('/').pop()} ${saved}`);
  assert.equal(remove, `git update-ref -d ${saved}`);
  assert.equal(f.wtGit('rev-parse', 'HEAD').trim(), f.record.parts[0].commit);
  assert.equal(f.status(), '');
  assert.equal(fs.readFileSync(path.join(f.wt, 'keep.txt'), 'utf8'), 'keep\n');
  assert.ok(fs.existsSync(path.join(f.wt, 'gone.txt')));
  assert.ok(!fs.existsSync(path.join(f.wt, 'src/new.js')));
  assert.ok(fs.existsSync(path.join(f.wt, '.t2pr/ignored.txt')), 'ignored files stay');
  assert.ok(fs.existsSync(path.join(f.runDir, 'run.json')));
  assert.ok(fs.existsSync(path.join(f.runDir, 'body.md')));

  // Changed, new and deleted files come back from the copy.
  assert.equal(f.repo.git('show', `${saved}:keep.txt`), 'changed\n');
  assert.equal(f.repo.git('show', `${saved}:src/new.js`), 'new\n');
  assert.ok(!f.repo.git('ls-tree', '-r', '--name-only', saved).split('\n').includes('gone.txt'));
  assert.equal(f.repo.git('rev-parse', `${saved}^`).trim(), f.head);
});

test('--to part without a finished part returns to the base commit', async (t) => {
  const f = setup(t, { parts: 1, finished: 0 });
  const result = await f.discard('part');
  assert.equal(result.code, 0, result.err);
  assert.equal(f.wtGit('rev-parse', 'HEAD').trim(), f.record.base);
  assert.equal(f.status(), '');
});

test('--to base keeps the commits only in the copy, and deletes the record and bodies', async (t) => {
  const f = setup(t, { parts: 3, finished: 2 });
  let recordAtReset;
  const exec = (file, args) => {
    if (file === 'git' && args.includes('reset')) recordAtReset = fs.existsSync(path.join(f.runDir, 'run.json'));
    return undefined;
  };
  const result = await f.discard('base', { exec });
  assert.equal(result.code, 0, result.err);
  assert.equal(recordAtReset, false, 'the record is deleted before the reset');
  assert.equal(f.wtGit('rev-parse', 'HEAD').trim(), f.record.base);
  for (const name of ['run.json', 'body.md', 'pr-body.md']) assert.ok(!fs.existsSync(path.join(f.runDir, name)), name);
  const { saved } = result.json();
  assert.equal(f.repo.git('rev-list', '--count', `${f.record.base}..${saved}`).trim(), '3');
});

test('an existing copy with the same name is never replaced', async (t) => {
  const f = setup(t);
  let existing;
  const exec = (file, args) => {
    const at = args.indexOf('update-ref');
    if (file === 'git' && at !== -1 && args[at + 1].startsWith('refs/t2pr/saved/')) {
      existing = args[at + 1];
      f.repo.git('update-ref', existing, f.record.base);
    }
    return undefined;
  };
  const result = await f.discard('part', { exec });
  assert.equal(result.code, 11);
  assert.match(result.err, /update-ref/);
  assert.equal(f.repo.git('rev-parse', existing).trim(), f.record.base);
  assertUntouched(f);
});

test('nothing is discarded when saving fails', async (t) => {
  const f = setup(t);
  for (const command of ['write-tree', 'commit-tree']) {
    const exec = (file, args) => (file === 'git' && args.includes(command) ? { code: 128, stdout: '', stderr: 'broken' } : undefined);
    const result = await f.discard('part', { exec });
    assert.equal(result.code, 11, command);
    assert.match(result.err, /broken/);
    assert.match(result.err, /current head is/);
    assertUntouched(f);
  }
  assert.deepEqual(f.savedRefs(), []);
});

test('refused: an old run id, no record, a damaged record, commits that differ, the branch on the host', async (t) => {
  const f = setup(t);
  assert.equal((await f.discard('part', { run: 'old' })).code, 9);
  assert.equal((await f.discard('middle')).code, 2);
  assert.equal((await f.discard(null, { argv: ['--key', KEY, '--to', 'part'] })).code, 2);

  const file = path.join(f.runDir, 'run.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{ nope');
  assert.equal((await f.discard('part')).code, 10);
  fs.rmSync(file);
  const missing = await f.discard('part');
  assert.equal(missing.code, 10);
  assert.match(missing.err, /no record/);
  fs.writeFileSync(file, good);

  f.wtGit('commit', '-q', '--allow-empty', '-m', 'unrelated');
  f.wtGit('commit', '-q', '--allow-empty', '-m', 'another');
  const differ = await f.discard('part');
  assert.equal(differ.code, 10);
  assert.match(differ.err, /differ from the record/);
  f.wtGit('reset', '-q', '--soft', 'HEAD~2');

  f.repo.git('push', '-q', 'origin', `${f.record.parts[0].commit}:refs/heads/${BRANCH}`);
  const onHost = await f.discard('part');
  assert.equal(onHost.code, 10);
  assert.match(onHost.err, /is on origin/);
  assert.deepEqual(f.savedRefs(), []);
  assertUntouched(f);
});

test('one extra commit that is not recorded is allowed and saved', async (t) => {
  const f = setup(t);
  f.wtGit('add', '-A');
  f.wtGit('commit', '-q', '-m', `${FEATURE} (part 2)`);
  const extra = f.wtGit('rev-parse', 'HEAD').trim();
  const result = await f.discard('part');
  assert.equal(result.code, 0, result.err);
  assert.equal(f.repo.git('rev-parse', `${result.json().saved}^`).trim(), extra);
  assert.equal(f.wtGit('rev-parse', 'HEAD').trim(), f.record.parts[0].commit);
});

test('a leftover folder is refused', async (t) => {
  const f = setup(t);
  f.repo.git('worktree', 'remove', '--force', f.wt);
  fs.mkdirSync(f.wt, { recursive: true });
  const result = await f.discard('part');
  assert.equal(result.code, 10);
  assert.match(result.err, /not the ticket's own worktree/);
  assert.deepEqual(f.savedRefs(), []);
});

test('the command line sets the exit code', () => {
  const script = path.join(__dirname, '..', 'scripts', 'discard-work.js');
  const result = childProcess.spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^usage: discard-work\.js/);
});
