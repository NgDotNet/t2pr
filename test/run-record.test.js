'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rr = require('../scripts/lib/run-record');
const { createRepo, fakeDeps, writeRecord } = require('./helpers');

const KEY = 'APP-12';

test('subjectFits checks only the form, for one and several parts', () => {
  const one = 'fix: show the sum [APP-12]';
  assert.equal(rr.subjectFits(one, KEY, 1, 1), null);
  assert.match(rr.subjectFits(`${one} (part 1)`, KEY, 1, 1), /must not end with a part number/);
  assert.equal(rr.subjectFits(`${one} (part 2)`, KEY, 2, 3), null);
  assert.match(rr.subjectFits(`${one} (part 1)`, KEY, 2, 3), /must end with " \(part 2\)"/);
  assert.match(rr.subjectFits(one, KEY, 1, 2), /must end with/);
  assert.match(rr.subjectFits('fix: show the sum', KEY, 1, 1), /does not contain APP-12/);
  assert.match(rr.subjectFits(`${'x'.repeat(94)} ${KEY}`, KEY, 1, 1), /101 characters/);
  assert.match(rr.subjectFits(`${one}\nmore`, KEY, 1, 1), /one line/);
  assert.match(rr.subjectFits(' ', KEY, 1, 1), /empty/);
  assert.deepEqual(rr.LIMITS, { parts: 4, countedFiles: 15, criteria: 8, attempts: 3 });
});

test('assertOwnWorktree refuses a leftover folder while the main checkout has the branch', (t) => {
  const repo = createRepo();
  t.after(repo.cleanup);
  repo.git('checkout', '-q', '-b', `t2pr/${KEY}`);
  const folder = path.join(repo.dir, '.t2pr', 'worktrees', KEY);
  fs.mkdirSync(folder, { recursive: true });
  const deps = fakeDeps({ cwd: repo.dir });
  assert.throws(() => rr.assertOwnWorktree(deps, KEY), { code: 'worktree-invalid', message: /git does not list it/ });

  repo.git('checkout', '-q', 'main');
  fs.rmSync(folder, { recursive: true });
  repo.git('worktree', 'add', '-q', folder, `t2pr/${KEY}`);
  assert.doesNotThrow(() => rr.assertOwnWorktree(deps, KEY));
});

test('a replace ref that changes parents cannot hide a commit', (t) => {
  const repo = createRepo();
  t.after(repo.cleanup);
  repo.git('checkout', '-q', '-b', `t2pr/${KEY}`);
  const first = repo.commit('fix: one [APP-12]', { 'a.js': 'a' });
  const second = repo.commit('fix: two [APP-12]', { 'b.js': 'b' });
  const record = writeRecord(repo, KEY, { parts: 1 });
  record.parts[0].commit = first;
  // A replacement of the second commit whose parent is the base: with replace
  // refs, git would show only one commit after the base.
  const fake = repo.git('commit-tree', `${second}^{tree}`, '-p', record.base, '-m', 'fix: one [APP-12]').trim();
  repo.git('replace', second, fake);
  const commits = rr.branchCommits(fakeDeps({ cwd: repo.dir }), KEY, record.base);
  assert.deepEqual(commits.map((c) => c.id), [first, second]);
  assert.deepEqual(commits[1].parents, [first]);
  assert.equal(rr.compareWithGit(record, commits), 'mismatch');
});

test('compareWithGit: match, one-extra and mismatch', () => {
  const base = 'a'.repeat(40);
  const id = (n) => String(n).repeat(40);
  const record = {
    key: KEY,
    base,
    parts: [
      { commit: id(1), subject: 's' },
      { commit: null, subject: null },
    ],
  };
  const c = (n, parent, subject = `feat [APP-12] (part ${n})`) => ({ id: id(n), parents: [parent], subject });
  assert.equal(rr.compareWithGit(record, [c(1, base)]), 'match');
  assert.equal(rr.compareWithGit(record, [c(1, base), c(2, id(1))]), 'one-extra');
  assert.equal(rr.compareWithGit(record, [c(1, base), c(2, id(1), 'feat [APP-12]')]), 'mismatch');
  assert.equal(rr.compareWithGit(record, []), 'mismatch');
  assert.equal(rr.compareWithGit(record, [c(3, base)]), 'mismatch');
  assert.equal(rr.compareWithGit(record, [c(1, id(9))]), 'mismatch');
  assert.equal(rr.compareWithGit(record, [c(1, base), { ...c(2, id(1)), parents: [id(1), id(5)] }]), 'mismatch');
});

test('loadRecord checks every field and names the file', (t) => {
  const repo = createRepo();
  t.after(repo.cleanup);
  repo.git('branch', `t2pr/${KEY}`);
  const good = writeRecord(repo, KEY);
  const deps = fakeDeps({ cwd: repo.dir });
  assert.deepEqual(rr.loadRecord(deps, KEY), good);
  const file = path.join(repo.dir, '.t2pr', 'runs', KEY, 'run.json');
  const part = good.parts[0];
  for (const bad of [
    { ...good, version: 2 }, { ...good, key: 'APP-1' }, { ...good, kind: 'task' }, { ...good, base: 'main' },
    { ...good, runId: '' }, { ...good, baseline: 'x' }, { ...good, published: 'no' },
    { ...good, parts: [part, part] }, { ...good, parts: [{ ...part, commit: good.base }] },
    { ...good, kind: 'feature', parts: [part, { ...part, commit: good.base, subject: 's' }] },
    { ...good, parts: [{ ...part, attempts: [{ time: 't', summary: 's' }] }] },
  ]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => rr.loadRecord(deps, KEY), { code: 'record-invalid', message: /run\.json: \S/ }, JSON.stringify(bad).slice(0, 80));
  }
  fs.rmSync(file);
  assert.equal(rr.loadRecord(deps, KEY), null);
  assert.equal(rr.loadAnswers(deps, KEY), null);
});

test('saveRecord sets the last activity time', (t) => {
  const repo = createRepo();
  t.after(repo.cleanup);
  repo.git('branch', `t2pr/${KEY}`);
  const record = writeRecord(repo, KEY);
  const deps = fakeDeps({ cwd: repo.dir });
  rr.saveRecord(deps, KEY, record);
  assert.notEqual(rr.loadRecord(deps, KEY).lastActivity, '2026-12-18T00:00:00.000Z');
  assert.match(rr.newRunId(), /^[0-9a-f]{24}$/);
});
