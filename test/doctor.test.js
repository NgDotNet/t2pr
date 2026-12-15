'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { run } = require('../scripts/doctor');
const { PLACEHOLDER_TOKEN } = require('../scripts/lib/config');
const { ENV, createRepo, fakeDeps, fakeGh, fakeJira, jsonResponse, timeoutError } = require('./helpers');

function setup(t, repoOptions = {}, depOptions = {}) {
  const repo = createRepo(repoOptions);
  t.after(repo.cleanup);
  repo.git('config', 'core.excludesFile', path.join(repo.dir, '.git', 'no-excludes'));
  const request = depOptions.request || fakeJira();
  const deps = fakeDeps({ cwd: repo.dir, gh: fakeGh(), ...depOptions, request });
  return { repo, deps, request };
}

const lineOf = (deps, id) => deps.out().split('\n').find((line) => line.includes(`] ${id}:`));
const writeSettings = (repo, value) => repo.write('.claude/settings.local.json', JSON.stringify(value));

test('a ready project: every check listed once, live check passes, exit 0', async (t) => {
  const { repo, deps, request } = setup(t);
  writeSettings(repo, { env: { T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN }, permissions: { allow: ['Bash(node --test)'] } });

  const code = await run([], deps);

  assert.equal(code, 0, deps.out());
  assert.match(deps.out(), /^doctor: read-only/);
  assert.match(deps.out(), /\[ok\] live-jira: token authenticates/);
  assert.match(deps.out(), /\[skipped\] key-prefix: no key given/);
  assert.match(deps.out(), /\[ok\] token-state/);
  assert.match(deps.out(), /Setup looks ready for \/t2pr:start\n$/);
  assert.equal(request.calls.length, 2);
  assert.ok(!deps.out().includes(ENV.T2PR_JIRA_TOKEN));
  assert.ok(!deps.out().includes(ENV.T2PR_JIRA_EMAIL));
  assert.ok(!deps.calls.some((c) => c.file === 'git' && c.args[0] === 'fetch'));
});

test('a placeholder token: no request, names the file and key, exit 2', async (t) => {
  const { repo, deps, request } = setup(t, {}, { env: { T2PR_JIRA_TOKEN: PLACEHOLDER_TOKEN } });
  writeSettings(repo, { env: { T2PR_JIRA_TOKEN: PLACEHOLDER_TOKEN } });

  assert.equal(await run([], deps), 2);
  assert.equal(request.calls.length, 0);
  assert.match(deps.out(), /\[fail\] token: .*placeholder/);
  assert.match(deps.out(), /fix: replace the placeholder at env\.T2PR_JIRA_TOKEN in \.claude\/settings\.local\.json/);
  assert.match(deps.out(), /\[skipped\] live-jira/);
});

test('every failing check is reported in one run', async (t) => {
  const { deps } = setup(
    t,
    { files: { '.gitignore': '' }, config: { gitRemote: 'https://github.com/example/other.git' } },
    { gh: fakeGh({ repoViewFails: true }), env: { T2PR_JIRA_EMAIL: undefined, T2PR_JIRA_TOKEN: undefined } },
  );

  assert.equal(await run([], deps), 2);
  for (const id of ['email', 'token', 'ignore-config', 'ignore-runs', 'ignore-settings', 'origin', 'gh']) {
    assert.match(lineOf(deps, id), /^\[fail\]/, id);
  }
  assert.match(deps.out(), /\d+ problem\(s\)\n$/);
});

test('token-state: placeholder, differs, match, unset, absent; none prints a value', async (t) => {
  const cases = [
    [{ env: { T2PR_JIRA_TOKEN: PLACEHOLDER_TOKEN } }, /\[fail\] token-state/],
    [{ env: { T2PR_JIRA_TOKEN: 'other-secret-9' } }, /\[warn\] token-state: .*different/],
    [{ env: { T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN } }, /\[ok\] token-state/],
    [{ env: {} }, /\[warn\] token-state: .*not set/],
    [null, /\[warn\] token-state: .*does not exist/],
  ];
  for (const [settings, pattern] of cases) {
    const { repo, deps } = setup(t);
    if (settings) writeSettings(repo, settings);
    await run(['--no-network'], deps);
    assert.match(deps.out(), pattern);
    for (const secret of [ENV.T2PR_JIRA_TOKEN, 'other-secret-9']) assert.ok(!deps.out().includes(secret));
  }
});

test('a settings token that differs from the session skips the live check with the restart fix', async (t) => {
  const { repo, deps, request } = setup(t);
  writeSettings(repo, { env: { T2PR_JIRA_TOKEN: 'brand-new-token' } });

  const code = await run([], deps);

  assert.equal(code, 0);
  assert.equal(request.calls.length, 0);
  assert.match(deps.out(), /\[skipped\] live-jira: .*different/);
  assert.match(deps.out(), /fix: restart Claude Code/);
});

test('each live outcome maps to a line and an exit code', async (t) => {
  const cases = [
    [{ search: jsonResponse(401, {}) }, /\[fail\] live-jira: email or token is wrong/, 2],
    [{ search: jsonResponse(403, {}) }, /\[warn\] live-jira: not verified: scope or permission/, 0],
    [{ search: jsonResponse(404, {}) }, /\[warn\] live-jira: not verified: project not visible/, 0],
    [{ tenant: jsonResponse(404, {}) }, /\[fail\] live-jira: jiraSite .* is wrong/, 2],
    [{ search: jsonResponse(429, {}) }, /\[warn\] live-jira: could not check/, 3],
    [{ search: jsonResponse(503, {}) }, /\[warn\] live-jira: could not check/, 3],
    [{ search: timeoutError() }, /\[warn\] live-jira: could not check/, 3],
    [{ search: new Error('boom echoing secret') }, /\[warn\] live-jira: could not check/, 3],
  ];
  for (const [options, pattern, exit] of cases) {
    const { repo, deps, request } = setup(t, {}, { request: fakeJira(options) });
    writeSettings(repo, { env: { T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN } });
    assert.equal(await run([], deps), exit, deps.out());
    assert.match(deps.out(), pattern);
    assert.ok(request.calls.length <= 2);
    assert.ok(!deps.out().includes('echoing secret'));
  }
});

test('a warn-only run says ready and exits 0', async (t) => {
  const { repo, deps } = setup(t, {}, { request: fakeJira({ search: jsonResponse(403, {}) }) });
  writeSettings(repo, { env: { T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN } });

  assert.equal(await run([], deps), 0);
  assert.match(deps.out(), /Setup looks ready/);
});

test('--no-network skips the live check and gh', async (t) => {
  const gh = fakeGh();
  const { deps, request } = setup(t, {}, { gh });
  await run(['--no-network'], deps);

  assert.match(deps.out(), /\[skipped\] live-jira: skipped by --no-network/);
  assert.match(deps.out(), /\[skipped\] gh: skipped by --no-network/);
  assert.equal(request.calls.length, 0);
  assert.equal(gh.calls.length, 0);
});

test('allow rules, push rule and leftover worktrees are warnings', async (t) => {
  const { repo, deps } = setup(t);
  writeSettings(repo, { env: { T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN }, permissions: { allow: ['Bash(git push)'] } });
  repo.git('worktree', 'add', '-b', 't2pr/APP-1', '.t2pr/worktrees/APP-1');

  await run(['--no-network'], deps);

  assert.match(lineOf(deps, 'allow-rules'), /^\[warn\].*no allow rule "Bash\(node --test\)"/);
  assert.match(lineOf(deps, 'push-rule'), /^\[warn\]/);
  assert.match(lineOf(deps, 'worktrees'), /^\[warn\].*t2pr\/APP-1/);
});

test('doctor changes nothing', async (t) => {
  const { repo, deps } = setup(t);
  writeSettings(repo, { env: { T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN } });
  const snapshot = () => [repo.git('status', '--porcelain'), repo.git('for-each-ref')].join('\n');
  const before = snapshot();

  await run([], deps);

  assert.equal(snapshot(), before);
});
