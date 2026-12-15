'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { ALL, GATING, runChecks, makeContext, allowRuleProblem, tokenState } = require('../scripts/lib/checks');
const { PLACEHOLDER_TOKEN } = require('../scripts/lib/config');
const { ENV, createRepo, fakeDeps, fakeGh } = require('./helpers');

function ready(t, depOptions = {}) {
  const repo = createRepo();
  t.after(repo.cleanup);
  repo.git('config', 'core.excludesFile', path.join(repo.dir, '.git', 'no-excludes'));
  return { repo, deps: fakeDeps({ cwd: repo.dir, gh: fakeGh(), ...depOptions }) };
}

const byId = (results) => Object.fromEntries(results.map((r) => [r.id, r]));

test('GATING is a subset of ALL, in the original preflight order', () => {
  const all = ALL.map((c) => c.id);
  const gating = GATING.map((c) => c.id);
  assert.deepEqual(gating.filter((id) => all.includes(id)), gating);
  assert.deepEqual(gating, [
    'key-argument', 'email', 'token', 'git', 'config', 'repo-root', 'at-root',
    'ignore-config', 'ignore-runs', 'ignore-settings', 'origin', 'key-prefix', 'gh',
  ]);
  assert.ok(gating.every((id, i) => i === 0 || all.indexOf(id) > all.indexOf(gating[i - 1])));
});

test('every check is ok on a healthy project', async (t) => {
  const { deps } = ready(t);
  const results = byId(await runChecks(GATING, makeContext(deps, { argv: ['APP-1'] })));

  for (const [id, result] of Object.entries(results)) assert.equal(result.status, 'ok', `${id}: ${result.detail}`);
});

test('dependent checks are skipped when git is missing', async (t) => {
  const deps = fakeDeps({ exec: (file) => (file === 'git' ? { code: 127, stdout: '', stderr: '' } : undefined) });
  const results = byId(await runChecks(ALL, makeContext(deps, { argv: ['APP-1'] })));

  assert.equal(results.git.status, 'fail');
  for (const id of ['config', 'repo-root', 'at-root', 'ignore-config', 'ignore-runs', 'ignore-settings', 'origin', 'key-prefix', 'gh', 'tracked', 'token-state', 'live-jira']) {
    assert.equal(results[id].status, 'skipped', id);
  }
});

test('credentials: missing, placeholder and set', async (t) => {
  const { repo } = ready(t);
  const run = async (env) => byId(await runChecks(GATING, makeContext(fakeDeps({ cwd: repo.dir, gh: fakeGh(), env }), { argv: ['APP-1'] })));

  assert.equal((await run({ T2PR_JIRA_EMAIL: undefined })).email.status, 'fail');
  assert.equal((await run({ T2PR_JIRA_TOKEN: PLACEHOLDER_TOKEN })).token.status, 'fail');
  assert.match((await run({ T2PR_JIRA_TOKEN: PLACEHOLDER_TOKEN })).token.detail, /placeholder/);
  assert.equal((await run({})).token.status, 'ok');
});

test('tracked, key-argument and key-prefix', async (t) => {
  const { repo, deps } = ready(t);
  repo.write('.claude/settings.local.json', '{}');
  repo.git('add', '-f', '.claude/settings.local.json');
  repo.git('commit', '-q', '-m', 'oops');

  const results = byId(await runChecks(ALL, makeContext(deps, { argv: ['WEB-1', 'x'] })));
  assert.equal(results.tracked.status, 'fail');
  assert.match(results.tracked.fix, /git rm --cached/);
  assert.equal(results['key-argument'].status, 'fail');
  assert.equal(results['key-prefix'].status, 'skipped');

  const other = byId(await runChecks(ALL, makeContext(deps, { argv: ['WEB-1'] })));
  assert.equal(other['key-prefix'].status, 'fail');
});

test('tokenState compares by equality', (t) => {
  const { repo, deps } = ready(t);
  assert.equal(tokenState(deps, repo.dir), 'absent');
  const write = (value) => repo.write('.claude/settings.local.json', JSON.stringify({ env: value }));
  write({ T2PR_JIRA_TOKEN: PLACEHOLDER_TOKEN });
  assert.equal(tokenState(deps, repo.dir), 'placeholder');
  write({ T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN });
  assert.equal(tokenState(deps, repo.dir), 'match');
  write({ T2PR_JIRA_TOKEN: 'x' });
  assert.equal(tokenState(deps, repo.dir), 'differs');
  write({});
  assert.equal(tokenState(deps, repo.dir), 'unset');
});

test('allowRuleProblem', () => {
  assert.equal(allowRuleProblem('npm test'), null);
  assert.equal(allowRuleProblem('node --test'), null);
  for (const bad of ['git push', 'npm *', 'a; b', 'a && b', 'a | b', 'a\nb', 'bash -c x', 'node -e 1', 'npx x', '$(x)']) {
    assert.ok(allowRuleProblem(bad), bad);
  }
});
