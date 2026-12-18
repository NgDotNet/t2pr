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
    [{ search: jsonResponse(400, {}) }, /\[warn\] live-jira: not verified: Jira rejected the query/, 3],
    [{ search: jsonResponse(400, { errorMessages: ['Unbounded query echoing secret'] }) }, /\[warn\] live-jira: not verified: Jira rejected/, 3],
    [{ search: { status: 400, headers: {}, body: '<html>echoing secret</html>' } }, /\[warn\] live-jira: not verified: Jira rejected/, 3],
    [{ search: jsonResponse(400, { errorMessages: ["The value 'APP' does not exist for the field 'project'."] }) }, /\[fail\] live-jira: project APP does not exist or is not visible.*\n\s*fix: check projectKey in \.t2pr\.json/, 2],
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
    assert.equal(deps.out().includes('Setup looks ready'), exit === 0);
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

  assert.match(lineOf(deps, 'allow-rules'), /^\[warn\].*testCommand: no exact allow rule in /);
  assert.match(lineOf(deps, 'push-rule'), /^\[warn\]/);
  assert.match(lineOf(deps, 'worktrees'), /^\[warn\].*t2pr\/APP-1/);
  assert.match(
    fixOf(deps, 'worktrees'),
    /continue each with \/t2pr:start <KEY> in a new session; to discard one, run git worktree remove --force <path> and git branch -D <branch>, which delete its unpushed commits$/,
  );
  const probes = deps.calls.filter((call) => call.args[0] === 'check-ignore').map((call) => call.args.at(-1));
  assert.ok(probes.includes('.t2pr/runs/KEY/report.md'), probes.join(', '));
});

const fixOf = (deps, id) => {
  const lines = deps.out().split('\n');
  return lines[lines.findIndex((line) => line.includes(`] ${id}:`)) + 1];
};

test('allow-rules: a refused command gets advice that works, even when its rule exists', async (t) => {
  const command = 'npm ci && npm run build';
  const { repo, deps } = setup(t, { config: { setupCommand: command } });
  writeSettings(repo, { permissions: { allow: [`Bash(${command})`, 'Bash(node --test)'] } });

  await run(['--no-network'], deps);

  assert.match(lineOf(deps, 'allow-rules'), /^\[warn\] allow-rules: setupCommand contains shell characters, so setup did not add an allow rule for it/);
  assert.match(fixOf(deps, 'allow-rules'), /fix: for setupCommand, use a single command.*\.t2pr\.json, or accept the prompt$/);
  assert.doesNotMatch(fixOf(deps, 'allow-rules'), /t2pr:setup|permissions\.allow/);
});

test('allow-rules: a missing rule is described as optional', async (t) => {
  const { deps } = setup(t);

  await run(['--no-network'], deps);

  assert.match(lineOf(deps, 'allow-rules'), /^\[warn\].*you may be prompted$/);
  assert.match(fixOf(deps, 'allow-rules'), /fix: for testCommand, the rule is optional: .*permissions\.allow/);
  assert.doesNotMatch(fixOf(deps, 'allow-rules'), /single command/);
});

test('allow-rules: a refused and a missing rule each get their own fix', async (t) => {
  const { deps } = setup(t, { config: { setupCommand: 'npm ci && npm run build' } });

  await run(['--no-network'], deps);

  assert.match(fixOf(deps, 'allow-rules'), /for setupCommand, use a single command.*; for testCommand, the rule is optional/);
});

test('allow-rules: an exact rule in shared project or user settings counts', async (t) => {
  const settings = JSON.stringify({ permissions: { allow: ['Bash(node --test)'] } });
  const homeName = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const cases = [
    ['.claude/settings.json', () => ({})],
    ['.t2pr/home/.claude/settings.json', (dir) => ({ [homeName]: path.join(dir, '.t2pr/home') })],
    ['.t2pr/config/settings.json', (dir) => ({ CLAUDE_CONFIG_DIR: path.join(dir, '.t2pr/config') })],
  ];
  for (const [file, env] of cases) {
    const { repo, deps } = setup(t);
    Object.assign(deps.env, env(repo.dir));
    repo.write(file, settings);

    await run(['--no-network'], deps);

    assert.match(lineOf(deps, 'allow-rules'), /^\[ok\]/, file);
  }
});

test('allow-rules: an unparseable settings file does not hide a rule in another', async (t) => {
  const { repo, deps } = setup(t);
  repo.write('.claude/settings.json', '{ not json');
  writeSettings(repo, { permissions: { allow: ['Bash(node --test)'] } });

  await run(['--no-network'], deps);

  assert.match(lineOf(deps, 'allow-rules'), /^\[ok\]/);
});

test('allow-rules: a command the guard blocks fails, and is not told to accept a prompt', async (t) => {
  for (const command of ['git push origin', 'npm test && git push']) {
    const { deps } = setup(t, { config: { testCommand: command } });

    assert.equal(await run(['--no-network'], deps), 2);

    assert.match(lineOf(deps, 'allow-rules'), /^\[fail\].*testCommand contains "git push", which the start guard blocks/);
    assert.match(fixOf(deps, 'allow-rules'), /fix: change testCommand in \.t2pr\.json/);
    assert.doesNotMatch(fixOf(deps, 'allow-rules'), /accept the prompt/);
    assert.doesNotMatch(deps.out(), /Setup looks ready/);
  }
});

test('allow-rules: a command that pushes only when read as PowerShell is a warning', async (t) => {
  const { deps } = setup(t, { config: { testCommand: 'npm test -- -t "blocks \\"a; git push origin\\""' } });

  await run(['--no-network'], deps);

  assert.match(lineOf(deps, 'allow-rules'), /^\[warn\]/);
  assert.doesNotMatch(fixOf(deps, 'allow-rules'), /will block it/);
});

test('push-rule: a rule in any settings file is found, and the file is named', async (t) => {
  const settings = JSON.stringify({ permissions: { allow: ['Bash(git push *)'] } });
  for (const file of ['.claude/settings.local.json', '.claude/settings.json', '.t2pr/config/settings.json']) {
    const { repo, deps } = setup(t);
    deps.env.CLAUDE_CONFIG_DIR = path.join(repo.dir, '.t2pr/config');
    repo.write(file, settings);

    await run(['--no-network'], deps);

    assert.match(lineOf(deps, 'push-rule'), /^\[warn\]/, file);
    assert.ok(lineOf(deps, 'push-rule').endsWith(` in ${file}`), lineOf(deps, 'push-rule'));
  }
});

test('credentials in a command are not printed', async (t) => {
  for (const setupCommand of [
    'npm ci --registry https://user:hunter2@npm.example.com',
    'npm ci --registry https://user:pass/hunter2@npm.example.com',
    'npm ci --//npm.example.com/:_authToken=hunter2',
  ]) {
    const { deps } = setup(t, { config: { setupCommand } });

    await run(['--no-network'], deps);

    assert.match(lineOf(deps, 'allow-rules'), /setupCommand: no exact allow rule/);
    assert.doesNotMatch(deps.out(), /hunter2/);
  }
});

test('the live check does not use the removed /rest/api/2/search endpoint', () => {
  const { liveCheckPath } = require('../scripts/lib/jira');
  assert.equal(liveCheckPath('APP'), '/rest/api/2/search/jql?jql=project=%22APP%22&maxResults=1&fields=key');
});

test('the live check quotes the project key, which may be a JQL reserved word', () => {
  const { liveCheckPath } = require('../scripts/lib/jira');
  const url = new URL(`https://api.atlassian.com${liveCheckPath('ORDER')}`);
  assert.equal(url.searchParams.get('jql'), 'project="ORDER"');
});

test('doctor changes nothing', async (t) => {
  const { repo, deps } = setup(t);
  writeSettings(repo, { env: { T2PR_JIRA_TOKEN: ENV.T2PR_JIRA_TOKEN } });
  const snapshot = () => [repo.git('status', '--porcelain'), repo.git('for-each-ref')].join('\n');
  const before = snapshot();

  await run([], deps);

  assert.equal(snapshot(), before);
});
