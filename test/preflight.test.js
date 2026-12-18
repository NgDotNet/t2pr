'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { run } = require('../scripts/preflight');
const { ENV, SITE, gitEnv, createRepo, fakeGh, fakeDeps } = require('./helpers');

function setup(t, repoOptions, depOptions = {}) {
  const repo = createRepo(repoOptions);
  t.after(repo.cleanup);
  // Git reads ~/.config/git/ignore even without a global configuration, and
  // that file often ignores Claude Code's local settings.
  repo.git('config', 'core.excludesFile', path.join(repo.dir, '.git', 'no-excludes'));
  const gh = depOptions.gh === undefined ? fakeGh() : depOptions.gh;
  const deps = fakeDeps({ cwd: repo.dir, ...depOptions, gh });
  return { repo, gh, deps };
}

function assertNoSecrets(deps) {
  const output = (deps.out() + deps.err()).toLowerCase();
  for (const value of Object.values(ENV)) assert.ok(!output.includes(value.toLowerCase()), output);
}

// Exit 2, nothing on stdout, and exactly the expected failures in order.
function assertFailures(deps, code, expected) {
  assert.equal(code, 2);
  assert.equal(deps.out(), '');
  const failures = deps.err().split('\n').filter((line) => line.startsWith('- '));
  assert.equal(failures.length, expected.length, deps.err());
  expected.forEach((pattern, i) => assert.match(failures[i], pattern));
  assert.match(deps.err(), new RegExp(`^preflight: failed \\(${expected.length}\\)\\n`));
  assertNoSecrets(deps);
}

const answering = (file, first, result) => (program, args) =>
  program === file && args[0] === first ? { code: 1, stdout: '', stderr: '', ...result } : undefined;

test('success prints the settings the skill needs', (t) => {
  const { repo, gh, deps } = setup(t, { config: { setupCommand: 'npm ci' } });

  assert.equal(run([' app-12 '], deps), 0);
  assert.equal(
    deps.out(),
    [
      'preflight: ok',
      'key: APP-12',
      `site: ${SITE}`,
      'projectKey: APP',
      'gitHost: github',
      `defaultBranch: ${repo.branch}`,
      'setupCommand: npm ci',
      'testCommand: node --test',
      'titleTemplate: fix: {summary} [{key}]',
      'T2PR_JIRA_EMAIL: set',
      'T2PR_JIRA_TOKEN: set',
      '',
    ].join('\n'),
  );
  assert.equal(deps.err(), '');
  assert.deepEqual(gh.calls.map((args) => args.slice(0, 2)), [['repo', 'view']]);
  assertNoSecrets(deps);
});

test('featureTypes adds the feature title template', (t) => {
  const { repo, deps } = setup(t, { config: { featureTypes: ['Story'] } });

  assert.equal(run(['APP-12'], deps), 0, deps.err());
  assert.match(
    deps.out(),
    /\ntitleTemplate: fix: \{summary\} \[\{key\}\]\nfeatureTitleTemplate: feat: \{summary\} \[\{key\}\]\nT2PR_JIRA_EMAIL/,
  );

  // Without featureTypes the output is unchanged, also with a template set.
  repo.write('.t2pr.json', JSON.stringify({ ...repo.config, featureTypes: undefined, featureTitleTemplate: '{key} {summary}' }));
  const off = fakeDeps({ cwd: repo.dir, gh: fakeGh() });
  assert.equal(run(['APP-12'], off), 0, off.err());
  assert.doesNotMatch(off.out(), /featureTitleTemplate/);
});

test('a multi-line command stays on one line', (t) => {
  const { deps } = setup(t, { config: { testCommand: 'make\nmake test' } });

  assert.equal(run(['APP-1'], deps), 0);
  assert.match(deps.out(), /\nsetupCommand: \(none\)\ntestCommand: "make\\nmake test"\n/);
});

test('GitLab does not need gh', (t) => {
  const { deps } = setup(t, { config: { gitHost: 'gitlab' } }, { gh: null });

  assert.equal(run(['APP-12'], deps), 0, deps.err());
  assert.match(deps.out(), /\ngitHost: gitlab\n/);
  assert.ok(deps.calls.every((call) => call.file === 'git'));
});

test('a subfolder is not accepted', (t) => {
  const { repo, deps } = setup(t, { files: { 'src/a.txt': 'a\n' } });
  deps.cwd = path.join(repo.dir, 'src');

  // The ignore checks still run from the root, so this is the only failure.
  assertFailures(deps, run(['APP-12'], deps), [/- not at the repository root: start the session in /]);
});

test('the root may be written in another way', (t) => {
  const { repo, deps } = setup(t, { files: { 'src/a.txt': 'a\n' } });
  const spellings = [`${repo.dir}${path.sep}`, `${repo.dir}${path.sep}src${path.sep}..`];
  if (process.platform === 'win32') {
    spellings.push(repo.dir.toUpperCase(), repo.dir.replace(/\\/g, '/'));
  }

  for (const cwd of spellings) {
    const each = fakeDeps({ cwd, gh: fakeGh() });
    assert.equal(run(['APP-12'], each), 0, `${cwd}: ${each.err()}`);
  }
  assert.equal(deps.err(), '');
});

test('an argument that is not one issue key', (t) => {
  const { deps } = setup(t);
  for (const argv of [
    [],
    ['APP-1', 'APP-2'],
    ['https://example.atlassian.net/browse/APP-1'],
    ['APP'],
  ]) {
    const each = fakeDeps({ cwd: deps.cwd, gh: fakeGh() });
    assertFailures(each, run(argv, each), [/issue key/]);
    assert.match(each.err(), /not checked: key prefix\n/);
  }
});

test('a key from another project', (t) => {
  const { deps } = setup(t);

  assertFailures(deps, run(['WEB-3'], deps), [/WEB-3 does not belong to project APP/]);
});

test('missing or empty credentials', (t) => {
  const { repo } = setup(t);
  for (const name of Object.keys(ENV)) {
    for (const value of [undefined, '', '   ']) {
      const deps = fakeDeps({ cwd: repo.dir, gh: fakeGh(), env: { [name]: value } });
      const code = run(['APP-12'], deps);
      assert.equal(code, 2);
      assert.match(deps.err(), new RegExp(`- ${name} is missing`));
      assert.match(deps.err(), new RegExp(`\\n${name}: missing\\n`));
      assert.match(deps.err(), /\nT2PR_JIRA_(EMAIL|TOKEN): set\n/);
      assertNoSecrets(deps);
    }
  }
});

test('a credential passed as the argument is not repeated', (t) => {
  const { deps } = setup(t);
  for (const value of [...Object.values(ENV), ENV.T2PR_JIRA_TOKEN.toUpperCase()]) {
    assert.equal(run([value], deps), 2);
  }
  assert.match(deps.err(), /\*\*\*/);
  assertNoSecrets(deps);
});

test('git is missing', () => {
  const deps = fakeDeps({ exec: (file) => (file === 'git' ? { code: 127, stdout: '', stderr: '' } : undefined) });

  assertFailures(deps, run(['APP-12'], deps), [/git is not installed/]);
  assert.match(deps.err(), /not checked: \.t2pr\.json, ignored paths, origin address, key prefix, gh/);
});

test('git is present but does not run', () => {
  const deps = fakeDeps({ exec: answering('git', '--version', { stderr: 'broken install' }) });

  assertFailures(deps, run(['APP-12'], deps), [/git does not run: broken install/]);
});

test('not a git repository', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2pr-plain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deps = fakeDeps({ cwd: dir });

  assertFailures(deps, run(['APP-12'], deps), [/git fetch origin failed/, /not in a git work tree/]);
});

test('.t2pr.json is missing', (t) => {
  const { deps } = setup(t, { config: null });

  assertFailures(deps, run(['APP-12'], deps), [/cannot read .*\.t2pr\.json \(create it there\)/]);
  assert.match(deps.err(), /not checked: origin address, key prefix, gh \(GitHub only\)\n/);
});

test('every bad field of .t2pr.json is listed', (t) => {
  const { deps } = setup(t, { config: { jiraSite: 'evil.example.com', gitHost: 'other' } });

  assertFailures(deps, run(['APP-12'], deps), [/\.t2pr\.json: jiraSite must be/, /\.t2pr\.json: gitHost must be/]);
});

test('.t2pr.json is not JSON', (t) => {
  const { deps } = setup(t, { config: '{ nope' });

  assertFailures(deps, run(['APP-12'], deps), [/not valid JSON/]);
});

test('git fetch fails', (t) => {
  const { deps } = setup(t, {}, { exec: answering('git', 'fetch', { stderr: 'could not read from remote' }) });

  assertFailures(deps, run(['APP-12'], deps), [/git fetch origin failed: could not read/]);
});

test('.t2pr/ is not ignored', (t) => {
  const { deps } = setup(t, { files: { '.gitignore': '.t2pr.json\n.claude/settings.local.json\n' } });

  assertFailures(deps, run(['APP-12'], deps), [/- \.t2pr\/ is not ignored by git/]);
});

test('only part of .t2pr/ is ignored', (t) => {
  const { deps } = setup(t, {
    files: { '.gitignore': '.t2pr/worktrees/\n.t2pr.json\n.claude/settings.local.json\n' },
  });

  assertFailures(deps, run(['APP-12'], deps), [/- \.t2pr\/ is not ignored by git/]);
});

test('the settings file is not ignored', (t) => {
  const { deps } = setup(t, { files: { '.gitignore': '.t2pr/\n.t2pr.json\n' } });

  assertFailures(deps, run(['APP-12'], deps), [/- \.claude\/settings\.local\.json is not ignored/]);
});

test('a committed settings file counts as not ignored', (t) => {
  const { repo, deps } = setup(t);
  repo.write('.claude/settings.local.json', '{}\n');
  repo.git('add', '-f', '.claude/settings.local.json');
  repo.git('commit', '-m', 'settings');

  assertFailures(deps, run(['APP-12'], deps), [/settings\.local\.json is not ignored/]);
});

test('.t2pr.json is not ignored', (t) => {
  const { deps } = setup(t, { files: { '.gitignore': '.t2pr/\n.claude/settings.local.json\n' } });

  assertFailures(deps, run(['APP-12'], deps), [/- \.t2pr\.json is not ignored by git/]);
});

test('git check-ignore fails', (t) => {
  const { deps } = setup(t, {}, { exec: answering('git', 'check-ignore', { code: 128, stderr: 'fatal: bad' }) });

  assertFailures(deps, run(['APP-12'], deps), [
    /cannot check whether \.t2pr\.json is ignored/,
    /cannot check whether \.t2pr\/ is ignored: fatal: bad/,
    /cannot check whether \.claude\/settings\.local\.json is ignored/,
  ]);
});

test('origin fetch address differs from gitRemote', (t) => {
  const { deps } = setup(t, { config: { gitRemote: 'https://github.com/example/other.git' } });

  assertFailures(deps, run(['APP-12'], deps), [/origin fetch address is/, /origin push address is/]);
});

test('origin push address differs from gitRemote', (t) => {
  const { repo, deps } = setup(t);
  repo.git('remote', 'set-url', '--push', 'origin', 'https://token@github.com/example/other.git');

  assertFailures(deps, run(['APP-12'], deps), [/origin push address is https:\/\/\*\*\*@github\.com/]);
});

test('gh is missing', (t) => {
  const { deps } = setup(t, {}, { gh: null });

  assertFailures(deps, run(['APP-12'], deps), [/gh is not installed/]);
});

test('gh cannot read the repository', (t) => {
  const { deps } = setup(t, {}, { gh: fakeGh({ repoViewFails: true }) });

  assertFailures(deps, run(['APP-12'], deps), [/gh repo view cannot read the repository: GraphQL/]);
});

test('checking goes on after a failure', (t) => {
  const { deps } = setup(
    t,
    { files: { '.gitignore': '' }, config: { gitRemote: 'https://github.com/example/other.git' } },
    { gh: fakeGh({ repoViewFails: true }), env: { T2PR_JIRA_EMAIL: undefined, T2PR_JIRA_TOKEN: undefined } },
  );

  assertFailures(deps, run(['WEB-1'], deps), [
    /T2PR_JIRA_EMAIL is missing/,
    /T2PR_JIRA_TOKEN is missing/,
    /\.t2pr\.json is not ignored/,
    /\.t2pr\/ is not ignored/,
    /settings\.local\.json is not ignored/,
    /origin fetch address/,
    /origin push address/,
    /WEB-1 does not belong/,
    /gh repo view/,
  ]);
});

test('an unexpected error is a failure, not a crash', (t) => {
  const { deps } = setup(t, {}, {
    exec: (file) => {
      if (file === 'gh') throw new Error('boom');
      return undefined;
    },
  });

  assertFailures(deps, run(['APP-12'], deps), [/unexpected error: boom/]);
});

test('the command line sets the exit code', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2pr-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...gitEnv(), ...ENV };

  const result = childProcess.spawnSync(
    process.execPath,
    [path.join(__dirname, '..', 'scripts', 'preflight.js'), 'not-a-key'],
    { cwd: dir, env, encoding: 'utf8' },
  );

  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^preflight: failed/);
  assert.match(result.stderr, /not an issue key/);
  assert.ok(!result.stderr.includes(ENV.T2PR_JIRA_TOKEN));
});

test('the setup placeholder token fails and prints placeholder', (t) => {
  const { deps } = setup(t, {}, { env: { T2PR_JIRA_TOKEN: 'REPLACE_WITH_YOUR_JIRA_API_TOKEN' } });

  assert.equal(run(['APP-12'], deps), 2);
  assert.match(deps.err(), /- T2PR_JIRA_TOKEN is still the setup placeholder \(replace it, then start a new session\)/);
  assert.match(deps.err(), /\nT2PR_JIRA_TOKEN: placeholder\n/);
});

test('a failure ends with a pointer to doctor', (t) => {
  const { deps } = setup(t);

  assert.equal(run(['WEB-3'], deps), 2);
  assert.match(deps.err(), /\nRun \/t2pr:doctor for a full report\.\n$/);
});
