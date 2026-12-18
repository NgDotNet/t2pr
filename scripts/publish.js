'use strict';

/*
 * The only t2pr script that pushes. Specs: docs/designs/t2pr-start.md and
 * docs/designs/t2pr-start-interactive.md, "Commits and publishing".
 *
 *   node scripts/publish.js --key <KEY> --title <text> --body-file <path> --run <id>
 *
 * Run it with the worktree as the working directory. It reads the ticket's
 * record (.t2pr/runs/<KEY>/run.json) and pushes only when every part is
 * finished and the commits ahead of the default branch are exactly the recorded
 * ones. Each commit is checked against its own parent. After the push, the
 * record is marked as published.
 *
 * Exit codes: 0 published; 2 configuration or token missing; 9 another session
 * took over (the run id is not the current one), nothing pushed; 10 a check
 * failed or the record is missing, damaged or unfinished, nothing pushed; 11 a
 * git or host command failed, nothing pushed; 12 pushed but no PR, with
 * {"branch", "command"} on stdout.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  realDeps,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  assertOriginMatches,
  findProtectedPaths,
} = require('./lib/config');
const { loadRecord, saveRecord, assertRunId, subjectFits, finishedCount } = require('./lib/run-record');

const USAGE = 'usage: publish.js --key <KEY> --title <text> --body-file <path> --run <id>';

const EXIT_FOR_CODE = {
  'invalid-key': 10,
  'key-mismatch': 10,
  'remote-mismatch': 10,
  'config-missing': 2,
  'config-invalid': 2,
  'git-failed': 11,
  'record-invalid': 10,
  'run-superseded': 9,
};

class Stop extends Error {
  constructor(exitCode, ...reasons) {
    super(reasons.join('; '));
    this.exitCode = exitCode;
    this.reasons = reasons;
  }
}

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim().slice(0, 500);

function parseArgs(argv) {
  const names = { '--key': 'key', '--title': 'title', '--body-file': 'bodyFile', '--run': 'run' };
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = Object.prototype.hasOwnProperty.call(names, argv[i]) ? names[argv[i]] : null;
    if (!name || name in args || i + 1 >= argv.length) throw new Stop(10, USAGE);
    args[name] = argv[i + 1];
  }
  if (Object.keys(args).length !== 4) throw new Stop(10, USAGE);
  return args;
}

function readBody(deps, bodyFile) {
  let body;
  try {
    body = fs.readFileSync(path.resolve(deps.cwd, bodyFile), 'utf8');
  } catch (error) {
    throw new Stop(10, `cannot read the body file: ${oneLine(error.message)}`);
  }
  body = body.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (body.trim() === '') throw new Stop(10, 'the PR body is empty');
  if (body.includes('\0')) throw new Stop(10, 'the body file is not UTF-8 text');
  return body;
}

// Replace refs are ignored: a push sends the real objects, so those are checked.
function runGit(deps, args) {
  return deps.exec('git', ['--no-replace-objects', ...args], { cwd: deps.cwd });
}

function git(deps, args) {
  const result = runGit(deps, args);
  if (result.code !== 0) {
    throw new Stop(11, `git ${args[0]} failed: ${oneLine(result.stderr) || `exit code ${result.code}`}`);
  }
  return result.stdout;
}

/* The commit a branch on origin points to right now, or null. */
function remoteSha(deps, ref) {
  for (const line of git(deps, ['ls-remote', 'origin', ref]).split('\n')) {
    const [sha, name] = line.replace(/\r$/, '').split('\t');
    if (name === ref) return sha;
  }
  return null;
}

/*
 * The recorded commits, oldest first, each with its parent, once git and the
 * record agree on every one of them.
 */
function commitsToPush(deps, ref, defaultBranch, record) {
  const current = runGit(deps, ['symbolic-ref', '--quiet', 'HEAD']);
  if (current.code !== 0 || current.stdout.trim() !== ref) {
    throw new Stop(10, `the current branch is not ${ref.slice('refs/heads/'.length)}`);
  }
  const status = git(deps, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  if (status !== '') throw new Stop(10, 'there are uncommitted changes');
  if (remoteSha(deps, ref) !== null) {
    throw new Stop(10, `the branch ${ref.slice('refs/heads/'.length)} already exists on origin`);
  }
  const base = remoteSha(deps, `refs/heads/${defaultBranch}`);
  if (base === null) throw new Stop(10, `origin has no branch ${defaultBranch}`);

  const head = git(deps, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  const ahead = git(deps, ['rev-list', '--reverse', '--topo-order', '--parents', `${base}..${head}`])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, ...parents] = line.split(' ');
      return { id, parents };
    });
  const recorded = record.parts.map((part) => part.commit);
  if (ahead.length !== recorded.length) {
    throw new Stop(
      10,
      `expected exactly ${recorded.length} commit${recorded.length === 1 ? '' : 's'} ahead of origin/${defaultBranch}, as recorded, found ${ahead.length}`,
    );
  }
  let parent = record.base;
  return ahead.map((commit, index) => {
    if (commit.parents.length !== 1) {
      throw new Stop(10, `commit ${commit.id.slice(0, 12)} must be an ordinary commit with one parent, not a merge`);
    }
    if (commit.id !== recorded[index]) {
      throw new Stop(10, `commit ${index + 1} ahead of origin/${defaultBranch} is not the one recorded for part ${index + 1}`);
    }
    if (commit.parents[0] !== parent) {
      throw new Stop(
        10,
        index === 0
          ? 'the first commit does not start from the recorded base commit'
          : `commit ${commit.id.slice(0, 12)} does not follow the commit of part ${index}`,
      );
    }
    parent = commit.id;
    return { head: commit.id, parent: commit.parents[0] };
  });
}

/* The subject of a commit that will be pushed. */
function commitSubject(deps, head) {
  return git(deps, ['show', '-s', '--format=%s', head]).replace(/\r?\n$/, '');
}

function changedFiles(deps, { head, parent }) {
  const out = git(deps, [
    'diff', '--name-status', '--no-renames', '-z', '--no-relative', '--ignore-submodules=none', parent, head, '--',
  ]);
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i], path: parts[i + 1] });
  return files;
}

// NUL bytes are dropped too, so that UTF-16 and UTF-32 text is also searched.
// Bytes that are not UTF-8 never swallow the ASCII bytes that follow them.
const holds = (text, token) => text.includes(token) || text.replace(/\0/g, '').includes(token);

/* Where in one commit the token appears: its message, author and files. */
function findToken(deps, token, head, files) {
  const found = [];
  // The whole commit object: message, author and committer.
  if (holds(git(deps, ['cat-file', 'commit', head]), token)) found.push('the commit message or author');
  for (const file of files) {
    if (holds(file.path, token)) found.push('a file path');
    if (file.status === 'D') continue;
    const entry = git(deps, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', head, '--', file.path]);
    const match = /^[0-7]+ (blob|commit) ([0-9a-f]+)\t/.exec(entry);
    if (!match) throw new Stop(11, `cannot read ${file.path} in the commit`);
    // A submodule entry is only a commit id, with no contents here.
    if (match[1] === 'commit') continue;
    if (holds(git(deps, ['cat-file', 'blob', match[2]]), token)) found.push(`the file ${file.path}`);
  }
  return [...new Set(found)];
}

/*
 * HOST/OWNER/REPO for gh, so that it cannot pick another remote such as
 * "upstream". null when the address does not name a real host (an SSH alias or
 * a local path): gh then works it out from the remotes itself.
 */
function githubRepo(remote) {
  const match =
    /^https?:\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(remote) ||
    /^(?:ssh:\/\/)?git@(github\.com)(?::22\/|[:/])([^/:]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(remote);
  return match ? `${match[1]}/${match[2]}/${match[3]}` : null;
}

function assertNoPullRequest(deps, branch, repoArgs) {
  const result = deps.exec(
    'gh',
    ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'url', ...repoArgs],
    { cwd: deps.cwd },
  );
  if (result.code !== 0) {
    throw new Stop(11, `gh pr list failed: ${oneLine(result.stderr) || `exit code ${result.code}`}`);
  }
  let prs;
  try {
    prs = JSON.parse(result.stdout);
  } catch {
    prs = null;
  }
  if (!Array.isArray(prs)) throw new Stop(11, 'gh pr list did not return a list');
  if (prs.length > 0) {
    throw new Stop(10, `a pull request for ${branch} already exists: ${prs.map((pr) => pr && pr.url).join(', ')}`);
  }
}

/*
 * Pushes one commit to a branch that must not exist. The lease has an empty
 * expected value, which git reads as "only create": the push is refused when
 * the branch exists, even if it could be fast-forwarded. It can never overwrite.
 */
function push(deps, ref, head, options) {
  const args = [
    // Settings that would send push options, tags or submodules of their own.
    '-c', 'push.pushOption=',
    'push',
    '--porcelain',
    '--no-follow-tags',
    '--recurse-submodules=no',
    `--force-with-lease=${ref}:`,
    ...options.flatMap((option) => ['-o', option]),
    'origin',
    `${head}:${ref}`,
  ];
  const result = runGit(deps, args);
  const created = result.stdout.split('\n').some((line) => line.startsWith(`*\t${head}:${ref}\t`));
  if (result.code === 0 && created) return result;

  const detail = oneLine(`${result.stderr} ${result.stdout}`) || `exit code ${result.code}`;
  // A connection can break after the server has already made the branch.
  let now;
  try {
    now = remoteSha(deps, ref);
  } catch {
    throw new Stop(11, `git push failed: ${detail}`, `could not check whether origin now has ${ref}`);
  }
  if (result.code !== 0 && now === head) {
    throw new Stop(12, `git push reported a failure but origin has the branch: ${detail}`);
  }
  throw new Stop(11, `git push did not create the branch: ${detail}`);
}

// Quoted for a POSIX shell.
const quote = (text) => (/^[A-Za-z0-9_./:=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

function recoveryCommand(config, branch, title, bodyPath, repoArgs) {
  const empty = config.prBody !== 'full';
  if (config.gitHost === 'github') {
    return [
      'gh', 'pr', 'create', '--draft', '--base', config.defaultBranch, '--head', branch,
      '--title', title, ...(empty ? ['--body', ''] : ['--body-file', bodyPath]), ...repoArgs,
    ].map(quote).join(' ');
  }
  const words = [
    'glab', 'mr', 'create', '--draft', '--target-branch', config.defaultBranch,
    '--source-branch', branch, '--title', title,
  ].map(quote);
  if (empty) return `${words.join(' ')} --description ''`;
  return `${words.join(' ')} --description "$(cat ${quote(bodyPath)})"`;
}

function createGithubPullRequest(deps, config, branch, title, body, repoArgs) {
  // The checked text goes through a new file: the original may have changed
  // since, and a long body does not fit on a Windows command line.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 't2pr-body-'));
  try {
    const file = path.join(folder, 'body.md');
    fs.writeFileSync(file, body); // empty in "empty" mode
    const result = deps.exec(
      'gh',
      [
        'pr', 'create', '--draft', '--base', config.defaultBranch, '--head', branch,
        '--title', title, '--body-file', file, ...repoArgs,
      ],
      { cwd: deps.cwd },
    );
    if (result.code !== 0) {
      throw new Stop(12, `gh pr create failed: ${oneLine(result.stderr) || `exit code ${result.code}`}`);
    }
    const urls = result.stdout.match(/https?:\/\/\S+\/pull\/\d+/g);
    if (!urls) throw new Stop(12, 'gh pr create printed no pull request address');
    return urls[urls.length - 1];
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

function gitlabOptions(config, title, body) {
  const options = [
    'merge_request.create',
    'merge_request.draft',
    `merge_request.target=${config.defaultBranch}`,
    `merge_request.title=${title}`,
  ];
  // Open question in the design: whether GitLab accepts an empty description.
  // Leaving it out until that is tested on a real server.
  if (body !== '') options.push(`merge_request.description=${body.replace(/\n/g, '\\n')}`);
  return options;
}

// Only the server's own lines, and only a numbered request: GitLab also prints
// a ".../merge_requests/new?..." link when it did not create one.
function mergeRequestUrl(stderr) {
  for (const line of stderr.split(/[\r\n]+/)) {
    const match = /^remote:.*?(https?:\/\/\S+\/merge_requests\/\d+)(?![^\s])/.exec(line);
    if (match) return match[1];
  }
  return null;
}

function publish(argv, deps, state) {
  const args = parseArgs(argv);
  const key = normalizeIssueKey(args.key);
  const { title } = args;
  if (title.trim() === '') throw new Stop(10, 'the title is empty');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(title)) throw new Stop(10, 'the title must be one line of text');
  if (state.token === '') throw new Stop(2, 'T2PR_JIRA_TOKEN is missing');
  const fullBody = readBody(deps, args.bodyFile);

  const config = loadConfig(deps);
  // From here on, "body" is only what is sent to the host.
  const body = config.prBody === 'full' ? fullBody : '';
  assertKeyInProject(key, config.projectKey);
  assertOriginMatches(deps, config.gitRemote);

  const record = loadRecord(deps, key);
  if (record === null) throw new Stop(10, `${key} has no record (run.json): nothing is pushed without one`);
  assertRunId(record, args.run);
  if (record.published) throw new Stop(10, 'the record is already marked as published');
  const finished = finishedCount(record);
  if (finished !== record.parts.length) {
    throw new Stop(10, `only ${finished} of ${record.parts.length} parts are finished`);
  }

  const branch = `t2pr/${key}`;
  const ref = `refs/heads/${branch}`;
  const commits = commitsToPush(deps, ref, config.defaultBranch, record);
  const total = commits.length;

  // The title and the body are searched once; each commit on its own, because a
  // file added in one part and removed in a later one is still in the history.
  const textPlaces = [];
  if (holds(title, state.token)) textPlaces.push('the title');
  if (holds(body, state.token)) textPlaces.push('the body');
  const reasons = textPlaces.map((place) => `the Jira token appears in ${place}`);
  commits.forEach((commit, index) => {
    const name = total === 1 ? 'the commit' : `commit ${commit.head.slice(0, 12)} (part ${index + 1})`;
    const files = changedFiles(deps, commit);
    if (files.length === 0) {
      reasons.push(`${name} changes no files`);
      return;
    }
    for (const file of findProtectedPaths(files.map((each) => each.path), config.extraProtectedPaths)) {
      reasons.push(`${name} touches a protected file: ${file}`);
    }
    for (const place of findToken(deps, state.token, commit.head, files)) {
      reasons.push(`the Jira token appears in ${place} of ${name}`);
    }
  });
  if (reasons.length > 0) throw new Stop(10, ...reasons);

  if (total === 1) {
    if (commitSubject(deps, commits[0].head) !== title) {
      throw new Stop(10, 'the commit subject differs from the title');
    }
  } else {
    if (!title.includes(key)) throw new Stop(10, `the title does not contain ${key}`);
    commits.forEach((commit, index) => {
      const reason = subjectFits(commitSubject(deps, commit.head), key, index + 1, total);
      if (reason) throw new Stop(10, `commit ${commit.head.slice(0, 12)} (part ${index + 1}): ${reason}`);
    });
  }

  const github = config.gitHost === 'github';
  const repo = github ? githubRepo(config.gitRemote) : null;
  const repoArgs = repo ? ['--repo', repo] : [];
  if (github) {
    assertNoPullRequest(deps, branch, repoArgs);
  } else if (/^[ \t]*\/[a-z_]+([ \t]|$)/m.test(body)) {
    // GitLab runs such lines in a description, including /merge and /approve.
    throw new Stop(10, 'a line of the body starts with a GitLab quick action such as /merge');
  }

  // Set before the push, so that any later failure reports how to finish.
  state.recovery = {
    branch,
    command: recoveryCommand(config, branch, title, path.resolve(deps.cwd, args.bodyFile), repoArgs),
  };
  const pushed = push(deps, ref, commits[total - 1].head, github ? [] : gitlabOptions(config, title, body));
  state.pushed = true;
  // Before the PR, so that a failed PR leaves the record marked as published.
  record.published = true;
  try {
    saveRecord(deps, key, record);
  } catch (error) {
    deps.stderr(`publish: warning: the branch was pushed, but the record could not be marked as published: ${oneLine(error.message)}\n`);
  }

  if (github) return createGithubPullRequest(deps, config, branch, title, body, repoArgs);
  const url = mergeRequestUrl(pushed.stderr);
  if (url === null) {
    throw new Stop(12, `${branch} was pushed, but the server printed no merge request address`);
  }
  return url;
}

async function run(argv, deps) {
  const state = { token: String(deps.env.T2PR_JIRA_TOKEN || '').trim(), recovery: null, pushed: false };
  const hide = (text) => (state.token ? String(text).split(state.token).join('***') : String(text));
  try {
    const url = publish(argv, deps, state);
    deps.stdout(`${JSON.stringify({ url })}\n`);
    return 0;
  } catch (error) {
    let exitCode;
    let reasons;
    if (error instanceof Stop) {
      ({ exitCode, reasons } = error);
    } else if (error instanceof T2prError) {
      exitCode = EXIT_FOR_CODE[error.code] || 11;
      reasons = error.failures;
    } else {
      exitCode = 11;
      reasons = [`unexpected error: ${oneLine(error && error.message)}`];
    }
    if (state.pushed) exitCode = 12;
    for (const reason of reasons) deps.stderr(`publish: ${hide(oneLine(reason))}\n`);
    if (exitCode === 12) deps.stdout(`${JSON.stringify(state.recovery)}\n`);
    return exitCode;
  }
}

module.exports = { run };

if (require.main === module) {
  run(process.argv.slice(2), realDeps()).then((code) => {
    process.exitCode = code;
  });
}
