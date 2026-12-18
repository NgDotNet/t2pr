'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { run } = require('../scripts/setup');
const { PLACEHOLDER_TOKEN } = require('../scripts/lib/config');
const { createRepo, fakeDeps, ENV } = require('./helpers');

function fresh(t, options = {}) {
  const repo = createRepo({ config: null, files: { '.gitignore': '' }, ...options });
  t.after(repo.cleanup);
  repo.git('config', 'core.excludesFile', path.join(repo.dir, '.git', 'no-excludes'));
  return repo;
}

const answersFor = (repo, extra = {}) => ({
  jiraSite: 'Example.atlassian.net',
  projectKey: 'app',
  gitRemote: repo.originUrl,
  gitHost: 'github',
  defaultBranch: 'main',
  testCommand: 'npm test',
  setupCommand: 'npm ci',
  email: 'me@example.com',
  allowSetupCommand: true,
  allowTestCommand: true,
  ...extra,
});

function go(repo, argv, answers, depOptions = {}) {
  const stdin = typeof answers === 'string' ? answers : JSON.stringify(answers || {});
  const deps = fakeDeps({ cwd: repo.dir, stdin, ...depOptions });
  const code = run(argv, deps);
  return { code, deps };
}

const read = (repo, name) => fs.readFileSync(path.join(repo.dir, name), 'utf8');
const exists = (repo, name) => fs.existsSync(path.join(repo.dir, name));
const json = (repo, name) => JSON.parse(read(repo, name));

test('a fresh repo gets the three files, ignored before they are written', (t) => {
  const repo = fresh(t);
  const { code, deps } = go(repo, [], answersFor(repo));

  assert.equal(code, 0, deps.err());
  assert.match(read(repo, '.gitignore'), /\.t2pr\.json\n\.t2pr\/\n\.claude\/settings\.local\.json\n/);
  assert.deepEqual(json(repo, '.t2pr.json'), {
    jiraSite: 'example.atlassian.net',
    projectKey: 'APP',
    gitRemote: repo.originUrl,
    gitHost: 'github',
    defaultBranch: 'main',
    setupCommand: 'npm ci',
    testCommand: 'npm test',
  });
  const settings = json(repo, '.claude/settings.local.json');
  assert.equal(settings.env.T2PR_JIRA_EMAIL, 'me@example.com');
  assert.equal(settings.env.T2PR_JIRA_TOKEN, PLACEHOLDER_TOKEN);
  assert.deepEqual(settings.permissions.allow, ['Bash(npm ci)', 'Bash(npm test)']);
  assert.match(deps.out(), /\.gitignore: updated/);
  assert.match(deps.out(), /4\. Run \/t2pr:doctor/);
  const ignoreIndex = deps.calls.findIndex((c) => c.args[0] === 'check-ignore');
  assert.ok(ignoreIndex > 0);
  assert.equal(exists(repo, '.t2pr/tmp') && fs.readdirSync(path.join(repo.dir, '.t2pr/tmp')).length, 0);
});

test('a second run with the same answers changes nothing', (t) => {
  const repo = fresh(t);
  assert.equal(go(repo, [], answersFor(repo)).code, 0);
  const again = go(repo, [], answersFor(repo, { replaceExisting: true }));

  assert.equal(again.code, 0, again.deps.err());
  assert.match(again.deps.out(), /\.gitignore: unchanged\n\.t2pr\.json: unchanged\n\.claude\/settings\.local\.json: unchanged/);
});

test('--plan and --inspect write nothing and print no token', (t) => {
  const repo = fresh(t);
  const plan = go(repo, ['--plan'], answersFor(repo));
  assert.equal(plan.code, 0, plan.deps.err());
  assert.match(plan.deps.out(), /\.t2pr\.json: would be created/);
  assert.equal(exists(repo, '.t2pr.json'), false);
  assert.equal(exists(repo, '.claude/settings.local.json'), false);

  repo.write('.claude/settings.local.json', JSON.stringify({ env: { T2PR_JIRA_TOKEN: 'real-secret-1' }, other: 1 }));
  const inspect = go(repo, ['--inspect'], '');
  assert.equal(inspect.code, 0, inspect.deps.err());
  const info = JSON.parse(inspect.deps.out());
  assert.equal(info.gitHost, null);
  assert.equal(info.defaultBranch, 'main');
  assert.equal(info.existing.settings.tokenState, 'differs');
  assert.deepEqual(info.existing.settings.otherKeys, ['other']);
  assert.ok(!inspect.deps.out().includes('real-secret-1'));
  assert.ok(!inspect.deps.out().includes(ENV.T2PR_JIRA_TOKEN));
});

test('answers that fail validation write nothing and list every problem', (t) => {
  const repo = fresh(t);
  const { code, deps } = go(repo, [], answersFor(repo, { jiraSite: 'evil.example.com', gitHost: 'other', email: 'nope' }));

  assert.equal(code, 2);
  assert.match(deps.err(), /jiraSite must be/);
  assert.match(deps.err(), /gitHost must be/);
  assert.match(deps.err(), /email must be/);
  assert.equal(exists(repo, '.t2pr.json'), false);
  assert.equal(read(repo, '.gitignore'), '');
});

test('jiraSite may be a bare host, a URL with a path, or a URL with a port', (t) => {
  for (const site of ['example.atlassian.net', 'https://example.atlassian.net/jira/software', 'https://Example.atlassian.net:443/x']) {
    const repo = fresh(t);
    const { code, deps } = go(repo, ['--plan'], answersFor(repo, { jiraSite: site }));
    assert.equal(code, 0, `${site}: ${deps.err()}`);
  }
  const repo = fresh(t);
  assert.equal(go(repo, ['--plan'], answersFor(repo, { jiraSite: 'https://user:pw@example.atlassian.net' })).code, 2);
});

test('an existing config needs replaceExisting; a replace keeps optional fields and lists dropped ones', (t) => {
  const repo = fresh(t, { config: { bugTypes: ['Defect'], prBody: 'full' } });
  repo.git('rm', '-q', '--cached', '.t2pr.json');
  repo.git('commit', '-q', '-m', 'untrack');
  repo.write('.t2pr.json', JSON.stringify({ ...repo.config, bugTypes: ['Defect'], prBody: 'full', mystery: 1 }));
  const before = read(repo, '.t2pr.json');

  const refused = go(repo, [], answersFor(repo));
  assert.equal(refused.code, 2);
  assert.equal(read(repo, '.t2pr.json'), before);

  const replaced = go(repo, [], answersFor(repo, { replaceExisting: true }));
  assert.equal(replaced.code, 0, replaced.deps.err());
  const written = json(repo, '.t2pr.json');
  assert.deepEqual(written.bugTypes, ['Defect']);
  assert.equal(written.prBody, 'full');
  assert.ok(!('mystery' in written));
  assert.ok(!('stepsField' in written));
  assert.match(replaced.deps.out(), /discards unknown fields: mystery/);
});

test('a replace keeps the feature settings', (t) => {
  const repo = fresh(t);
  const extra = {
    featureTypes: ['Story'],
    criteriaField: 'customfield_10050',
    featureTitleTemplate: '[{key}] {summary}',
  };
  repo.write('.t2pr.json', JSON.stringify({ jiraSite: 'x.atlassian.net', ...extra }));

  const replaced = go(repo, [], answersFor(repo, { replaceExisting: true }));
  assert.equal(replaced.code, 0, replaced.deps.err());
  const written = json(repo, '.t2pr.json');
  for (const [name, value] of Object.entries(extra)) {
    assert.deepEqual(written[name], value);
    assert.match(replaced.deps.out(), new RegExp(`Optional fields \\(.*\\b${name}\\b`));
  }
});

test('a replace keeps translationPaths', (t) => {
  const repo = fresh(t);
  repo.write('.t2pr.json', JSON.stringify({ jiraSite: 'x.atlassian.net', translationPaths: ['src/strings/*.ts'] }));
  const replaced = go(repo, [], answersFor(repo, { replaceExisting: true }));
  assert.equal(replaced.code, 0, replaced.deps.err());
  assert.deepEqual(json(repo, '.t2pr.json').translationPaths, ['src/strings/*.ts']);
  assert.match(replaced.deps.out(), /Optional fields \(.*\btranslationPaths\b/);
});

test('the feature answers are written, changed and removed', (t) => {
  const repo = fresh(t);
  const setup = (extra) => {
    const { code, deps } = go(repo, [], answersFor(repo, { replaceExisting: true, ...extra }));
    assert.equal(code, 0, deps.err());
    const { featureTypes, criteriaField } = json(repo, '.t2pr.json');
    return { featureTypes, criteriaField };
  };
  const on = { featureTypes: ['Story', 'Task'], criteriaField: 'customfield_10050' };

  assert.deepEqual(setup({ featureTypes: [' Story ', 'Task'], criteriaField: ' customfield_10050 ' }), on);
  assert.deepEqual(setup({}), on);
  assert.deepEqual(setup({ featureTypes: ['Epic'], criteriaField: '' }), { featureTypes: ['Epic'], criteriaField: undefined });
  assert.deepEqual(setup({ featureTypes: [] }), { featureTypes: undefined, criteriaField: undefined });
});

test('bad feature answers write nothing', (t) => {
  const repo = fresh(t);
  for (const [extra, message] of [
    [{ featureTypes: 'Story' }, /featureTypes must be/],
    [{ featureTypes: [' '] }, /featureTypes must be/],
    [{ featureTypes: ['bug'] }, /featureTypes and bugTypes both contain "bug"/],
    [{ featureTypes: ['Story'], criteriaField: 'Acceptance' }, /criteriaField must be/],
  ]) {
    const { code, deps } = go(repo, [], answersFor(repo, extra));
    assert.equal(code, 2);
    assert.match(deps.err(), message);
    assert.equal(exists(repo, '.t2pr.json'), false);
  }
});

test('settings keep unrelated keys; a real token is kept and never printed', (t) => {
  const repo = fresh(t);
  repo.write(
    '.claude/settings.local.json',
    JSON.stringify({ enabledPlugins: { 'x@y': true }, env: { T2PR_JIRA_TOKEN: 'real-secret-1', OTHER: '1' }, permissions: { allow: ['Bash(ls)'] } }),
  );
  const { code, deps } = go(repo, [], answersFor(repo));

  assert.equal(code, 0, deps.err());
  const settings = json(repo, '.claude/settings.local.json');
  assert.deepEqual(settings.enabledPlugins, { 'x@y': true });
  assert.equal(settings.env.T2PR_JIRA_TOKEN, 'real-secret-1');
  assert.equal(settings.env.OTHER, '1');
  assert.deepEqual(settings.permissions.allow, ['Bash(ls)', 'Bash(npm ci)', 'Bash(npm test)']);
  assert.ok(!(deps.out() + deps.err()).includes('real-secret-1'));
});

test('a different email is kept unless confirmed', (t) => {
  const repo = fresh(t);
  repo.write('.claude/settings.local.json', JSON.stringify({ env: { T2PR_JIRA_EMAIL: 'old@example.com' } }));
  const kept = go(repo, [], answersFor(repo));
  assert.equal(json(repo, '.claude/settings.local.json').env.T2PR_JIRA_EMAIL, 'old@example.com');
  assert.match(kept.deps.out(), /different email/);

  const changed = go(repo, [], answersFor(repo, { replaceExisting: true, confirmEmailChange: true }));
  assert.equal(changed.code, 0, changed.deps.err());
  assert.equal(json(repo, '.claude/settings.local.json').env.T2PR_JIRA_EMAIL, 'me@example.com');
});

test('unparseable or wrong-typed settings write nothing', (t) => {
  for (const content of ['{ nope', JSON.stringify({ env: [] }), JSON.stringify({ permissions: { allow: 'x' } })]) {
    const repo = fresh(t);
    repo.write('.claude/settings.local.json', content);
    const { code } = go(repo, [], answersFor(repo));
    assert.equal(code, 2, content);
    assert.equal(read(repo, '.claude/settings.local.json'), content);
    assert.equal(exists(repo, '.t2pr.json'), false);
    assert.equal(read(repo, '.gitignore'), '');
  }
});

test('.gitignore keeps CRLF and a missing final newline', (t) => {
  const crlf = fresh(t, { files: { '.gitignore': 'node_modules\r\n' } });
  go(crlf, [], answersFor(crlf));
  assert.equal(read(crlf, '.gitignore'), 'node_modules\r\n.t2pr.json\r\n.t2pr/\r\n.claude/settings.local.json\r\n');

  const bare = fresh(t, { files: { '.gitignore': 'a\n.t2pr/' } });
  go(bare, [], answersFor(bare));
  assert.equal(read(bare, '.gitignore'), 'a\n.t2pr/\n.t2pr.json\n.claude/settings.local.json');
});

test('an absent .gitignore is created', (t) => {
  const repo = fresh(t);
  fs.rmSync(path.join(repo.dir, '.gitignore'));
  repo.git('rm', '-q', '--cached', '.gitignore');
  const { code, deps } = go(repo, [], answersFor(repo));
  assert.equal(code, 0, deps.err());
  assert.match(deps.out(), /\.gitignore: created/);
});

test('tracked config or settings is refused with the git rm --cached hint', (t) => {
  const repo = fresh(t);
  repo.write('.claude/settings.local.json', '{}\n');
  repo.git('add', '-f', '.claude/settings.local.json');
  repo.git('commit', '-q', '-m', 'oops');
  const { code, deps } = go(repo, [], answersFor(repo));

  assert.equal(code, 2);
  assert.match(deps.err(), /git rm --cached \.claude\/settings\.local\.json/);
  assert.equal(exists(repo, '.t2pr.json'), false);
});

test('a remote with credentials is refused and not echoed; scp-style SSH is accepted', (t) => {
  const repo = fresh(t);
  repo.git('remote', 'set-url', 'origin', 'https://user:hunter2@github.com/example/app.git');
  const bad = go(repo, [], answersFor(repo, { gitRemote: 'https://user:hunter2@github.com/example/app.git' }));
  assert.equal(bad.code, 2);
  assert.ok(!(bad.deps.out() + bad.deps.err()).includes('hunter2'));

  const ssh = fresh(t);
  ssh.git('remote', 'set-url', 'origin', 'git@github.com:example/app.git');
  const good = go(ssh, ['--inspect'], '');
  assert.equal(good.code, 0, good.deps.err());
  const info = JSON.parse(good.deps.out());
  assert.equal(info.gitHost, 'github');
  assert.equal(go(ssh, ['--plan'], answersFor(ssh, { gitRemote: 'git@github.com:example/app.git' })).code, 0);
});

test('SSH credentials are refused when the user or password contains "@"; a port is accepted', (t) => {
  for (const remote of ['ssh://me@corp.com:hunter2@git.example.com/app.git', 'ssh://me:p@hunter2@git.example.com/app.git']) {
    const repo = fresh(t);
    repo.git('remote', 'set-url', 'origin', remote);
    const { code, deps } = go(repo, ['--inspect'], '');
    assert.equal(code, 2, remote);
    assert.match(deps.err(), /origin has credentials/);
    assert.ok(!(deps.out() + deps.err()).includes('hunter2'));
  }
  const port = fresh(t);
  port.git('remote', 'set-url', 'origin', 'ssh://git@git.example.com:22/app.git');
  const good = go(port, ['--inspect'], '');
  assert.equal(good.code, 0, good.deps.err());
});

test('allow rules: unsafe commands are skipped, a clean one is written once', (t) => {
  const bad = [
    'git push',
    'git  push origin',
    'git -C x push',
    'git.exe push',
    'bash -c "echo hi"',
    'node -e "1"',
    'npx something',
    'npm test *',
    'npm test; ls',
    'npm test && ls',
    'npm test | cat',
    'npm test\nls',
  ];
  for (const testCommand of bad) {
    const repo = fresh(t);
    const { code, deps } = go(repo, [], answersFor(repo, { testCommand, allowSetupCommand: false }));
    assert.equal(code, 0, `${testCommand}: ${deps.err()}`);
    const settings = json(repo, '.claude/settings.local.json');
    assert.equal(settings.permissions, undefined, testCommand);
    assert.match(deps.out(), /skipped: testCommand/);
  }
  const repo = fresh(t);
  go(repo, [], answersFor(repo, { replaceExisting: true }));
  go(repo, [], answersFor(repo, { replaceExisting: true }));
  assert.deepEqual(json(repo, '.claude/settings.local.json').permissions.allow, ['Bash(npm ci)', 'Bash(npm test)']);
});

test('a credential in a command is written to the rule but not printed', (t) => {
  const repo = fresh(t);
  const setupCommand = 'npm ci --//npm.example.com/:_authToken=hunter2';
  const { code, deps } = go(repo, [], answersFor(repo, { setupCommand }));

  assert.equal(code, 0, deps.err());
  assert.ok(json(repo, '.claude/settings.local.json').permissions.allow.includes(`Bash(${setupCommand})`));
  assert.match(deps.out(), /allow rule written for setupCommand/);
  assert.doesNotMatch(deps.out() + deps.err(), /hunter2/);
});

test('an allow flag for an unset command is refused', (t) => {
  const repo = fresh(t);
  const { code, deps } = go(repo, [], answersFor(repo, { setupCommand: undefined }));
  assert.equal(code, 2);
  assert.match(deps.err(), /allowSetupCommand is set but setupCommand is not/);
});

test('an answer that contains the environment token is refused and not echoed', (t) => {
  const repo = fresh(t);
  const { code, deps } = go(repo, [], answersFor(repo, { testCommand: `echo ${ENV.T2PR_JIRA_TOKEN}` }));

  assert.equal(code, 2);
  assert.match(deps.err(), /revoke/i);
  assert.ok(!(deps.out() + deps.err()).includes(ENV.T2PR_JIRA_TOKEN));
  assert.equal(exists(repo, '.t2pr.json'), false);
});

test('empty or invalid stdin exits 2', (t) => {
  const repo = fresh(t);
  for (const stdin of ['', '{ nope', '[]', '"x"']) assert.equal(go(repo, [], stdin).code, 2, stdin);
});

test('a subfolder and a linked worktree are refused', (t) => {
  const repo = fresh(t, { files: { 'src/a.txt': 'a\n' } });
  const sub = fakeDeps({ cwd: path.join(repo.dir, 'src'), stdin: JSON.stringify(answersFor(repo)) });
  assert.equal(run([], sub), 2);
  assert.match(sub.err(), /not at the repository root/);

  repo.git('worktree', 'add', '-b', 'side', '.t2pr/worktrees/APP-1');
  const wt = fakeDeps({ cwd: path.join(repo.dir, '.t2pr', 'worktrees', 'APP-1'), stdin: JSON.stringify(answersFor(repo)) });
  assert.equal(run([], wt), 2);
  assert.match(wt.err(), /linked worktree/);
});

test('round trip: what setup writes is the placeholder for doctor and preflight', (t) => {
  const { tokenState } = require('../scripts/lib/checks');
  const repo = fresh(t);
  go(repo, [], answersFor(repo));
  assert.equal(tokenState(fakeDeps({ cwd: repo.dir }), repo.dir), 'placeholder');
});

test('a failed rename leaves no secret, reports the leftover path, and keeps going state', (t) => {
  const repo = fresh(t);
  const real = fs;
  const leftover = [];
  const fsx = {
    ...real,
    mkdirSync: real.mkdirSync,
    writeFileSync: real.writeFileSync,
    renameSync: (from, to) => {
      if (to.endsWith('settings.local.json')) {
        const error = new Error('locked');
        error.code = 'EACCES';
        throw error;
      }
      return real.renameSync(from, to);
    },
    unlinkSync: (file) => {
      if (file.endsWith('settings.local.json.' + process.pid + '.tmp')) {
        leftover.push(file);
        const error = new Error('locked');
        error.code = 'EBUSY';
        throw error;
      }
      return real.unlinkSync(file);
    },
  };
  const { code, deps } = go(repo, [], answersFor(repo), { fs: fsx });

  assert.equal(code, 1);
  assert.match(deps.err(), /write failed/);
  assert.match(deps.err(), /\.gitignore: updated/);
  assert.match(deps.err(), /settings\.local\.json: not written/);
  assert.match(deps.err(), /temporary file was left behind: .*settings\.local\.json/);
  assert.ok(!deps.err().includes(PLACEHOLDER_TOKEN));
  assert.equal(leftover.length, 1);
});

test('a settings file that changes between read and rename aborts with exit 1', (t) => {
  const repo = fresh(t);
  const real = fs;
  const fsx = {
    ...real,
    writeFileSync: (file, content, enc) => {
      real.writeFileSync(file, content, enc);
      // Another writer changes the file after setup read it.
      if (file.endsWith('settings.local.json.' + process.pid + '.tmp')) {
        real.mkdirSync(path.join(repo.dir, '.claude'), { recursive: true });
        real.writeFileSync(path.join(repo.dir, '.claude', 'settings.local.json'), '{"changed":true}');
      }
    },
  };
  // The re-read happens before writing the temp file, so change it earlier: on the .t2pr.json write.
  const hooked = {
    ...fsx,
    writeFileSync: (file, content, enc) => {
      real.writeFileSync(file, content, enc);
      if (file.endsWith('.t2pr.json.' + process.pid + '.tmp')) {
        real.mkdirSync(path.join(repo.dir, '.claude'), { recursive: true });
        real.writeFileSync(path.join(repo.dir, '.claude', 'settings.local.json'), '{"changed":true}');
      }
    },
  };
  const { code, deps } = go(repo, [], answersFor(repo), { fs: hooked });

  assert.equal(code, 1, deps.err());
  assert.match(deps.err(), /changed while setup ran/);
  assert.equal(read(repo, '.claude/settings.local.json'), '{"changed":true}');
});
