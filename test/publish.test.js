'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { run } = require('../scripts/publish');
const { ENV, createRepo, fakeGh, fakeDeps, gitEnv, writeRecord } = require('./helpers');

const TOKEN = ENV.T2PR_JIRA_TOKEN;
const KEY = 'APP-12';
const BRANCH = `t2pr/${KEY}`;
const REF = `refs/heads/${BRANCH}`;
const TITLE = 'fix: show the sum [APP-12]';
const BODY = 'Ticket link.\n\nRoot cause: it\'s "one" item.\n';

/*
 * A repository on branch t2pr/APP-12 with one commit that is ready to publish,
 * and a record of it. With commit: false, the record has one unfinished part.
 */
function setup(t, options = {}) {
  // Most tests check what is sent, so they run in "full" mode; the default is "empty".
  const repo = createRepo({
    ...options,
    config: options.config === null || typeof options.config === 'string' ? options.config : { prBody: 'full', ...options.config },
  });
  t.after(repo.cleanup);
  repo.git('checkout', '-b', BRANCH);
  if (options.commit !== false) {
    repo.commit(options.message || TITLE, options.changes || { 'src/total.js': 'sum\n' });
  }
  if (options.record !== false) writeRecord(repo, KEY);
  const bodyFile = path.join(repo.dir, '.t2pr', 'runs', KEY, 'body.md');
  repo.write(path.relative(repo.dir, bodyFile), options.body === undefined ? BODY : options.body);
  return { repo, bodyFile, gitlab: options.config && options.config.gitHost === 'gitlab' };
}

async function publish({ repo, bodyFile }, options = {}) {
  const gh = options.gh || fakeGh();
  const deps = fakeDeps({ cwd: options.cwd || repo.dir, gh, env: options.env, exec: options.exec });
  const argv = options.argv || [
    '--key', options.key || KEY,
    '--title', options.title === undefined ? TITLE : options.title,
    '--body-file', bodyFile,
    '--run', options.run || 'run-1',
  ];
  const code = await run(argv, deps);
  return { code, out: deps.out(), err: deps.err(), deps, gh };
}

const pushCalls = (deps) => deps.calls.filter((call) => call.file === 'git' && call.args.includes('push'));

/* Runs a publish that must stop, and checks that nothing reached the remote. */
async function stops(fixture, options, exitCode, pattern) {
  const before = fixture.repo.originGit('for-each-ref');
  const result = await publish(fixture, options);
  assert.equal(result.code, exitCode, result.err);
  assert.match(result.err, pattern);
  assert.equal(result.out, '');
  assert.equal(pushCalls(result.deps).length, 0, 'no push was attempted');
  assert.equal(result.gh.created.length, 0);
  assert.equal(fixture.repo.originGit('for-each-ref'), before);
  assert.ok(!result.err.includes(TOKEN), 'the token is not printed');
  return result;
}

function assertNeverForces(deps) {
  for (const call of pushCalls(deps)) {
    assert.ok(!call.args.includes('--force') && !call.args.includes('-f'));
    assert.ok(!call.args.some((arg) => arg.startsWith('+')));
    assert.deepEqual(
      call.args.filter((arg) => arg.startsWith('--force')),
      [`--force-with-lease=${REF}:`],
      'only the create-only condition',
    );
  }
}

const valueOf = (args, name) => args[args.indexOf(name) + 1];

// ---------------------------------------------------------------- success

test('GitHub: pushes the one commit to the new branch and opens a draft', async (t) => {
  const fixture = setup(t);
  const { repo } = fixture;
  repo.git('tag', '-a', 'v1', '-m', 'annotated');
  repo.git('config', 'push.followTags', 'true');
  repo.git('config', 'push.pushOption', 'merge_request.merge_when_pipeline_succeeds');
  const head = repo.git('rev-parse', 'HEAD').trim();
  const main = repo.originSha('main');
  let sentBody;
  const gh = fakeGh();
  const spy = (args, options) => {
    if (args[1] === 'create') sentBody = fs.readFileSync(valueOf(args, '--body-file'), 'utf8');
    return gh(args, options);
  };
  spy.created = gh.created;

  const result = await publish(fixture, { gh: spy });

  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), { url: 'https://github.com/example/app/pull/1' });
  assert.equal(repo.originSha(BRANCH), head);
  assert.equal(repo.originSha('main'), main);
  assert.deepEqual(repo.originBranches().sort(), ['main', BRANCH]);
  assert.equal(repo.originGit('tag'), '');
  assert.deepEqual(gh.calls[0], ['pr', 'list', '--head', BRANCH, '--state', 'all', '--json', 'url']);
  const [created] = gh.created;
  assert.ok(created.includes('--draft'));
  assert.equal(valueOf(created, '--base'), 'main');
  assert.equal(valueOf(created, '--head'), BRANCH);
  assert.equal(valueOf(created, '--title'), TITLE);
  assert.equal(sentBody, BODY);
  const [push] = pushCalls(result.deps);
  assert.equal(push.args.at(-1), `${head}:${REF}`);
  assertNeverForces(result.deps);
});

test('works from a real git worktree, with a relative body path', async (t) => {
  const repo = createRepo({ config: { prBody: 'full' } });
  t.after(repo.cleanup);
  const worktree = path.join(repo.dir, '.t2pr', 'worktrees', KEY);
  repo.git('worktree', 'add', '-b', BRANCH, worktree, 'origin/main');
  const git = (...args) => {
    const result = childProcess.spawnSync('git', args, { cwd: worktree, env: gitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  fs.writeFileSync(path.join(worktree, 'fix.js'), 'fixed\n');
  git('add', '-A');
  git('commit', '-m', TITLE);
  repo.write(`.t2pr/runs/${KEY}/body.md`, BODY);
  writeRecord(repo, KEY);

  const result = await publish(
    { repo, bodyFile: `../../runs/${KEY}/body.md` },
    { cwd: worktree },
  );

  assert.equal(result.code, 0, result.err);
  assert.equal(repo.originSha(BRANCH), git('rev-parse', 'HEAD'));
});

test('the command line runs with the worktree as working directory', (t) => {
  const { repo, bodyFile } = setup(t);
  // Without gh on PATH the run stops at the PR check, after config and git checks.
  const env = { ...gitEnv(), T2PR_JIRA_TOKEN: TOKEN };
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  const gitDirs = String(env[pathName])
    .split(path.delimiter)
    .filter((dir) => !['gh', 'gh.exe'].some((name) => fs.existsSync(path.join(dir, name))));
  env[pathName] = gitDirs.join(path.delimiter);
  const script = path.join(__dirname, '..', 'scripts', 'publish.js');
  const result = childProcess.spawnSync(
    process.execPath,
    [script, '--key', KEY, '--title', TITLE, '--body-file', bodyFile, '--run', 'run-1'],
    { cwd: repo.dir, env, encoding: 'utf8' },
  );
  assert.equal(result.status, 11, result.stderr);
  assert.match(result.stderr, /gh pr list failed/);
  assert.equal(repo.originSha(BRANCH), null);
});

test('pushes the checked commit even if the branch moves before the push', async (t) => {
  const fixture = setup(t);
  const { repo } = fixture;
  const checked = repo.git('rev-parse', 'HEAD').trim();
  const exec = (file, args) => {
    if (file === 'git' && args.includes('push')) repo.commit('later', { 'later.txt': TOKEN });
    return undefined;
  };
  const result = await publish(fixture, { exec });
  assert.equal(result.code, 0, result.err);
  assert.equal(repo.originSha(BRANCH), checked);
});

test('a default branch that moved on is still publishable', async (t) => {
  const fixture = setup(t);
  const { repo } = fixture;
  repo.git('checkout', 'main');
  repo.commit('someone else', { 'package.json': '{}' });
  repo.push();
  repo.git('checkout', BRANCH);
  const result = await publish(fixture);
  assert.equal(result.code, 0, result.err);
});

test('gh is told the repository when gitRemote names a real host', async (t) => {
  const remote = 'https://github.com/example/app.git';
  const fixture = setup(t, { config: { gitRemote: remote } });
  const exec = (file, args) =>
    args.includes('get-url') ? { code: 0, stdout: `${remote}\n`, stderr: '' } : undefined;
  const result = await publish(fixture, { exec });
  assert.equal(result.code, 0, result.err);
  for (const call of result.gh.calls) assert.equal(valueOf(call, '--repo'), 'github.com/example/app');
});

// ---------------------------------------------------------------- arguments and settings

test('stops on bad arguments, key, title and body', async (t) => {
  const fixture = setup(t);
  await stops(fixture, { argv: [] }, 10, /usage/);
  await stops(fixture, { argv: ['--key', KEY, '--title', 'x', '--body-file', 'a', '--force', 'y'] }, 10, /usage/);
  await stops(fixture, { argv: ['--key', KEY, '--key', KEY, '--body-file', 'a'] }, 10, /usage/);
  await stops(fixture, { key: 'APP-1 APP-2' }, 10, /not an issue key/);
  await stops(fixture, { key: 'OTHER-12' }, 10, /does not belong/);
  await stops(fixture, { title: '  ' }, 10, /title is empty/);
  await stops(fixture, { title: 'a\nb' }, 10, /one line/);
  await stops({ ...fixture, bodyFile: 'missing.md' }, {}, 10, /cannot read the body file/);
  fs.writeFileSync(fixture.bodyFile, ' \n\t\n');
  await stops(fixture, {}, 10, /body is empty/);
  fs.writeFileSync(fixture.bodyFile, Buffer.from('text', 'utf16le'));
  await stops(fixture, {}, 10, /not UTF-8/);
});

test('stops when the token is missing or empty', async (t) => {
  const fixture = setup(t);
  await stops(fixture, { env: { T2PR_JIRA_TOKEN: undefined } }, 2, /T2PR_JIRA_TOKEN is missing/);
  await stops(fixture, { env: { T2PR_JIRA_TOKEN: '  ' } }, 2, /T2PR_JIRA_TOKEN is missing/);
});

test('stops when the settings are missing or invalid', async (t) => {
  await stops(setup(t, { config: null }), {}, 2, /cannot read .*\.t2pr\.json \(create it there\)/);
  await stops(setup(t, { config: '{' }), {}, 2, /not valid JSON/);
});

test('stops when the fetch or push address is not gitRemote', async (t) => {
  await stops(
    setup(t, { config: { gitRemote: 'https://github.com/example/app.git' } }),
    {},
    10,
    /expected https:\/\/github\.com/,
  );
  const fixture = setup(t);
  const other = createRepo();
  t.after(other.cleanup);
  fixture.repo.git('config', 'remote.origin.pushurl', other.originUrl);
  await stops(fixture, {}, 10, /origin push address/);
  assert.equal(other.originSha(BRANCH), null);
});

test('stops when a git command fails', async (t) => {
  const fixture = setup(t);
  for (const command of ['fetch', 'status', 'rev-list', 'diff', 'cat-file', 'ls-tree']) {
    const exec = (file, args) =>
      file === 'git' && args.includes(command) ? { code: 128, stdout: '', stderr: 'broken' } : undefined;
    await stops(fixture, { exec }, 11, /broken/);
  }
});

// ---------------------------------------------------------------- repository state

test('stops when the current branch is not t2pr/<KEY>', async (t) => {
  const fixture = setup(t);
  await stops(fixture, { key: 'APP-13' }, 10, /APP-13 has no record/);
  fixture.repo.git('checkout', '--detach');
  await stops(fixture, {}, 10, /current branch is not/);
});

test('stops when the branch exists on the host, ancestor or not', async (t) => {
  const behind = setup(t);
  behind.repo.git('push', 'origin', `main:${REF}`);
  await stops(behind, {}, 10, /already exists on origin/);

  const same = setup(t);
  same.repo.git('push', 'origin', `HEAD:${REF}`);
  await stops(same, {}, 10, /already exists on origin/);
});

test('a branch created just before the push is neither fast-forwarded nor overwritten', async (t) => {
  for (const unrelated of [false, true]) {
    const fixture = setup(t);
    const { repo } = fixture;
    let theirs = repo.originSha('main');
    const exec = (file, args) => {
      if (file === 'git' && args.includes('push')) {
        if (unrelated) {
          theirs = repo.git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'theirs').trim();
        }
        repo.git('push', 'origin', `${theirs}:${REF}`);
      }
      return undefined;
    };
    const result = await publish(fixture, { exec });
    assert.equal(result.code, 11, result.err);
    assert.match(result.err, /did not create the branch/);
    assert.equal(repo.originSha(BRANCH), theirs);
    assert.equal(result.gh.created.length, 0);
    assert.equal(result.out, '');
    assertNeverForces(result.deps);
  }
});

test('stops when a pull request exists or cannot be checked', async (t) => {
  const fixture = setup(t);
  const gh = fakeGh({ prs: [{ head: BRANCH, url: 'https://github.com/example/app/pull/7' }] });
  await stops(fixture, { gh }, 10, /already exists: .*pull\/7/);
  await stops(fixture, { gh: fakeGh({ listFails: true }) }, 11, /gh pr list failed/);
  await stops(fixture, { gh: fakeGh({ installed: false }) }, 11, /gh pr list failed/);
  const exec = (file) => (file === 'gh' ? { code: 0, stdout: 'oops', stderr: '' } : undefined);
  await stops(fixture, { exec }, 11, /did not return a list/);
});

test('stops on uncommitted, staged and untracked changes', async (t) => {
  const fixture = setup(t);
  fixture.repo.write('untracked.txt', 'x');
  await stops(fixture, {}, 10, /uncommitted/);
  fixture.repo.git('add', 'untracked.txt');
  await stops(fixture, {}, 10, /uncommitted/);
  fixture.repo.git('rm', '-f', 'untracked.txt');
  fixture.repo.write('src/total.js', 'edited\n');
  await stops(fixture, {}, 10, /uncommitted/);
});

test('stops unless exactly the recorded ordinary commit is ahead', async (t) => {
  await stops(setup(t, { commit: false }), {}, 10, /only 0 of 1 parts are finished/);

  const two = setup(t);
  two.repo.commit('second', { 'b.txt': 'b' });
  await stops(two, {}, 10, /found 2/);

  const merge = setup(t, { commit: false });
  merge.repo.git('checkout', 'main');
  merge.repo.commit('second on main', { 'm.txt': 'm' });
  merge.repo.push();
  merge.repo.git('checkout', BRANCH);
  // A merge commit whose parents are both already on the host.
  const sha = merge.repo
    .git('commit-tree', 'main^{tree}', '-p', 'main~1', '-p', 'main', '-m', 'merge')
    .trim();
  merge.repo.git('reset', '--hard', sha);
  writeRecord(merge.repo, KEY);
  await stops(merge, {}, 10, /not a merge/);

  await stops(setup(t, { changes: {} }), {}, 10, /changes no files/);
});

test('a replace ref cannot hide what would be pushed', async (t) => {
  const fixture = setup(t, { changes: { 'package.json': '{}' } });
  const { repo } = fixture;
  const head = repo.git('rev-parse', 'HEAD').trim();
  repo.git('checkout', '--detach', 'main');
  const harmless = repo.commit('harmless', { 'ok.txt': 'ok' });
  repo.git('checkout', BRANCH);
  repo.git('replace', head, harmless);
  await stops(fixture, {}, 10, /protected file: package\.json/);
});

// ---------------------------------------------------------------- protected paths

test('stops when the commit touches a protected file', async (t) => {
  for (const name of ['package.json', '.github/workflows/ci.yml', 'sub/.env.local', 'App.CSPROJ']) {
    await stops(setup(t, { changes: { [name]: 'x' } }), {}, 10, /protected file/);
  }
  await stops(
    setup(t, { config: { extraProtectedPaths: ['infra/**'] }, changes: { 'infra/a.tf': 'x' } }),
    {},
    10,
    /infra\/a\.tf/,
  );
});

test('stops when a protected file is deleted or renamed away', async (t) => {
  const deleted = setup(t, { commit: false, files: { 'package.json': '{}' } });
  deleted.repo.git('rm', 'package.json');
  deleted.repo.commit(TITLE);
  writeRecord(deleted.repo, KEY);
  await stops(deleted, {}, 10, /protected file: package\.json/);

  const renamed = setup(t, { commit: false, files: { 'build.sh': 'echo build\n' } });
  renamed.repo.git('mv', 'build.sh', 'build.txt');
  renamed.repo.commit(TITLE);
  writeRecord(renamed.repo, KEY);
  await stops(renamed, {}, 10, /protected file: build\.sh/);
});

// ---------------------------------------------------------------- the token

test('stops when the token is in an added or changed file', async (t) => {
  const contents = {
    text: `const t = '${TOKEN}';\n`,
    binary: Buffer.concat([
      Buffer.from([0, 0xff, 0xfe, 0xc3]),
      Buffer.from(TOKEN),
      Buffer.from([0xe2, 0x82, 0, 1]),
    ]),
    utf16le: Buffer.from(`﻿key=${TOKEN}`, 'utf16le'),
    utf16be: Buffer.from(`key=${TOKEN}`, 'utf16le').swap16(),
  };
  for (const [name, content] of Object.entries(contents)) {
    await stops(setup(t, { changes: { [`data/${name}`]: content } }), {}, 10, /token appears in the file/);
  }
  const changed = setup(t, { commit: false, files: { 'a.txt': 'old\n' } });
  changed.repo.commit(TITLE, { 'a.txt': `old\n${TOKEN}\n` });
  writeRecord(changed.repo, KEY);
  await stops(changed, {}, 10, /token appears in the file a\.txt/);
});

test('stops when the token is in a path, the commit, the title or the body', async (t) => {
  await stops(setup(t, { changes: { [`notes/${TOKEN}.txt`]: 'x' } }), {}, 10, /in a file path/);
  await stops(setup(t, { message: `fix\n\nused ${TOKEN}` }), {}, 10, /in the commit message/);
  await stops(setup(t), { title: `fix: ${TOKEN} [APP-12]` }, 10, /in the title/);
  await stops(setup(t, { body: `curl -u x:${TOKEN}\n` }), {}, 10, /in the body/);
  // A protected path that holds the token is reported without it.
  await stops(setup(t, { changes: { [`${TOKEN}.pem`]: 'x' } }), {}, 10, /protected file: \*\*\*\.pem/);
});

// ---------------------------------------------------------------- failures of the push and PR

test('a rejected push exits 11 and nothing reaches the remote', async (t) => {
  const fixture = setup(t);
  fixture.repo.originHook('pre-receive', 'echo "no thanks"; exit 1');
  const result = await publish(fixture);
  assert.equal(result.code, 11, result.err);
  assert.match(result.err, /no thanks/);
  assert.equal(result.out, '');
  assert.equal(fixture.repo.originSha(BRANCH), null);
  assert.equal(result.gh.created.length, 0);
});

test('a push that succeeds but reports failure exits 12', async (t) => {
  const fixture = setup(t);
  const { repo } = fixture;
  const exec = (file, args) => {
    if (file !== 'git' || !args.includes('push')) return undefined;
    repo.git('push', 'origin', `HEAD:${REF}`);
    return { code: 128, stdout: '', stderr: 'the remote end hung up' };
  };
  const result = await publish(fixture, { exec });
  assert.equal(result.code, 12, result.err);
  assert.equal(JSON.parse(result.out).branch, BRANCH);
});

test('GitHub: a failed PR keeps the branch and prints the command', async (t) => {
  const fixture = setup(t);
  const result = await publish(fixture, { gh: fakeGh({ createFails: true }) });
  assert.equal(result.code, 12, result.err);
  assert.equal(fixture.repo.originSha(BRANCH), fixture.repo.git('rev-parse', 'HEAD').trim());
  const { branch, command } = JSON.parse(result.out);
  assert.equal(branch, BRANCH);
  assert.match(command, /^gh pr create --draft --base main --head t2pr\/APP-12 --title 'fix: show the sum \[APP-12\]' --body-file /);
  assert.ok(command.includes('body.md'));
});

// ---------------------------------------------------------------- GitLab

const GITLAB = { config: { gitHost: 'gitlab' } };
const MR = 'https://gitlab.example.com/group/app/-/merge_requests/5';

/* Records the push options and prints what a GitLab server would. */
function gitlabServer(repo, lines) {
  const record = path.join(repo.originDir, 'options.txt').replace(/\\/g, '/');
  repo.originHook(
    'post-receive',
    [
      'i=0',
      'while [ "$i" -lt "${GIT_PUSH_OPTION_COUNT:-0}" ]; do',
      `  eval "printf '%s\\n' \\"\\$GIT_PUSH_OPTION_$i\\"" >> '${record}'`,
      '  i=$((i+1))',
      'done',
      ...lines.map((line) => `echo '${line}'`),
    ].join('\n'),
  );
  return () => fs.readFileSync(record, 'utf8').split('\n').filter(Boolean);
}

test('GitLab: one push creates the draft merge request', async (t) => {
  const fixture = setup(t, { ...GITLAB, body: 'First line\r\nsecond "line"\r\n' });
  const { repo } = fixture;
  repo.git('config', 'push.pushOption', 'merge_request.merge_when_pipeline_succeeds');
  const options = gitlabServer(repo, ['View merge request for t2pr/APP-12:', `  ${MR}`]);

  const result = await publish(fixture);

  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), { url: MR });
  assert.equal(repo.originSha(BRANCH), repo.git('rev-parse', 'HEAD').trim());
  assert.deepEqual(options(), [
    'merge_request.create',
    'merge_request.draft',
    'merge_request.target=main',
    `merge_request.title=${TITLE}`,
    'merge_request.description=First line\\nsecond "line"\\n',
  ]);
  assert.equal(pushCalls(result.deps).length, 1);
  assert.equal(result.gh.calls.length, 0);
  assertNeverForces(result.deps);
});

test('GitLab: no merge request address exits 12 with the branch', async (t) => {
  const fixture = setup(t, GITLAB);
  gitlabServer(fixture.repo, [
    'To create a merge request for t2pr/APP-12, visit:',
    '  https://gitlab.example.com/group/app/-/merge_requests/new?x=1',
  ]);
  const result = await publish(fixture);
  assert.equal(result.code, 12, result.err);
  assert.notEqual(fixture.repo.originSha(BRANCH), null);
  const { branch, command } = JSON.parse(result.out);
  assert.equal(branch, BRANCH);
  assert.match(command, /^glab mr create --draft --target-branch main --source-branch t2pr\/APP-12 /);
});

test('GitLab: a server without push options gets nothing', async (t) => {
  const fixture = setup(t, GITLAB);
  fixture.repo.originGit('config', 'receive.advertisePushOptions', 'false');
  const result = await publish(fixture);
  assert.equal(result.code, 11, result.err);
  assert.equal(fixture.repo.originSha(BRANCH), null);
});

test('stops before pushing when the commit subject differs from the title', async (t) => {
  await stops(setup(t, { message: 'something else' }), {}, 10, /commit subject differs/);
  await stops(setup(t), { title: `${TITLE} ` }, 10, /commit subject differs/);
});

test('GitHub: the default sends an empty body, the body file is still required', async (t) => {
  const fixture = setup(t, { config: { prBody: 'empty' } });
  let sentBody;
  const gh = fakeGh();
  const spy = (args, options) => {
    if (args[1] === 'create') sentBody = fs.readFileSync(valueOf(args, '--body-file'), 'utf8');
    return gh(args, options);
  };
  spy.created = gh.created;
  const result = await publish(fixture, { gh: spy });
  assert.equal(result.code, 0, result.err);
  assert.equal(sentBody, '');
  await stops(setup(t, { config: { prBody: 'empty' }, body: ' \n' }), {}, 10, /body is empty/);
});

test('empty mode: the token check does not look at the unsent body', async (t) => {
  const fixture = setup(t, { config: { prBody: 'empty' }, body: `curl -u x:${TOKEN}\n` });
  const result = await publish(fixture);
  assert.equal(result.code, 0, result.err);
});

test('empty mode: the recovery command never points at the body file', async (t) => {
  const fixture = setup(t, { config: { prBody: 'empty' } });
  const result = await publish(fixture, { gh: fakeGh({ createFails: true }) });
  assert.equal(result.code, 12, result.err);
  const { command } = JSON.parse(result.out);
  assert.match(command, / --body ''/);
  assert.ok(!command.includes('body.md') && !command.includes('--body-file'));
});

test('GitLab, empty mode: no description is sent, and a quick action is not checked', async (t) => {
  const fixture = setup(t, { config: { gitHost: 'gitlab', prBody: 'empty' }, body: 'Fix.\n/merge\n' });
  const options = gitlabServer(fixture.repo, ['View merge request for t2pr/APP-12:', `  ${MR}`]);
  const result = await publish(fixture);
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(options(), [
    'merge_request.create',
    'merge_request.draft',
    'merge_request.target=main',
    `merge_request.title=${TITLE}`,
  ]);
});

test('GitLab, empty mode: the recovery command has an empty description', async (t) => {
  const fixture = setup(t, { config: { gitHost: 'gitlab', prBody: 'empty' } });
  gitlabServer(fixture.repo, ['To create a merge request for t2pr/APP-12, visit:']);
  const result = await publish(fixture);
  assert.equal(result.code, 12, result.err);
  const { command } = JSON.parse(result.out);
  assert.ok(command.endsWith(" --description ''"), command);
});

test('GitLab: stops on a quick action in the body', async (t) => {
  await stops(setup(t, { ...GITLAB, body: 'Fix.\n/merge\n' }), {}, 10, /quick action/);
  await stops(setup(t, { ...GITLAB, body: '/approve please\n' }), {}, 10, /quick action/);
});

// ---------------------------------------------------------------- record and parts

const FEATURE = 'feat: show the status [APP-12]';
const partSubject = (n) => `${FEATURE} (part ${n})`;
const recordFile = (repo) => path.join(repo.dir, '.t2pr', 'runs', KEY, 'run.json');
const readRecord = (repo) => JSON.parse(fs.readFileSync(recordFile(repo), 'utf8'));

/* A branch with one commit per entry of parts, and a record of all of them. */
function setupParts(t, parts, options = {}) {
  const fixture = setup(t, { commit: false, record: false, ...options });
  parts.forEach((changes, index) => fixture.repo.commit(partSubject(index + 1), changes));
  if (options.record !== false) writeRecord(fixture.repo, KEY);
  return fixture;
}

const twoParts = () => [{ 'src/a.js': 'a\n' }, { 'src/b.js': 'b\n' }];

test('two and four parts: one push with every commit, and the record is marked as published', async (t) => {
  for (const count of [2, 4]) {
    const fixture = setupParts(t, Array.from({ length: count }, (_, i) => ({ [`src/p${i}.js`]: `${i}\n` })));
    const { repo } = fixture;
    const head = repo.git('rev-parse', 'HEAD').trim();
    const result = await publish(fixture, { title: FEATURE });
    assert.equal(result.code, 0, result.err);
    assert.equal(repo.originSha(BRANCH), head);
    assert.equal(pushCalls(result.deps).length, 1);
    assert.equal(repo.originGit('rev-list', '--count', `main..${BRANCH}`).trim(), String(count));
    assert.equal(readRecord(repo).published, true);
    assertNeverForces(result.deps);
  }
});

test('one part: the record is marked as published after exit 0 and after a failed PR', async (t) => {
  const done = setup(t);
  assert.equal((await publish(done)).code, 0);
  assert.equal(readRecord(done.repo).published, true);

  const failed = setup(t);
  const result = await publish(failed, { gh: fakeGh({ createFails: true }) });
  assert.equal(result.code, 12, result.err);
  assert.equal(readRecord(failed.repo).published, true);
});

test('a record that cannot be marked gives a warning and keeps the exit code', async (t) => {
  for (const createFails of [false, true]) {
    const fixture = setup(t);
    const file = recordFile(fixture.repo);
    const exec = (name, args) => {
      // Once the push has started, the record folder is replaced by a file.
      if (name === 'git' && args.includes('push')) {
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
        fs.writeFileSync(path.dirname(file), 'not a folder');
      }
      return undefined;
    };
    const result = await publish(fixture, { exec, gh: fakeGh({ createFails }) });
    assert.equal(result.code, createFails ? 12 : 0, result.err);
    assert.match(result.err, /warning: the branch was pushed, but the record could not be marked as published/);
    assert.notEqual(fixture.repo.originSha(BRANCH), null);
  }
});

test('stops without a record, with a damaged or unfinished one, or a published one', async (t) => {
  await stops(setup(t, { record: false }), {}, 10, /has no record/);
  const damaged = setup(t);
  fs.writeFileSync(recordFile(damaged.repo), '{ nope');
  await stops(damaged, {}, 10, /run\.json: not valid JSON/);
  const wrong = setup(t);
  fs.writeFileSync(recordFile(wrong.repo), JSON.stringify({ ...readRecord(wrong.repo), parts: [] }));
  await stops(wrong, {}, 10, /"parts" must be/);
  const unfinished = setupParts(t, twoParts(), { record: false });
  writeRecord(unfinished.repo, KEY, { parts: 3 });
  await stops(unfinished, { title: FEATURE }, 10, /only 2 of 3 parts are finished/);
  const published = setup(t);
  writeRecord(published.repo, KEY, { published: true });
  await stops(published, {}, 10, /already marked as published/);
});

test('exit 9: the run id is not the current one', async (t) => {
  const result = await stops(setup(t), { run: 'run-0' }, 9, /another session took over/);
  assert.equal(result.code, 9);
});

test('stops when the commits differ from the record', async (t) => {
  // A wrong order: the record names the commits the other way round.
  const swapped = setupParts(t, twoParts());
  const record = readRecord(swapped.repo);
  [record.parts[0].commit, record.parts[1].commit] = [record.parts[1].commit, record.parts[0].commit];
  fs.writeFileSync(recordFile(swapped.repo), JSON.stringify(record));
  await stops(swapped, { title: FEATURE }, 10, /not the one recorded for part 1/);

  // Another base commit than the recorded one.
  const based = setupParts(t, twoParts(), { record: false });
  writeRecord(based.repo, KEY, { base: based.repo.git('rev-parse', 'HEAD~1').trim() });
  await stops(based, { title: FEATURE }, 10, /expected exactly 2 commits|not the one recorded|recorded base/);

  // A merge in the middle.
  const merged = setup(t, { commit: false, record: false });
  const { repo } = merged;
  repo.commit(partSubject(1), { 'src/a.js': 'a\n' });
  const side = repo.git('commit-tree', 'HEAD^{tree}', '-p', 'main', '-m', 'side').trim();
  repo.git('merge', '--no-ff', '-m', partSubject(2), side);
  repo.commit(partSubject(3), { 'src/c.js': 'c\n' });
  const ids = repo.git('rev-list', '--reverse', '--first-parent', `origin/main..${BRANCH}`).trim().split('\n');
  writeRecord(repo, KEY, { parts: 3 });
  const withMerge = readRecord(repo);
  withMerge.parts.forEach((part, i) => {
    part.commit = ids[i];
    part.subject = partSubject(i + 1);
  });
  fs.writeFileSync(recordFile(repo), JSON.stringify(withMerge));
  await stops(merged, { title: FEATURE }, 10, /expected exactly 3 commits|not a merge/);
});

test('every commit is checked against its own parent', async (t) => {
  // An empty commit in the middle.
  await stops(setupParts(t, [{ 'src/a.js': 'a\n' }, {}, { 'src/c.js': 'c\n' }]), { title: FEATURE }, 10, /part 2\) changes no files/);
  // The token, added in part 1 and removed in part 2, is still in the history.
  const token = setupParts(t, [{ 'src/a.js': `t=${TOKEN}\n` }, { 'src/a.js': 'clean\n' }]);
  await stops(token, { title: FEATURE }, 10, /token appears in the file src\/a\.js of commit [0-9a-f]+ \(part 1\)/);
  // A protected file, added in part 1 and deleted in part 2.
  const fixture = setup(t, { commit: false, record: false });
  fixture.repo.commit(partSubject(1), { 'package.json': '{}' });
  fixture.repo.git('rm', '-q', 'package.json');
  fixture.repo.commit(partSubject(2), { 'src/b.js': 'b\n' });
  writeRecord(fixture.repo, KEY);
  const result = await stops(fixture, { title: FEATURE }, 10, /part 1\) touches a protected file: package\.json/);
  assert.match(result.err, /part 2\) touches a protected file: package\.json/);
});

test('several parts: each subject needs its part number, and the title the key', async (t) => {
  const fixture = setup(t, { commit: false, record: false });
  fixture.repo.commit(partSubject(1), { 'src/a.js': 'a\n' });
  fixture.repo.commit(FEATURE, { 'src/b.js': 'b\n' });
  writeRecord(fixture.repo, KEY);
  await stops(fixture, { title: FEATURE }, 10, /part 2\): the subject must end with " \(part 2\)"/);
  await stops(setupParts(t, twoParts()), { title: 'feat: show the status' }, 10, /title does not contain APP-12/);
});
