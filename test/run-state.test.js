'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { run } = require('../scripts/run-state');
const { ENV, createRepo, fakeDeps, gitEnv, writeRecord } = require('./helpers');

const KEY = 'APP-12';
const BRANCH = `t2pr/${KEY}`;
const TITLE = 'fix: show the sum [APP-12]';
const FEATURE = 'feat: show the status [APP-12]';

const bugPart = { name: 'The total', criteria: [], files: [], newTestFiles: [] };
const featurePart = (n, extra = {}) => ({
  name: `Part ${n}`,
  criteria: [`Criterion ${n}`],
  files: [`src/part${n}.js`],
  newTestFiles: [`test/part${n}.test.js`],
  ...extra,
});

/* A repository with feature types, and helpers for the ticket's worktree. */
function setup(t, options = {}) {
  const repo = createRepo({ config: { featureTypes: ['Story'], ...options.config } });
  t.after(repo.cleanup);
  const wt = path.join(repo.dir, '.t2pr', 'worktrees', KEY);
  const runDir = path.join(repo.dir, '.t2pr', 'runs', KEY);
  const wtGit = (...args) => {
    const result = childProcess.spawnSync('git', args, { cwd: wt, env: gitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const worktree = () => repo.git('worktree', 'add', '-q', '-b', BRANCH, wt, 'origin/main');
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(wt, name)), { recursive: true });
    fs.writeFileSync(path.join(wt, name), content);
  };
  const commit = (subject, files = { [`src/${subject.length}-${Date.now()}.js`]: 'x\n' }) => {
    for (const [name, content] of Object.entries(files)) write(name, content);
    wtGit('add', '-A');
    wtGit('commit', '-q', '-m', subject);
    return wtGit('rev-parse', 'HEAD').trim();
  };
  const record = () => JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
  const runFile = (name) => path.join(runDir, name);

  async function state(command, options2 = {}) {
    const argv = [command, '--key', options2.key || KEY];
    if (options2.input !== undefined) {
      fs.mkdirSync(runDir, { recursive: true });
      const file = runFile('state-input.json');
      fs.writeFileSync(file, typeof options2.input === 'string' ? options2.input : JSON.stringify(options2.input));
      argv.push('--input', file);
    }
    if (options2.run) argv.push('--run', options2.run);
    if (options2.ticketHash) argv.push('--ticket-hash', options2.ticketHash);
    const deps = fakeDeps({ cwd: repo.dir, exec: options2.exec });
    const code = run(options2.argv || argv, deps);
    const out = deps.out();
    assert.ok(!out.includes(ENV.T2PR_JIRA_TOKEN) && !deps.err().includes(ENV.T2PR_JIRA_TOKEN));
    if (code === 0) assert.equal(deps.err(), '');
    else assert.match(deps.err(), /^([^\r\n]+\n)+$/);
    return { code, err: deps.err(), json: () => JSON.parse(out), deps };
  }

  // Starts a record and returns its run id.
  async function start(input = { kind: 'bug', ticketHash: 'hash-1', parts: [bugPart] }) {
    const result = await state('start', { input });
    assert.equal(result.code, 0, result.err);
    return result.json().runId;
  }

  const show = (ticketHash = 'hash-1') => state('show', { ticketHash }).then((r) => {
    assert.ok([0, 10].includes(r.code), r.err);
    return r.json();
  });

  return { repo, wt, wtGit, worktree, write, commit, record, runFile, state, start, show };
}

// ---------------------------------------------------------------- arguments

test('exit 2: bad arguments, flags and input', async (t) => {
  const f = setup(t);
  for (const argv of [[], ['nope', '--key', KEY], ['show', '--key', KEY], ['answer', '--key', KEY],
    ['clear', '--key', KEY, '--run', 'x'], ['show', '--key', 'APP', '--ticket-hash', 'h'],
    ['show', '--key', 'WEB-1', '--ticket-hash', 'h'], ['baseline', '--key', KEY, '--input', 'x']]) {
    assert.equal((await f.state(null, { argv })).code, 2, JSON.stringify(argv));
  }
  f.worktree();
  for (const input of ['{ nope', '[]', '"x"']) {
    assert.equal((await f.state('start', { input })).code, 2, input);
  }
  assert.equal((await f.state('start', { input: { kind: 'task', ticketHash: 'h', parts: [bugPart] } })).code, 2);
});

test('the command line sets the exit code', () => {
  const script = path.join(__dirname, '..', 'scripts', 'run-state.js');
  const result = childProcess.spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^usage: run-state\.js/);
});

// ---------------------------------------------------------------- answer

test('answer saves, replaces the same question, and refuses bad answers', async (t) => {
  const f = setup(t);
  const one = await f.state('answer', { input: { answers: [{ question: 'Show closed accounts?', answer: 'No' }] } });
  assert.equal(one.code, 0, one.err);
  assert.deepEqual(one.json(), {});
  const again = await f.state('answer', { input: { answers: [{ question: ' show  CLOSED accounts? ', answer: 'Yes', postedNumber: null }] } });
  assert.equal(again.code, 0, again.err);
  const saved = JSON.parse(fs.readFileSync(f.runFile('answers.json'), 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.answers.length, 1);
  assert.equal(saved.answers[0].answer, 'Yes');
  assert.ok(!Number.isNaN(Date.parse(saved.answers[0].time)));

  for (const answers of [
    [{ question: 'Q?', answer: ' ' }],
    [{ question: '', answer: 'a' }],
    [{ question: 'Q?', answer: `use ${ENV.T2PR_JIRA_TOKEN}` }],
    [{ question: 'Q?', answer: 'a', postedNumber: 1 }],
  ]) {
    assert.equal((await f.state('answer', { input: { answers } })).code, 10, JSON.stringify(answers));
  }
  assert.equal((await f.state('answer', { input: { answers: [] } })).code, 2);
});

test('answer accepts a posted number only for its own text in a counted round', async (t) => {
  const f = setup(t);
  const round = (state, number, text) => ({ state, time: 't', ticketHash: 'h', commentId: null, questions: [{ number, text }] });
  fs.mkdirSync(path.dirname(f.runFile('questions.json')), { recursive: true });
  fs.writeFileSync(f.runFile('questions.json'), JSON.stringify({ rounds: [round('refused', 1, 'Old?'), round('posted', 1, 'New?')] }));
  assert.equal((await f.state('answer', { input: { answers: [{ question: 'Old?', answer: 'a', postedNumber: 1 }] } })).code, 10);
  const ok = await f.state('answer', { input: { answers: [{ question: 'new?', answer: 'a', postedNumber: 1 }] } });
  assert.equal(ok.code, 0, ok.err);
  fs.writeFileSync(f.runFile('questions.json'), '{ nope');
  assert.equal((await f.state('answer', { input: { answers: [{ question: 'Q?', answer: 'a' }] } })).code, 7);
});

test('exit 7: a damaged answers file', async (t) => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.runFile('answers.json')), { recursive: true });
  fs.writeFileSync(f.runFile('answers.json'), JSON.stringify({ version: 1, answers: [{ question: 'Q?' }] }));
  const result = await f.state('show', { ticketHash: 'h' });
  assert.equal(result.code, 7);
  assert.match(result.err, /answers\.json: answer 1: "answer" must be text/);
});

// ---------------------------------------------------------------- start and revise

test('start creates a record from the branch head, and replaces an old or damaged one', async (t) => {
  const f = setup(t);
  assert.equal((await f.state('start', { input: { kind: 'bug', ticketHash: 'h', parts: [bugPart] } })).code, 10);
  f.worktree();
  fs.mkdirSync(path.dirname(f.runFile('run.json')), { recursive: true });
  for (const name of ['run.json', 'body.md', 'pr-body.md']) fs.writeFileSync(f.runFile(name), '{ nope');
  const runId = await f.start();
  const record = f.record();
  assert.equal(record.runId, runId);
  assert.equal(record.base, f.repo.git('rev-parse', 'origin/main').trim());
  assert.equal(record.kind, 'bug');
  assert.deepEqual(record.parts, [{ ...bugPart, noFailingTestReason: null, commit: null, subject: null, attempts: [] }]);
  assert.deepEqual([record.baseline, record.stopNote, record.startOverOnly, record.published], [null, null, false, false]);
  assert.ok(!fs.existsSync(f.runFile('body.md')) && !fs.existsSync(f.runFile('pr-body.md')));
  assert.notEqual(await f.start(), runId);

  f.commit(TITLE);
  const refused = await f.state('start', { input: { kind: 'bug', ticketHash: 'h', parts: [bugPart] } });
  assert.equal(refused.code, 10);
  assert.match(refused.err, /already has commits/);
});

test('start checks the limits of each part', async (t) => {
  const f = setup(t);
  f.worktree();
  const feature = (parts) => ({ kind: 'feature', ticketHash: 'h', parts });
  const files = (n) => Array.from({ length: n }, (_, i) => `src/f${i}.js`);
  const criteria = (n) => Array.from({ length: n }, (_, i) => `C${i}`);
  const refused = [
    [{ kind: 'bug', ticketHash: 'h', parts: [bugPart, bugPart] }, /exactly one part/],
    [{ kind: 'bug', ticketHash: 'h', parts: [{ ...bugPart, files: ['a.js'] }] }, /empty lists/],
    [feature([1, 2, 3, 4, 5].map((n) => featurePart(n))), /5 parts are too many/],
    [feature([featurePart(1, { files: files(16) })]), /16 counted files: the limit is 15/],
    [feature([featurePart(1, { criteria: criteria(9) })]), /9 criteria: the limit is 8/],
    [feature([featurePart(1), featurePart(2, { criteria: ['criterion 1'] })]), /also in part 1/],
    [feature([featurePart(1, { criteria: [] })]), /at least one criterion/],
    [feature([featurePart(1, { files: [] })]), /at least one file/],
    [feature([featurePart(1, { extra: 1 })]), /unknown field "extra"/],
    [feature([]), /at least one part/],
  ];
  for (const [input, pattern] of refused) {
    const result = await f.state('start', { input });
    assert.equal(result.code, 10, JSON.stringify(input).slice(0, 100));
    assert.match(result.err, pattern);
  }
  // Translations and new test files do not count.
  const big = featurePart(1, { files: [...files(15), 'web/locales/en.json', 'test/new.test.js'], newTestFiles: ['test/new.test.js'] });
  await f.start(feature([big, featurePart(2), featurePart(3), featurePart(4)]));
  assert.equal(f.record().parts.length, 4);
});

test('revise replaces the unfinished parts, keeps their attempts, and saves the hash', async (t) => {
  const f = setup(t);
  f.worktree();
  const runId = await f.start({ kind: 'feature', ticketHash: 'h', parts: [featurePart(1), featurePart(2)] });
  await f.state('attempt', { run: runId, input: { summary: 'first try' } });
  const revised = await f.state('revise', { run: runId, input: { ticketHash: 'h2', parts: [featurePart(1), featurePart(2), featurePart(3)] } });
  assert.equal(revised.code, 0, revised.err);
  const record = f.record();
  assert.equal(record.ticketHash, 'h2');
  assert.equal(record.parts.length, 3);
  assert.equal(record.parts[0].attempts[0].summary, 'first try');
  assert.equal((await f.state('revise', { run: runId, input: { ticketHash: 'h', parts: [] } })).code, 10);
  assert.equal((await f.state('revise', { run: runId, input: { parts: [featurePart(1)] } })).code, 2);
  assert.equal((await f.state('revise', { run: 'old', input: { ticketHash: 'h', parts: [featurePart(1)] } })).code, 9);

  // After part 1 is finished, revise sees only the rest.
  f.commit(`${FEATURE} (part 1)`);
  assert.equal((await f.state('part-done', { run: runId })).code, 0);
  const late = await f.state('revise', { run: runId, input: { ticketHash: 'h3', parts: [featurePart(9, { criteria: ['Criterion 1'] })] } });
  assert.equal(late.code, 10);
  assert.match(late.err, /also in part 1/);
  const ok = await f.state('revise', { run: runId, input: { ticketHash: 'h3', parts: [featurePart(2)] } });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(f.record().parts.length, 2);
  assert.ok(f.record().parts[0].commit);
});

// ---------------------------------------------------------------- the run id and progress

test('exit 9 for an old run id, and exit 10 without a record', async (t) => {
  const f = setup(t);
  f.worktree();
  for (const [command, input] of [['baseline', { failing: [] }], ['attempt', { summary: 's' }], ['stop', { note: 'n' }],
    ['check-subject', { subject: TITLE }], ['part-done', undefined], ['revise', { ticketHash: 'h', parts: [bugPart] }]]) {
    assert.equal((await f.state(command, { run: 'x', input })).code, 10, command);
  }
  await f.start();
  for (const [command, input] of [['baseline', { failing: [] }], ['attempt', { summary: 's' }], ['stop', { note: 'n' }],
    ['check-subject', { subject: TITLE }], ['part-done', undefined]]) {
    const result = await f.state(command, { run: 'old', input });
    assert.equal(result.code, 9, command);
    assert.match(result.err, /another session took over this ticket/);
  }
});

test('baseline once, three attempts, and a stop note', async (t) => {
  const f = setup(t);
  f.worktree();
  const runId = await f.start();
  assert.equal((await f.state('baseline', { run: runId, input: { failing: ['old test'] } })).code, 0);
  assert.deepEqual(f.record().baseline, ['old test']);
  assert.equal((await f.state('baseline', { run: runId, input: { failing: [] } })).code, 10);
  for (const left of [2, 1, 0]) {
    const result = await f.state('attempt', { run: runId, input: { summary: `try ${left}` } });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(result.json(), { used: 3 - left, left });
  }
  assert.equal((await f.state('attempt', { run: runId, input: { summary: 'one more' } })).code, 10);
  const stopped = await f.state('stop', { run: runId, input: { note: 'tests fail', startOverOnly: true } });
  assert.equal(stopped.code, 0, stopped.err);
  await f.state('stop', { run: runId, input: { note: 'again' } });
  assert.deepEqual([f.record().stopNote, f.record().startOverOnly], ['again', true]);
  assert.equal((await f.state('stop', { run: runId, input: { note: ' ' } })).code, 2);
});

test('check-subject and part-done for one part', async (t) => {
  const f = setup(t);
  f.worktree();
  const runId = await f.start();
  assert.equal((await f.state('check-subject', { run: runId, input: { subject: TITLE } })).code, 0);
  for (const subject of [`${TITLE} (part 1)`, 'fix: no key', `${'x'.repeat(95)} ${KEY}`, `${TITLE}\nsecond`]) {
    assert.equal((await f.state('check-subject', { run: runId, input: { subject } })).code, 10, subject);
  }
  assert.equal((await f.state('part-done', { run: runId })).code, 10, 'no commit yet');
  const id = f.commit(TITLE);
  f.write('stray.txt', 'x');
  const dirty = await f.state('part-done', { run: runId });
  assert.equal(dirty.code, 10);
  assert.match(dirty.err, /uncommitted/);
  fs.rmSync(path.join(f.wt, 'stray.txt'));
  const done = await f.state('part-done', { run: runId });
  assert.equal(done.code, 0, done.err);
  assert.deepEqual([f.record().parts[0].commit, f.record().parts[0].subject], [id, TITLE]);
  assert.equal((await f.state('part-done', { run: runId })).code, 10, 'every part is finished');
  assert.equal((await f.state('attempt', { run: runId, input: { summary: 's' } })).code, 10);
});

test('check-subject and part-done for several parts', async (t) => {
  const f = setup(t);
  f.worktree();
  const runId = await f.start({ kind: 'feature', ticketHash: 'h', parts: [featurePart(1), featurePart(2)] });
  assert.equal((await f.state('check-subject', { run: runId, input: { subject: `${FEATURE} (part 1)` } })).code, 0);
  assert.equal((await f.state('check-subject', { run: runId, input: { subject: FEATURE } })).code, 10);
  assert.equal((await f.state('check-subject', { run: runId, input: { subject: `${FEATURE} (part 2)` } })).code, 10);
  f.commit(FEATURE);
  const wrong = await f.state('part-done', { run: runId });
  assert.equal(wrong.code, 10);
  assert.match(wrong.err, /does not fit part 1: the subject must end with " \(part 1\)"/);
  f.wtGit('commit', '-q', '--amend', '-m', `${FEATURE} (part 1)`);
  assert.equal((await f.state('part-done', { run: runId })).code, 0);
  f.commit(`${FEATURE} (part 2)`);
  f.commit(`${FEATURE} (part 3)`);
  assert.equal((await f.state('part-done', { run: runId })).code, 10, 'two new commits');
});

test('part-done refuses a worktree that is not the ticket\'s own', async (t) => {
  const f = setup(t);
  f.repo.git('branch', BRANCH, 'origin/main');
  const runId = await f.start();
  fs.mkdirSync(f.wt, { recursive: true });
  const result = await f.state('part-done', { run: runId });
  assert.equal(result.code, 10);
  assert.match(result.err, /not the ticket's own worktree/);
});

// ---------------------------------------------------------------- show

test('show: new, also with an old or damaged record, and the saved answers', async (t) => {
  const f = setup(t);
  let shown = await f.show();
  assert.deepEqual(shown, {
    situation: 'new', worktree: 'missing', record: null, answers: null, commits: [], changes: [], commitsBehind: null, ticketChanged: null,
  });
  fs.mkdirSync(path.dirname(f.runFile('run.json')), { recursive: true });
  fs.writeFileSync(f.runFile('run.json'), '{ nope');
  await f.state('answer', { input: { answers: [{ question: 'Q?', answer: 'A' }] } });
  shown = await f.show();
  assert.equal(shown.situation, 'new');
  assert.equal(shown.answers.answers[0].answer, 'A');
});

test('show: on-host, empty and no-record', async (t) => {
  const f = setup(t);
  f.worktree();
  assert.equal((await f.show()).situation, 'empty');
  f.write('src/a.js', 'x');
  const changed = await f.show();
  assert.equal(changed.situation, 'no-record');
  assert.deepEqual(changed.changes, ['?? src/a.js']);
  fs.rmSync(path.join(f.wt, 'src'), { recursive: true });
  f.commit(TITLE);
  const committed = await f.show();
  assert.equal(committed.situation, 'no-record');
  assert.equal(committed.commits[0].subject, TITLE);
  f.repo.git('push', '-q', 'origin', `${BRANCH}:refs/heads/${BRANCH}`);
  assert.equal((await f.show()).situation, 'on-host');
});

test('show: each situation of a record', async (t) => {
  const f = setup(t);
  f.worktree();
  const runId = await f.start({ kind: 'feature', ticketHash: 'hash-1', parts: [featurePart(1), featurePart(2)] });
  let shown = await f.show();
  assert.equal(shown.situation, 'none-finished');
  assert.equal(shown.record.runId, undefined);
  assert.deepEqual([shown.commitsBehind, shown.ticketChanged], [0, false]);
  assert.equal((await f.show('hash-2')).ticketChanged, true);

  f.commit(`${FEATURE} (part 1)`);
  assert.equal((await f.show()).situation, 'one-extra');
  f.write('dirty.txt', 'x');
  assert.equal((await f.show()).situation, 'mismatch', 'a dirty worktree with an extra commit');
  fs.rmSync(path.join(f.wt, 'dirty.txt'));
  await f.state('part-done', { run: runId });
  assert.equal((await f.show()).situation, 'some-finished');

  f.commit(`${FEATURE} (part 2)`);
  await f.state('part-done', { run: runId });
  assert.equal((await f.show()).situation, 'all-finished');

  f.wtGit('commit', '-q', '--amend', '-m', `${FEATURE} (part 2)`, '--allow-empty');
  shown = await f.show();
  assert.equal(shown.situation, 'mismatch', 'an amended commit with the same subject');
  assert.equal(shown.commits.length, 2);

  // The default branch moved on.
  f.repo.commit('later on main', { 'later.txt': 'x' });
  f.repo.push();
  f.repo.git('fetch', '-q', 'origin');
  assert.equal((await f.show()).commitsBehind, 1);
});

test('show: start-over-only and published', async (t) => {
  const f = setup(t);
  f.worktree();
  const runId = await f.start();
  await f.state('stop', { run: runId, input: { note: 'needs package.json', startOverOnly: true } });
  assert.equal((await f.show()).situation, 'start-over-only');
  const record = f.record();
  fs.writeFileSync(f.runFile('run.json'), JSON.stringify({ ...record, published: true }));
  assert.equal((await f.show()).situation, 'published');
});

test('show: a branch without its worktree, a leftover folder, and a damaged record', async (t) => {
  const f = setup(t);
  f.repo.git('branch', BRANCH, 'origin/main');
  const missing = await f.show();
  assert.deepEqual([missing.situation, missing.worktree], ['empty', 'missing']);

  fs.mkdirSync(f.wt, { recursive: true });
  const leftover = await f.state('show', { ticketHash: 'h' });
  assert.equal(leftover.code, 10);
  assert.equal(leftover.json().worktree, 'invalid');
  assert.match(leftover.err, /git worktree prune/);
  fs.rmSync(f.wt, { recursive: true });

  fs.mkdirSync(path.dirname(f.runFile('run.json')), { recursive: true });
  fs.writeFileSync(f.runFile('run.json'), '{ nope');
  const damaged = await f.state('show', { ticketHash: 'h' });
  assert.equal(damaged.code, 7);
  assert.match(damaged.err, /run\.json: not valid JSON/);
});

// ---------------------------------------------------------------- continue and clear

test('continue issues a new id, clears the note, gives three more attempts, and keeps startOverOnly', async (t) => {
  const f = setup(t);
  f.worktree();
  const runId = await f.start();
  for (let i = 0; i < 3; i += 1) await f.state('attempt', { run: runId, input: { summary: `try ${i}` } });
  await f.state('stop', { run: runId, input: { note: 'tests fail' } });
  const result = await f.state('continue');
  assert.equal(result.code, 0, result.err);
  const next = result.json().runId;
  assert.notEqual(next, runId);
  const record = f.record();
  assert.equal(record.stopNote, null);
  assert.equal(record.parts[0].attempts.length, 3);
  assert.ok(record.parts[0].attempts.every((a) => a.active === false));
  assert.deepEqual((await f.state('attempt', { run: next, input: { summary: 'again' } })).json(), { used: 1, left: 2 });
  assert.equal((await f.state('attempt', { run: runId, input: { summary: 'old' } })).code, 9);

  await f.state('stop', { run: next, input: { note: 'merge first', startOverOnly: true } });
  const again = await f.state('continue');
  assert.equal(again.code, 0, again.err);
  assert.equal(f.record().startOverOnly, true);
});

test('continue refuses new, empty, no-record, mismatch, published and on-host', async (t) => {
  const f = setup(t);
  assert.equal((await f.state('continue')).code, 10, 'new');
  f.worktree();
  assert.equal((await f.state('continue')).code, 10, 'empty');
  f.write('a.txt', 'x');
  assert.equal((await f.state('continue')).code, 10, 'no-record');
  fs.rmSync(path.join(f.wt, 'a.txt'));
  await f.start();
  f.commit('unrelated subject');
  assert.equal((await f.state('continue')).code, 10, 'mismatch');
  f.wtGit('reset', '-q', '--hard', 'HEAD~1');
  fs.writeFileSync(f.runFile('run.json'), JSON.stringify({ ...f.record(), published: true }));
  assert.equal((await f.state('continue')).code, 10, 'published');
  f.repo.git('push', '-q', 'origin', `${BRANCH}:refs/heads/${BRANCH}`);
  const onHost = await f.state('continue');
  assert.equal(onHost.code, 10);
  assert.match(onHost.err, /on-host/);
});

test('continue then part-done records an extra commit', async (t) => {
  const f = setup(t);
  f.worktree();
  await f.start();
  f.commit(TITLE);
  assert.equal((await f.show()).situation, 'one-extra');
  const next = (await f.state('continue')).json().runId;
  assert.equal((await f.state('part-done', { run: next })).code, 0);
  assert.equal((await f.show()).situation, 'all-finished');
});

test('clear refuses while the branch or worktree exists, then deletes the record and bodies', async (t) => {
  const f = setup(t);
  f.worktree();
  await f.start();
  fs.writeFileSync(f.runFile('body.md'), 'b');
  await f.state('answer', { input: { answers: [{ question: 'Q?', answer: 'A' }] } });
  assert.equal((await f.state('clear')).code, 10);
  f.repo.git('worktree', 'remove', '--force', f.wt);
  assert.equal((await f.state('clear')).code, 10, 'the branch still exists');
  f.repo.git('branch', '-D', BRANCH);
  const result = await f.state('clear');
  assert.equal(result.code, 0, result.err);
  assert.ok(!fs.existsSync(f.runFile('run.json')) && !fs.existsSync(f.runFile('body.md')));
  assert.ok(fs.existsSync(f.runFile('answers.json')));
});

test('exit 11 when git fails, and a bug record with empty lists is valid', async (t) => {
  const f = setup(t);
  f.worktree();
  await f.start();
  writeRecord(f.repo, KEY);
  const exec = (file, args) => (file === 'git' && args.includes('ls-remote') ? { code: 128, stdout: '', stderr: 'broken' } : undefined);
  const result = await f.state('show', { ticketHash: 'h', exec });
  assert.equal(result.code, 11);
  assert.match(result.err, /broken/);
  assert.equal((await f.show()).situation, 'none-finished');
});
