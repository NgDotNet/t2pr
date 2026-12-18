'use strict';

/*
 * Test support. `node --test` also loads this file as a test file, so it must
 * do nothing when loaded.
 *
 *   createRepo(options) -> repo
 *     A temporary work repository with a local bare "origin".
 *     options: config    object merged over validConfig(); a string is written
 *                        as is; null leaves .t2pr.json out
 *              branch    origin's HEAD branch, default 'main'
 *              files     { 'relative/path': content } added to the first commit
 *     repo: dir, originDir, originUrl (what `git remote get-url` prints), branch,
 *           config (the object written, or null)
 *           git(...args) -> stdout         in dir; throws on failure
 *           originGit(...args) -> stdout   in the bare repository
 *           write(path, content)
 *           commit(message, files?) -> sha writes files, then `git add -A`
 *           push(branch?)
 *           originBranches() -> ['main', ...]
 *           originSha(branch) -> sha or null
 *           originHook(name, shellScript)  e.g. 'pre-receive', 'post-receive'
 *           cleanup()                      use t.after(repo.cleanup)
 *
 *   validConfig(overrides) -> .t2pr.json object
 *
 *   fakeDeps(options) -> deps for run(argv, deps)
 *     options: cwd      working directory, needed for git
 *              env      merged over ENV; an undefined value removes the name
 *              gh       a fakeGh() (default: gh is missing, code 127)
 *              request  a fakeJira() (default: rejects)
 *              stdin    string returned by deps.readStdin() (default '')
 *              exec     (file, args, {cwd}) -> result, or undefined to fall
 *                       through. Use it to make a git command fail.
 *     Only git really runs, with no global or system configuration. Other
 *     programs return 127 unless options.exec answers.
 *     Extras: deps.out(), deps.err(), deps.calls -> [{ file, args, cwd }]
 *
 *   fakeGh(options) -> (args, {cwd}) -> result
 *     options: installed (true), repoViewFails, listFails, createFails,
 *              prs: [{ head, url }], url (address of a created PR)
 *     Answers `repo view`, `pr list --head` and `pr create`.
 *     Extras: calls (argument lists), created (argument lists of `pr create`)
 *
 *   fakeJira(options) -> request(url, { method, headers, body, timeoutMs })
 *     options: site, cloudId, email, token (defaults match validConfig and ENV)
 *              issues   { 'APP-12': { type, summary, description, environment,
 *                                     customfield_1: ... } }
 *              tenant   replaces the tenant_info answer
 *              issue    replaces the issue answer
 *              comment  replaces the answer to a new comment; by default 201
 *                       { id: '10001' } when the Authorization header matches,
 *                       else 401
 *              search   replaces the answer to the live check (doctor); by
 *                       default 200 { issues: [] } when the Authorization
 *                       header matches, else 401
 *     A replacement is a response { status, headers, body }, an Error to reject
 *     with, or a function (url, options) returning either.
 *     Extras: calls -> [{ url, method, headers, body, timeoutMs }]; method is
 *     'GET' when the caller gave none
 *
 *   writeRecord(repo, key, options) -> record
 *     Writes a valid .t2pr/runs/<key>/run.json for the commits on the branch
 *     t2pr/<key> after origin's default branch. Each commit finishes one part.
 *     options: parts     number of parts (default: the number of commits, at
 *                        least 1); parts without a commit are unfinished
 *              kind      'bug' or 'feature' (default: 'bug' for one part)
 *              runId     default 'run-1'
 *              base      default: the parent of the first commit, or the
 *                        branch head when there is none
 *              ...       any other field replaces the record's own
 *
 *   jsonResponse(status, value, headers?) -> response
 *   timeoutError() -> Error with code 'ETIMEDOUT'
 */

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENV = Object.freeze({
  T2PR_JIRA_EMAIL: 'dev@example.com',
  T2PR_JIRA_TOKEN: 'test-token-7f3a9c',
});
const { liveCheckPath } = require('../scripts/lib/jira');

const SITE = 'example.atlassian.net';
const CLOUD_ID = 'cloud-123';

// The current environment without anything that could change how git behaves.
function gitEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(name)) env[name] = value;
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null'; // Git for Windows cannot open os.devNull.
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function spawnGit(args, cwd) {
  const result = childProcess.spawnSync('git', args, {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    return { code: result.error.code === 'ENOENT' ? 127 : 1, stdout: '', stderr: result.error.message };
  }
  return {
    code: result.status === null ? 1 : result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function mustGit(args, cwd) {
  const result = spawnGit(args, cwd);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.code}): ${result.stderr}`);
  }
  return result.stdout;
}

function validConfig(overrides = {}) {
  return {
    jiraSite: SITE,
    projectKey: 'APP',
    gitRemote: 'https://github.com/example/app.git',
    gitHost: 'github',
    defaultBranch: 'main',
    testCommand: 'node --test',
    ...overrides,
  };
}

function createRepo(options = {}) {
  const branch = options.branch || 'main';
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 't2pr-test-')));
  const dir = path.join(root, 'work');
  const originDir = path.join(root, 'origin.git');
  const originUrl = originDir.replace(/\\/g, '/');

  const git = (...args) => mustGit(args, dir);
  const originGit = (...args) => mustGit(args, originDir);

  const write = (name, content) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const commit = (message, files = {}) => {
    for (const [name, content] of Object.entries(files)) write(name, content);
    git('add', '-A');
    git('commit', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  const push = (name = branch) => git('push', 'origin', `${name}:refs/heads/${name}`);

  mustGit(['init', '--bare', originDir], root);
  originGit('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  originGit('config', 'receive.advertisePushOptions', 'true');

  mustGit(['init', dir], root);
  git('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', originUrl);

  let config = null;
  const files = { 'README.md': 'test repository\n', '.gitignore': '.t2pr/\n.t2pr.json\n.claude/settings.local.json\n' };
  if (typeof options.config === 'string') {
    files['.t2pr.json'] = options.config;
  } else if (options.config !== null) {
    config = validConfig({ gitRemote: originUrl, defaultBranch: branch, ...options.config });
    files['.t2pr.json'] = `${JSON.stringify(config, null, 2)}\n`;
  }
  commit('Initial commit', { ...files, ...options.files });
  push();
  git('fetch', 'origin');

  return {
    dir,
    originDir,
    originUrl,
    branch,
    config,
    git,
    originGit,
    write,
    commit,
    push,
    originBranches: () =>
      originGit('for-each-ref', '--format=%(refname:strip=2)', 'refs/heads')
        .split('\n')
        .filter(Boolean),
    originSha: (name) => {
      const result = spawnGit(['rev-parse', '--verify', `refs/heads/${name}`], originDir);
      return result.code === 0 ? result.stdout.trim() : null;
    },
    originHook: (name, script) => {
      const file = path.join(originDir, 'hooks', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

function fakeGh(options = {}) {
  const prs = [...(options.prs || [])];
  const result = (code, stdout = '', stderr = '') => ({ code, stdout, stderr });
  const valueOf = (args, ...names) => {
    for (let i = 0; i < args.length; i += 1) {
      const [name, ...rest] = args[i].split('=');
      if (names.includes(name)) return rest.length > 0 ? rest.join('=') : args[i + 1];
    }
    return undefined;
  };
  const gh = (args) => {
    gh.calls.push([...args]);
    if (options.installed === false) return result(127, '', 'gh: program not found');
    const command = args.slice(0, 2).join(' ');
    if (command === 'repo view') {
      return options.repoViewFails
        ? result(1, '', 'GraphQL: Could not resolve to a Repository')
        : result(0, 'example/app\n');
    }
    if (command === 'pr list') {
      if (options.listFails) return result(1, '', 'gh: could not list pull requests');
      const head = valueOf(args, '--head', '-H');
      const found = prs.filter((pr) => head === undefined || pr.head === head);
      return result(0, `${JSON.stringify(found.map((pr) => ({ url: pr.url })))}\n`);
    }
    if (command === 'pr create') {
      gh.created.push([...args]);
      if (options.createFails) return result(1, '', 'pull request create failed');
      const url = options.url || 'https://github.com/example/app/pull/1';
      prs.push({ head: valueOf(args, '--head', '-H'), url });
      return result(0, `${url}\n`);
    }
    return result(1, '', `fake gh: unsupported command: ${args.join(' ')}`);
  };
  gh.calls = [];
  gh.created = [];
  return gh;
}

function fakeDeps(options = {}) {
  const env = { ...ENV, ...options.env };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete env[name];
  }
  const out = [];
  const err = [];
  const calls = [];
  const cwd = options.cwd || os.tmpdir();
  return {
    cwd,
    env,
    calls,
    stdout: (str) => out.push(str),
    stderr: (str) => err.push(str),
    out: () => out.join(''),
    err: () => err.join(''),
    exec: (file, args, execOptions = {}) => {
      const call = { file, args: [...args], cwd: execOptions.cwd || cwd };
      calls.push(call);
      const answer = options.exec && options.exec(file, args, { cwd: call.cwd });
      if (answer) return answer;
      if (file === 'git') return spawnGit(args, call.cwd);
      if (file === 'gh' && options.gh) return options.gh(args, { cwd: call.cwd });
      return { code: 127, stdout: '', stderr: `${file}: program not found` };
    },
    readStdin: () => options.stdin || '',
    fs: options.fs,
    request:
      options.request ||
      (async (url) => {
        throw new Error(`unexpected request: ${url}`);
      }),
  };
}

function writeRecord(repo, key = 'APP-12', options = {}) {
  const { parts: count, kind, runId = 'run-1', base, ...rest } = options;
  const branch = `refs/heads/t2pr/${key}`;
  const commits = mustGit(['rev-list', '--reverse', '--parents', `refs/remotes/origin/${repo.branch}..${branch}`], repo.dir)
    .split('\n')
    .filter(Boolean)
    .map((line) => line.trim().split(' '));
  const subject = (id) => mustGit(['show', '-s', '--format=%s', id], repo.dir).replace(/\r?\n$/, '');
  const total = count || Math.max(1, commits.length);
  const parts = Array.from({ length: total }, (_, index) => {
    const commit = commits[index];
    return {
      name: `Part ${index + 1}`,
      criteria: total === 1 && kind !== 'feature' ? [] : [`Criterion ${index + 1}`],
      files: total === 1 && kind !== 'feature' ? [] : [`src/part${index + 1}.js`],
      newTestFiles: [],
      noFailingTestReason: null,
      commit: commit ? commit[0] : null,
      subject: commit ? subject(commit[0]) : null,
      attempts: [],
    };
  });
  const record = {
    version: 1,
    key,
    kind: kind || (total === 1 ? 'bug' : 'feature'),
    runId,
    ticketHash: 'hash-1',
    base: base || (commits.length > 0 ? commits[0][1] : mustGit(['rev-parse', branch], repo.dir).trim()),
    lastActivity: '2026-12-18T00:00:00.000Z',
    stopNote: null,
    startOverOnly: false,
    baseline: [],
    published: false,
    parts,
    ...rest,
  };
  const file = path.join(repo.dir, '.t2pr', 'runs', key, 'run.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

function jsonResponse(status, value, headers = {}) {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(value),
  };
}

function timeoutError() {
  const error = new Error('the request timed out');
  error.code = 'ETIMEDOUT';
  return error;
}

function fakeJira(options = {}) {
  const site = options.site || SITE;
  const cloudId = options.cloudId || CLOUD_ID;
  const email = options.email || ENV.T2PR_JIRA_EMAIL;
  const token = options.token || ENV.T2PR_JIRA_TOKEN;
  const authorization = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
  const issues = options.issues || {};

  const replaced = (replacement, url, requestOptions) => {
    const answer = typeof replacement === 'function' ? replacement(url, requestOptions) : replacement;
    if (answer instanceof Error) throw answer;
    return answer;
  };

  const request = async (url, requestOptions = {}) => {
    const { method = 'GET', headers = {}, body, timeoutMs } = requestOptions;
    request.calls.push({ url: String(url), method, headers: { ...headers }, body, timeoutMs });
    const parsed = new URL(url);

    if (parsed.href === `https://${site}/_edge/tenant_info`) {
      if (options.tenant) return replaced(options.tenant, url, requestOptions);
      return jsonResponse(200, { cloudId });
    }

    const probe = new URL(`https://api.atlassian.com${liveCheckPath('KEY')}`).pathname;
    if (parsed.origin === 'https://api.atlassian.com' && parsed.pathname === `/ex/jira/${cloudId}${probe}`) {
      if (options.search) return replaced(options.search, url, requestOptions);
      const sent = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization');
      if (!sent || sent[1] !== authorization) return jsonResponse(401, { errorMessages: ['Client must be authenticated'] });
      return jsonResponse(200, { issues: [] });
    }

    const prefix = `/ex/jira/${cloudId}/rest/api/2/issue/`;
    // Before the issue route, which matches by prefix.
    if (parsed.origin === 'https://api.atlassian.com' && parsed.pathname.startsWith(prefix) && parsed.pathname.endsWith('/comment')) {
      if (requestOptions.method !== 'POST') return jsonResponse(405, { errorMessages: ['fake Jira: only POST'] });
      if (options.comment) return replaced(options.comment, url, requestOptions);
      const sent = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization');
      if (!sent || sent[1] !== authorization) {
        return jsonResponse(401, { errorMessages: ['Client must be authenticated'] });
      }
      const key = decodeURIComponent(parsed.pathname.slice(prefix.length, -'/comment'.length));
      if (!Object.prototype.hasOwnProperty.call(issues, key)) return jsonResponse(404, { errorMessages: ['Issue does not exist'] });
      return jsonResponse(201, { id: '10001' });
    }
    if (parsed.origin === 'https://api.atlassian.com' && parsed.pathname.startsWith(prefix)) {
      if (options.issue) return replaced(options.issue, url, requestOptions);
      const sent = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization');
      if (!sent || sent[1] !== authorization) {
        return jsonResponse(401, { errorMessages: ['Client must be authenticated'] });
      }
      const key = decodeURIComponent(parsed.pathname.slice(prefix.length));
      const issue = Object.prototype.hasOwnProperty.call(issues, key) ? issues[key] : null;
      if (!issue) return jsonResponse(404, { errorMessages: ['Issue does not exist'] });
      const { type = 'Bug', ...rest } = issue;
      const all = {
        issuetype: { name: type },
        summary: 'Total is wrong',
        description: 'Adding two items shows the price of one. It should show the sum.',
        environment: null,
        ...rest,
      };
      const wanted = parsed.searchParams.get('fields');
      const fields = wanted
        ? Object.fromEntries(wanted.split(',').filter((n) => n in all).map((n) => [n, all[n]]))
        : all;
      return jsonResponse(200, { key, fields });
    }

    return jsonResponse(404, { errorMessages: ['fake Jira: unknown address'] });
  };
  request.calls = [];
  return request;
}

module.exports = {
  ENV,
  SITE,
  CLOUD_ID,
  gitEnv,
  validConfig,
  createRepo,
  fakeGh,
  fakeDeps,
  fakeJira,
  writeRecord,
  jsonResponse,
  timeoutError,
};
