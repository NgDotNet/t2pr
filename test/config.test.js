'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const config = require('../scripts/lib/config.js');
const helpers = require('./helpers.js');

const { createRepo, fakeDeps, fakeGh, fakeJira, validConfig } = helpers;

function throwsCode(fn, code, pattern) {
  let caught;
  assert.throws(fn, (error) => {
    caught = error;
    return true;
  });
  assert.ok(caught instanceof config.T2prError, `not a T2prError: ${caught && caught.stack}`);
  assert.strictEqual(caught.code, code);
  assert.strictEqual(caught.message, caught.reason);
  assert.doesNotMatch(caught.reason, /\n/);
  if (pattern) assert.match(caught.reason, pattern);
  return caught;
}

function repoFor(t, options) {
  const repo = createRepo(options);
  t.after(repo.cleanup);
  return repo;
}

// ---------------------------------------------------------------- issue keys

test('issue keys are trimmed and uppercased', () => {
  assert.strictEqual(config.normalizeIssueKey('app-12'), 'APP-12');
  assert.strictEqual(config.normalizeIssueKey(' A_2b-7\n'), 'A_2B-7');
});

test('anything but one issue key is rejected', () => {
  const bad = [
    'APP', 'APP-', '-12', '12-APP', 'APP-12a', 'APP 12', 'APP-12 APP-13', 'APP-12,APP-13',
    'https://x.atlassian.net/browse/APP-12', 'APP-12\nAPP-13', 'ſAPP-1', 'Aı-1', '', undefined, 12,
  ];
  for (const input of bad) throwsCode(() => config.normalizeIssueKey(input), 'invalid-key');
});

test('the key prefix must equal the project key', () => {
  config.assertKeyInProject('APP-12', 'APP');
  throwsCode(() => config.assertKeyInProject('APPX-12', 'APP'), 'key-mismatch');
  throwsCode(() => config.assertKeyInProject('AP-12', 'APP'), 'key-mismatch');
});

// ---------------------------------------------------------------- validation

test('a minimal config gets the defaults', () => {
  const result = config.validateConfig(validConfig({ jiraSite: 'Name.Atlassian.net' }));
  assert.strictEqual(result.jiraSite, 'name.atlassian.net');
  assert.strictEqual(result.setupCommand, null);
  assert.strictEqual(result.stepsField, null);
  assert.deepStrictEqual(result.bugTypes, ['Bug']);
  assert.deepStrictEqual(result.extraProtectedPaths, []);
  assert.strictEqual(result.titleTemplate, 'fix: {summary} [{key}]');
  assert.strictEqual(result.prBody, 'empty');
  assert.deepStrictEqual(result.featureTypes, []);
  assert.strictEqual(result.criteriaField, null);
  assert.strictEqual(result.featureTitleTemplate, 'feat: {summary} [{key}]');
  assert.deepStrictEqual(result.translationPaths, []);
});

test('optional fields are kept', () => {
  const extra = {
    setupCommand: 'dotnet restore',
    bugTypes: ['Defect'],
    stepsField: 'customfield_10042',
    featureTypes: ['Story', 'New Feature'],
    criteriaField: 'customfield_10050',
    featureTitleTemplate: 'feature {key}: {summary}',
    extraProtectedPaths: ['infra/**'],
    translationPaths: ['src/strings/*.ts', 'res\\text/'],
    titleTemplate: '[{key}] {summary}',
    prBody: 'full',
    gitHost: 'gitlab',
    defaultBranch: 'release/1.0',
  };
  const result = config.validateConfig(validConfig(extra));
  for (const [name, value] of Object.entries(extra)) assert.deepStrictEqual(result[name], value);
});

test('each required field must be present', () => {
  for (const name of ['jiraSite', 'projectKey', 'gitRemote', 'gitHost', 'defaultBranch', 'testCommand']) {
    const value = validConfig();
    delete value[name];
    const error = throwsCode(() => config.validateConfig(value), 'config-invalid');
    assert.deepStrictEqual(error.failures, [`${name} is missing`]);
  }
});

test('each field is validated', () => {
  const bad = {
    jiraSite: [
      'example.com', 'atlassian.net', 'https://x.atlassian.net', 'x.atlassian.net/', 'x.atlassian.net:443',
      'x.atlassian.net.evil.com', 'evil.com/x.atlassian.net', 'a.b.atlassian.net', 'user@x.atlassian.net',
      'x.atlassian.net\n', 1,
    ],
    projectKey: ['', 'app', 'APP-1', '1APP', null],
    gitRemote: ['', ' x', 'x\n', 5],
    gitHost: ['GitHub', 'bitbucket', ''],
    defaultBranch: ['', '-x', 'a b', 'a..b', 'a:b', '/a', 'a/', 'a.lock', '.a', 'HEAD', 'a@{1}', 7],
    testCommand: ['', '  ', ['npm', 'test']],
    setupCommand: ['', null, 3],
    bugTypes: ['Bug', [], [''], [1], null],
    stepsField: ['', 'steps', 'customfield_', 'customfield_1,comment', null],
    featureTypes: ['Story', [], [''], [1], null],
    criteriaField: ['', 'criteria', 'customfield_', 'customfield_1,comment', ['customfield_1'], null],
    featureTitleTemplate: ['', '{summary}', '{key}', '-x {summary} {key}', '{summary} {key} $', '{summary} {key}\n', 5, null],
    extraProtectedPaths: ['infra/**', [''], [1], null],
    titleTemplate: [
      '', '{summary}', '{key}', '{summary} {key} {x}', '{summary} {key} }', '-x {summary} {key}',
      '{summary} {key}\n', '{summary} {key} "', '{summary} {key} $', '{summary} {key} `', '{summary} {key} \\',
      5, null,
    ],
    prBody: ['', 'Full', 'none', true, null],
  };
  for (const [name, values] of Object.entries(bad)) {
    for (const value of values) {
      const error = throwsCode(
        () => config.validateConfig(validConfig({ [name]: value })),
        'config-invalid',
      );
      assert.strictEqual(error.failures.length, 1, `${name}=${JSON.stringify(value)}`);
      assert.ok(error.failures[0].startsWith(`${name} must be`), error.failures[0]);
    }
  }
});

test('all failures are listed, including unknown fields', () => {
  const error = throwsCode(
    () => config.validateConfig(validConfig({ gitHost: 'x', testCommand: '', extraProtectedPath: [] })),
    'config-invalid',
  );
  assert.strictEqual(error.failures.length, 3);
  assert.match(error.reason, /unknown field "extraProtectedPath"/);
  for (const value of [null, [], 'x', 3]) {
    throwsCode(() => config.validateConfig(value), 'config-invalid', /one JSON object/);
  }
});

test('bug types are compared ignoring letter case', () => {
  const settings = { bugTypes: ['Bug', 'Production Defect'] };
  assert.ok(config.isBugType('bug', settings));
  assert.ok(config.isBugType('PRODUCTION DEFECT', settings));
  assert.ok(!config.isBugType('Story', settings));
  assert.ok(!config.isBugType(undefined, settings));
});

test('a type may not be both a bug and a feature', () => {
  const overlap = (extra, name) => {
    const error = throwsCode(() => config.validateConfig(validConfig(extra)), 'config-invalid');
    assert.deepStrictEqual(error.failures, [`featureTypes and bugTypes both contain "${name}"`]);
  };
  overlap({ featureTypes: ['Story', 'bug'] }, 'bug');
  overlap({ bugTypes: ['Defect', 'STORY'], featureTypes: ['Story'] }, 'Story');
  config.validateConfig(validConfig({ bugTypes: ['Defect'], featureTypes: ['Bug'] }));
  // Only compared when both fields are valid.
  const error = throwsCode(() => config.validateConfig(validConfig({ bugTypes: [], featureTypes: ['Bug'] })), 'config-invalid');
  assert.strictEqual(error.failures.length, 1);
});

test('ticketKind tells bugs from features, ignoring letter case', () => {
  const on = config.validateConfig(validConfig({ featureTypes: ['Story'] }));
  assert.strictEqual(config.ticketKind('BUG', on), 'bug');
  assert.strictEqual(config.ticketKind('story', on), 'feature');
  for (const other of ['Task', '', undefined, 3]) assert.strictEqual(config.ticketKind(other, on), null);
  const off = config.validateConfig(validConfig());
  assert.strictEqual(config.ticketKind('Bug', off), 'bug');
  assert.strictEqual(config.ticketKind('Story', off), null);
});

// ---------------------------------------------------------------- loading

test('loadConfig reads the local file, which git ignores', (t) => {
  const repo = repoFor(t);
  assert.strictEqual(repo.git('ls-files', '.t2pr.json'), '');
  repo.write('.t2pr.json', JSON.stringify(validConfig({ testCommand: 'edited locally' })));
  const deps = fakeDeps({ cwd: repo.dir });
  assert.strictEqual(config.loadConfig(deps).testCommand, 'edited locally');
  assert.deepStrictEqual(
    deps.calls.map((call) => call.args),
    [['fetch', 'origin'], ['worktree', 'list', '--porcelain']],
  );
});

test('loadConfig reads the main checkout from a linked worktree', (t) => {
  const repo = repoFor(t);
  repo.git('worktree', 'add', '-b', 'side', '.t2pr/worktrees/APP-1');
  const cwd = `${repo.dir}/.t2pr/worktrees/APP-1`;
  assert.strictEqual(config.loadConfig(fakeDeps({ cwd })).testCommand, 'node --test');
});

test('loadConfig accepts a byte order mark', (t) => {
  const repo = repoFor(t, { config: `﻿${JSON.stringify(validConfig())}` });
  assert.strictEqual(config.loadConfig(fakeDeps({ cwd: repo.dir })).projectKey, 'APP');
});

test('loadConfig reports a missing file', (t) => {
  const repo = repoFor(t, { config: null });
  throwsCode(() => config.loadConfig(fakeDeps({ cwd: repo.dir })), 'config-missing', /\.t2pr\.json/);
});

test('loadConfig reports bad JSON and bad fields', (t) => {
  const broken = repoFor(t, { config: '{ "jiraSite": ' });
  throwsCode(() => config.loadConfig(fakeDeps({ cwd: broken.dir })), 'config-invalid', /not valid JSON/);
  const wrong = repoFor(t, { config: { gitHost: 'svn' } });
  throwsCode(() => config.loadConfig(fakeDeps({ cwd: wrong.dir })), 'config-invalid', /gitHost/);
});

test('loadConfig reports git failures', (t) => {
  const repo = repoFor(t);
  repo.git('remote', 'set-url', 'origin', `${repo.originUrl}-gone`);
  throwsCode(() => config.loadConfig(fakeDeps({ cwd: repo.dir })), 'git-failed', /git fetch origin failed/);
  const noGit = fakeDeps({ exec: () => ({ code: 127, stdout: '', stderr: '' }) });
  throwsCode(() => config.loadConfig(noGit), 'git-failed', /not installed/);
});

// ---------------------------------------------------------------- remote

test('origin must equal gitRemote exactly', (t) => {
  const repo = repoFor(t);
  const deps = fakeDeps({ cwd: repo.dir });
  config.assertOriginMatches(deps, repo.originUrl);
  for (const other of [`${repo.originUrl}/`, `${repo.originUrl} `, repo.originUrl.toUpperCase(), repo.originUrl.slice(0, -4)]) {
    const error = throwsCode(() => config.assertOriginMatches(deps, other), 'remote-mismatch');
    assert.strictEqual(error.failures.length, 2);
  }
});

test('a different push address is rejected', (t) => {
  const repo = repoFor(t);
  repo.git('remote', 'set-url', '--push', 'origin', 'https://example.com/other.git');
  const error = throwsCode(
    () => config.assertOriginMatches(fakeDeps({ cwd: repo.dir }), repo.originUrl),
    'remote-mismatch',
    /push address/,
  );
  assert.strictEqual(error.failures.length, 1);
});

test('a second push address is rejected', (t) => {
  const repo = repoFor(t);
  repo.git('remote', 'set-url', '--add', '--push', 'origin', repo.originUrl);
  repo.git('remote', 'set-url', '--add', '--push', 'origin', 'https://example.com/other.git');
  throwsCode(
    () => config.assertOriginMatches(fakeDeps({ cwd: repo.dir }), repo.originUrl),
    'remote-mismatch',
    /other\.git/,
  );
});

test('an address rewritten by git configuration is compared after rewriting', (t) => {
  const repo = repoFor(t);
  repo.git('config', 'url.https://example.com/.pushInsteadOf', repo.originUrl);
  throwsCode(
    () => config.assertOriginMatches(fakeDeps({ cwd: repo.dir }), repo.originUrl),
    'remote-mismatch',
    /push address/,
  );
});

test('credentials in an address are not repeated', (t) => {
  const repo = repoFor(t);
  repo.git('remote', 'set-url', 'origin', 'https://user:hunter2@example.com/app.git');
  const error = throwsCode(
    () => config.assertOriginMatches(fakeDeps({ cwd: repo.dir }), repo.originUrl),
    'remote-mismatch',
  );
  assert.doesNotMatch(error.reason, /hunter2/);
});

test('a folder that is not a repository is a git failure', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2pr-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  throwsCode(() => config.assertOriginMatches(fakeDeps({ cwd: dir }), 'x'), 'git-failed');
});

// ---------------------------------------------------------------- protected paths

test('every listed pattern is protected', () => {
  const examples = [
    '.github/workflows/ci.yml', '.gitlab-ci.yml', '.gitlab/x.yml', '.circleci/config.yml', 'Jenkinsfile',
    'azure-pipelines.yml', 'Dockerfile', 'Dockerfile.dev', 'docker-compose.override.yml', 'Makefile',
    'a.sh', 'a.ps1', 'a.cmd', 'a.bat', 'gradlew', '.husky/pre-commit', '.githooks/pre-push',
    '.pre-commit-config.yaml', 'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', '.npmrc',
    'App.csproj', 'Directory.Build.props', 'Directory.Build.targets', 'NuGet.config', 'packages.lock.json',
    'requirements-dev.txt', 'pyproject.toml', 'poetry.lock', 'setup.py', 'go.mod', 'go.sum', 'Cargo.toml',
    'Cargo.lock', 'pom.xml', 'build.gradle.kts', 'pubspec.yaml', 'pubspec.lock', 'Gemfile', 'Gemfile.lock',
    'a.props', 'a.targets', 'a.fsproj', 'a.vbproj', 'global.json', 'settings.gradle', 'composer.json',
    'composer.lock', '.yarnrc.yml', '.pnpmfile.cjs', '.claude/settings.json', 'CLAUDE.md', 'AGENTS.md',
    'CLAUDE.local.md', '.mcp.json', '.t2pr.json', '.env', '.env.production', 'a.pem', 'a.key', 'a.pfx',
    'appsettings.Development.json',
  ];
  for (const file of examples) {
    assert.ok(config.isProtectedPath(file), file);
    assert.ok(config.isProtectedPath(`sub/dir/${file}`), `sub/dir/${file}`);
    assert.ok(config.isProtectedPath(file.toUpperCase()), file.toUpperCase());
  }
});

test('ordinary source and test files are not protected', () => {
  const files = [
    'src/app.js', 'test/app.test.js', 'README.md', 'src/package.json.js', 'docs/makefile.md', 'env',
    'src/.environment/a.js', 'github/a.yml', 'my.github/a.yml', 'claude/a', 'src/keys.js', 'a.shx',
    'Dockerfiles/readme', 'src/appsettings.cs', 'x.env',
  ];
  for (const file of files) assert.ok(!config.isProtectedPath(file), file);
});

test('paths are matched with either separator, and a protected folder name itself counts', () => {
  assert.ok(config.isProtectedPath('sub\\.claude\\x'));
  assert.ok(config.isProtectedPath('./.github/a'));
  assert.ok(config.isProtectedPath('.claude'));
  assert.ok(config.isProtectedPath('sub/.husky'));
});

test('extra patterns follow the same rules', () => {
  const extra = ['infra/**', 'db/*.sql', 'deploy/', 'a/**/z.txt', 'v?.txt'];
  const hit = [
    'infra/main.tf', 'x/Infra/a/b', 'db/1.SQL', 'x/db/1.sql', 'deploy/a/b', 'a/z.txt', 'a/b/c/z.txt', 'v?.txt',
  ];
  const miss = ['infrastructure/a', 'db/sub/1.sql', 'mydb/1.sql', 'b/z.txt', 'v1.txt'];
  for (const file of hit) assert.ok(config.isProtectedPath(file, extra), file);
  for (const file of miss) assert.ok(!config.isProtectedPath(file, extra), file);
  assert.deepStrictEqual(config.findProtectedPaths(['src/a', 'infra/b', 'go.mod'], extra), ['infra/b', 'go.mod']);
});

test('the protected list cannot be changed', () => {
  assert.ok(Object.isFrozen(config.PROTECTED_PATHS));
});

// ---------------------------------------------------------------- real deps

test('realDeps has the agreed shape', () => {
  const deps = config.realDeps();
  assert.strictEqual(deps.cwd, process.cwd());
  assert.strictEqual(deps.env, process.env);
  for (const name of ['stdout', 'stderr', 'exec', 'request']) assert.strictEqual(typeof deps[name], 'function');
});

test('exec returns code and output, and passes arguments without a shell', () => {
  const { exec } = config.realDeps();
  const script = 'process.stdout.write(process.argv[1]); process.stderr.write("e"); process.exit(3)';
  const result = exec(process.execPath, ['-e', script, 'a && echo "%PATH%" $(x)'], { cwd: os.tmpdir() });
  assert.deepStrictEqual(result, { code: 3, stdout: 'a && echo "%PATH%" $(x)', stderr: 'e' });
  assert.strictEqual(exec('git', ['--version'], { cwd: os.tmpdir() }).code, 0);
});

test('exec returns 127 for a missing program only', () => {
  const { exec } = config.realDeps();
  assert.strictEqual(exec('t2pr-no-such-program', [], { cwd: os.tmpdir() }).code, 127);
  assert.strictEqual(exec(path.join(os.tmpdir(), 't2pr-no-such-program'), [], {}).code, 127);
  const badCwd = exec(process.execPath, ['-v'], { cwd: path.join(os.tmpdir(), 't2pr-no-such-folder') });
  assert.notStrictEqual(badCwd.code, 127);
  assert.notStrictEqual(badCwd.code, 0);
});

test('exec does not run a program planted in the working directory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2pr-planted-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const name = 't2pr-planted';
  fs.copyFileSync(process.execPath, path.join(dir, process.platform === 'win32' ? `${name}.exe` : name));
  assert.strictEqual(config.realDeps().exec(name, ['-v'], { cwd: dir }).code, 127);
});

// Sends the HTTPS calls of request() to a local plain HTTP server.
async function localServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const original = https.request;
  https.request = (url, options, callback) => {
    const local = new URL(url);
    local.protocol = 'http:';
    return http.request(local, options, callback);
  };
  t.after(() => {
    https.request = original;
    server.closeAllConnections();
    server.close();
  });
  return `https://127.0.0.1:${server.address().port}`;
}

test('request returns the response and sends the headers', async (t) => {
  const base = await localServer(t, (req, res) => {
    res.writeHead(401, { 'x-test': 'yes' });
    res.end(`${req.method} ${req.url} ${req.headers.authorization} é`);
  });
  const result = await config.realDeps().request(`${base}/a?b=1`, {
    headers: { authorization: 'Basic x' },
    timeoutMs: 5000,
  });
  assert.strictEqual(result.status, 401);
  assert.strictEqual(result.headers['x-test'], 'yes');
  assert.strictEqual(result.body, 'GET /a?b=1 Basic x é');
});

test('request sends a body as UTF-8 with its length in bytes', async (t) => {
  const seen = [];
  const base = await localServer(t, (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ method: req.method, length: req.headers['content-length'], type: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
      res.end('{}');
    });
  });
  const body = '{"body":"Größe \u2013 \u{1F600}?"}';
  const headers = { 'Content-Type': 'application/json' };
  const { request } = config.realDeps();
  await request(`${base}/a`, { method: 'POST', headers, body, timeoutMs: 5000 });
  await request(`${base}/a`, { timeoutMs: 5000 });
  assert.deepStrictEqual(seen[0], { method: 'POST', length: String(Buffer.byteLength(body)), type: 'application/json', body });
  assert.strictEqual(seen[1].method, 'GET');
  assert.strictEqual(seen[1].length, undefined);
  assert.deepStrictEqual(headers, { 'Content-Type': 'application/json' });
});

test('request does not follow a redirect', async (t) => {
  let count = 0;
  const base = await localServer(t, (req, res) => {
    count += 1;
    res.writeHead(302, { location: '/elsewhere' });
    res.end();
  });
  const result = await config.realDeps().request(`${base}/a`, { timeoutMs: 5000 });
  assert.strictEqual(result.status, 302);
  assert.strictEqual(count, 1);
});

test('request times out, also when the server keeps sending', async (t) => {
  const base = await localServer(t, (req, res) => {
    if (req.url === '/silent') return;
    res.writeHead(200);
    const timer = setInterval(() => res.write('.'), 20);
    res.on('close', () => clearInterval(timer));
  });
  const { request } = config.realDeps();
  for (const url of [`${base}/silent`, `${base}/trickle`]) {
    await assert.rejects(request(url, { timeoutMs: 150 }), { code: 'ETIMEDOUT' });
  }
});

test('request rejects anything but HTTPS', async () => {
  await assert.rejects(config.realDeps().request('http://127.0.0.1:1/', { timeoutMs: 1000 }), {
    code: 'ERR_INVALID_PROTOCOL',
  });
});

// ---------------------------------------------------------------- helpers

test('fakeDeps removes undefined env names and runs only git', () => {
  const deps = fakeDeps({ env: { T2PR_JIRA_TOKEN: undefined } });
  assert.ok(!('T2PR_JIRA_TOKEN' in deps.env));
  assert.strictEqual(deps.exec('gh', ['repo', 'view']).code, 127);
  assert.strictEqual(deps.exec('node', ['-v']).code, 127);
  deps.stdout('a');
  deps.stderr('b');
  assert.deepStrictEqual([deps.out(), deps.err()], ['a', 'b']);
});

test('the fake gh answers repo view, pr list and pr create', () => {
  const gh = fakeGh({ prs: [{ head: 't2pr/APP-1', url: 'u1' }] });
  const deps = fakeDeps({ gh });
  const list = (head) =>
    JSON.parse(deps.exec('gh', ['pr', 'list', '--head', head, '--state', 'all', '--json', 'url']).stdout);
  assert.strictEqual(deps.exec('gh', ['repo', 'view']).code, 0);
  assert.deepStrictEqual(list('t2pr/APP-1'), [{ url: 'u1' }]);
  assert.deepStrictEqual(list('t2pr/APP-2'), []);
  const created = deps.exec('gh', ['pr', 'create', '--draft', '--head=t2pr/APP-2']);
  assert.match(created.stdout, /\/pull\/1\n$/);
  assert.strictEqual(list('t2pr/APP-2').length, 1);
  assert.strictEqual(gh.created.length, 1);
});

test('the fake Jira checks the login and filters fields', async () => {
  const jira = fakeJira({ issues: { 'APP-12': { type: 'Story', customfield_1: 'click' } } });
  const tenant = await jira(`https://${helpers.SITE}/_edge/tenant_info`, {});
  const { cloudId } = JSON.parse(tenant.body);
  const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/2/issue/APP-12?fields=issuetype,customfield_1`;
  assert.strictEqual((await jira(url, {})).status, 401);
  const auth = Buffer.from(`${helpers.ENV.T2PR_JIRA_EMAIL}:${helpers.ENV.T2PR_JIRA_TOKEN}`).toString('base64');
  const ok = await jira(url, { headers: { Authorization: `Basic ${auth}` }, timeoutMs: 30000 });
  assert.deepStrictEqual(JSON.parse(ok.body).fields, { issuetype: { name: 'Story' }, customfield_1: 'click' });
  assert.strictEqual(jira.calls.length, 3);
  await assert.rejects(fakeJira({ tenant: helpers.timeoutError() })(`https://${helpers.SITE}/_edge/tenant_info`, {}), {
    code: 'ETIMEDOUT',
  });
});

test('origin hooks and push options work, for GitLab publish tests', (t) => {
  const repo = repoFor(t);
  repo.originHook('post-receive', 'echo "https://gitlab.example.com/g/p/-/merge_requests/1"');
  repo.git('checkout', '-b', 't2pr/APP-12');
  const sha = repo.commit('change', { 'a.txt': 'a' });
  const pushed = fakeDeps({ cwd: repo.dir }).exec('git', [
    'push', '-o', 'merge_request.create', 'origin', 't2pr/APP-12',
  ]);
  assert.strictEqual(pushed.code, 0, pushed.stderr);
  assert.match(pushed.stderr, /remote: https:\/\/gitlab\.example\.com\/g\/p\/-\/merge_requests\/1/);
  assert.strictEqual(repo.originSha('t2pr/APP-12'), sha);
  assert.deepStrictEqual(repo.originBranches().sort(), ['main', 't2pr/APP-12']);
  assert.strictEqual(repo.originSha('nope'), null);
});

test('loadConfig with fetch: false does not fetch', (t) => {
  const repo = repoFor(t);
  const deps = fakeDeps({ cwd: repo.dir });
  config.loadConfig(deps, { fetch: false });
  assert.deepStrictEqual(deps.calls.map((call) => call.args), [['worktree', 'list', '--porcelain']]);
});

test('the setup and doctor exports exist, and stripBom strips a BOM', () => {
  assert.strictEqual(config.stripBom('\uFEFF{}'), '{}');
  assert.strictEqual(config.stripBom('{}'), '{}');
  assert.strictEqual(config.PLACEHOLDER_TOKEN, 'REPLACE_WITH_YOUR_JIRA_API_TOKEN');
  assert.deepStrictEqual([...config.IGNORE_ENTRIES], ['.t2pr.json', '.t2pr/', '.claude/settings.local.json']);
  for (const name of ['CONFIG_FILE', 'SETTINGS_FILE', 'redact', 'oneLine', 'mainCheckout', 'canonical', 'FIELDS']) {
    assert.ok(config[name] !== undefined, name);
  }
});

test('redact hides a whole password, also one that contains "@"', () => {
  const cases = [
    ['https://user:p@ss@git.example.com/app.git', 'https://***@git.example.com/app.git'],
    ['https://user:p@s@s@git.example.com/app.git', 'https://***@git.example.com/app.git'],
    ['ssh://user:p@ss@git.example.com/app.git', 'ssh://user:***@git.example.com/app.git'],
    ['ssh://me@corp.com:secret@git.example.com/app.git', 'ssh://me@corp.com:***@git.example.com/app.git'],
    ['ssh://:secret@git.example.com/app.git', 'ssh://:***@git.example.com/app.git'],
    ['https://a:b@one.example/x, https://c:d@two.example/y', 'https://***@one.example/x, https://***@two.example/y'],
    ["https://user:p'ass@git.example.com/app.git", 'https://***@git.example.com/app.git'],
    ['https://user:p"ass@git.example.com/app.git', 'https://***@git.example.com/app.git'],
    ["ssh://user:p'ass@git.example.com/app.git", 'ssh://user:***@git.example.com/app.git'],
    ["unable to access 'https://user:pass@git.example.com/app.git/': no", "unable to access 'https://***@git.example.com/app.git/': no"],
    ['https://git.example.com/@scope/app.git', 'https://git.example.com/@scope/app.git'],
    ['ssh://git@git.example.com:22/app.git', 'ssh://git@git.example.com:22/app.git'],
  ];
  for (const [text, expected] of cases) assert.strictEqual(config.redact(text), expected);
});

test('translationPaths refuses patterns that match every file', () => {
  for (const bad of [['**'], ['*'], ['./**'], ['**\\**'], ['/'], ['.'], ['*/**/*'], [''], 'x', [5]]) {
    throwsCode(() => config.validateConfig(validConfig({ translationPaths: bad })), 'config-invalid', /translationPaths must be/);
  }
  // Too wide, but not refused.
  assert.deepStrictEqual(config.validateConfig(validConfig({ translationPaths: ['*.*'] })).translationPaths, ['*.*']);
});

test('countFiles leaves out translations and new test files', () => {
  const files = [
    'src/app.js', 'src/i18n/index.ts', 'src/i18n/en.json', 'lib/l10n/app_en.arb', 'Strings.resx',
    'res/values-ar/strings.xml', 'res/values/colors.xml', 'en.lproj/Main.strings', 'test/a.test.js', './src/app.js',
  ];
  const result = config.countFiles({ files, newTestFiles: ['test/a.test.js', 'test/locales/en.json'] });
  assert.deepStrictEqual(result.translations, [
    'src/i18n/en.json', 'lib/l10n/app_en.arb', 'Strings.resx', 'res/values-ar/strings.xml', 'en.lproj/Main.strings',
    'test/locales/en.json',
  ]);
  assert.deepStrictEqual(result.countedFiles, ['src/app.js', 'src/i18n/index.ts', 'res/values/colors.xml']);
  const own = config.countFiles({ files: ['src/strings/en.ts', 'src/app.ts'] }, ['src/strings/*.ts']);
  assert.deepStrictEqual(own, { countedFiles: ['src/app.ts'], translations: ['src/strings/en.ts'] });
});

test('the translation patterns leave the protected paths unchanged', () => {
  assert.ok(config.isProtectedPath('web/package.json'));
  assert.ok(!config.isProtectedPath('web/locales/en.json'));
  assert.ok(Object.isFrozen(config.TRANSLATION_PATHS));
});

test('runFile and worktreePath are in the main checkout, also from a worktree', (t) => {
  const repo = createRepo();
  t.after(repo.cleanup);
  repo.git('worktree', 'add', '-q', '-b', 't2pr/APP-1', '.t2pr/worktrees/APP-1');
  const deps = fakeDeps({ cwd: path.join(repo.dir, '.t2pr', 'worktrees', 'APP-1') });
  assert.strictEqual(path.resolve(config.runFile(deps, 'APP-1', 'run.json')), path.join(repo.dir, '.t2pr', 'runs', 'APP-1', 'run.json'));
  assert.strictEqual(path.resolve(config.worktreePath(deps, 'APP-1')), path.join(repo.dir, '.t2pr', 'worktrees', 'APP-1'));
});

test('runGit adds --no-replace-objects only when asked, and runs in cwd', () => {
  const calls = [];
  const deps = { cwd: 'here', exec: (file, args, options) => calls.push([args, options.cwd]) && { code: 0 } };
  config.runGit(deps, ['status']);
  config.runGit(deps, ['log'], { cwd: 'there', noReplace: true });
  assert.deepStrictEqual(calls, [[['status'], 'here'], [['--no-replace-objects', 'log'], 'there']]);
});
