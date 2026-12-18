'use strict';

/*
 * Saves a copy of a ticket's unfinished work under a hidden git reference, then
 * removes it from the ticket's worktree. Spec:
 * docs/designs/t2pr-start-interactive.md, "Discarding unfinished work".
 *
 *   node scripts/discard-work.js --key <KEY> --run <id> --to part|base
 *
 * Run it from the main checkout. It works only in ROOT/.t2pr/worktrees/KEY, on
 * the branch t2pr/KEY. --to part returns to the last finished commit, or to the
 * base commit when no part is finished, and keeps run.json. --to base returns to
 * the base commit and deletes run.json, body.md and pr-body.md.
 *
 * Everything that git does not ignore, including new files and finished
 * commits, is first saved as refs/t2pr/saved/KEY/<time>. Ignored files stay.
 *
 * stdout: exit 0 { saved, restore, remove }: the reference, a command that
 *         makes a branch from it, and a command that deletes it.
 * stderr: reasons, one per line.
 * Exit codes: 0 done; 2 bad arguments or settings; 9 the run id is not the
 * current one; 10 refused, the record is missing or damaged, or the worktree is
 * not the ticket's own: nothing discarded; 11 a git command failed or the
 * worktree is not clean afterwards, with the failed command, the current head
 * and the saved reference, if any.
 */

const {
  realDeps,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  worktreePath,
  runGit,
  oneLine,
} = require('./lib/config');
const {
  loadRecord,
  removeRunFiles,
  branchRef,
  branchCommits,
  compareWithGit,
  finishedCount,
  assertRunId,
  assertOwnWorktree,
} = require('./lib/run-record');

const USAGE = 'usage: discard-work.js --key <KEY> --run <id> --to part|base';

class Stop extends Error {
  constructor(exitCode, ...reasons) {
    super(reasons.join('; '));
    this.exitCode = exitCode;
    this.reasons = reasons;
  }
}

function parseArgs(argv) {
  const names = { '--key': 'key', '--run': 'run', '--to': 'to' };
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = Object.prototype.hasOwnProperty.call(names, argv[i]) ? names[argv[i]] : null;
    if (!name || name in args || i + 1 >= argv.length) throw new Stop(2, USAGE);
    args[name] = argv[i + 1];
  }
  if (Object.keys(args).length !== 3 || !['part', 'base'].includes(args.to)) throw new Stop(2, USAGE);
  return args;
}

// The UTC time without ":" or ".", which git does not allow in a reference name.
const stamp = (date) => date.toISOString().replace(/[-:.]/g, '');

function discard(argv, deps, state) {
  const args = parseArgs(argv);
  const key = normalizeIssueKey(args.key);
  const config = loadConfig(deps, { fetch: false });
  assertKeyInProject(key, config.projectKey);
  const folder = worktreePath(deps, key);
  const ref = branchRef(key);

  // Every check comes before anything changes.
  let record;
  try {
    record = loadRecord(deps, key);
  } catch (error) {
    if (error instanceof T2prError && error.code === 'record-invalid') throw new Stop(10, error.message);
    throw error;
  }
  if (record === null) throw new Stop(10, `${key} has no record: there is nothing to discard`);
  assertRunId(record, args.run);
  if (record.published) throw new Stop(10, 'the record is marked as published');
  assertOwnWorktree(deps, key);

  const git = (gitArgs, options = {}) => {
    const result = runGit(deps, gitArgs, { noReplace: true, cwd: folder, ...options });
    if (result.code !== 0) {
      const detail = oneLine(result.stderr) || `exit code ${result.code}`;
      throw new Stop(11, `git ${gitArgs.filter((a) => a !== '-c' && !a.startsWith('user.')).join(' ')} failed: ${detail}`);
    }
    return result.stdout;
  };

  const current = runGit(deps, ['symbolic-ref', '--quiet', 'HEAD'], { cwd: folder });
  if (current.code !== 0 || current.stdout.trim() !== ref) throw new Stop(10, `the worktree is not on the branch t2pr/${key}`);
  const remote = git(['ls-remote', 'origin', ref])
    .split('\n')
    .some((line) => line.replace(/\r$/, '').split('\t')[1] === ref);
  if (remote) throw new Stop(10, `the branch t2pr/${key} is on origin: nothing is discarded`);
  const compared = compareWithGit(record, branchCommits(deps, key, record.base));
  if (compared === 'mismatch') throw new Stop(10, 'the commits on the branch differ from the record');

  // Step 2: the copy. A failure here stops before anything is discarded.
  const name = `refs/t2pr/saved/${key}/${stamp(new Date())}`;
  git(['add', '-A']);
  const tree = git(['write-tree']).trim();
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const copy = git([
    '-c', 'user.name=t2pr', '-c', 'user.email=t2pr@localhost',
    'commit-tree', '--no-gpg-sign', tree, '-p', head, '-m', `t2pr: unfinished work of ${key}`,
  ]).trim();
  // An empty old value: the reference is created, never replaced.
  git(['update-ref', name, copy, '']);
  state.saved = name;

  // Step 3: the reset. For base, the record goes first, so that a crash cannot
  // leave a record whose commits are gone.
  const finished = finishedCount(record);
  const target = args.to === 'part' && finished > 0 ? record.parts[finished - 1].commit : record.base;
  if (args.to === 'base') {
    try {
      removeRunFiles(deps, key, ['run.json']);
    } catch (error) {
      throw new Stop(11, oneLine(error.message));
    }
  }
  git(['reset', '--hard', '--quiet', target]);

  // Step 4: nothing may be left.
  const left = git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter(Boolean);
  if (left.length > 0) throw new Stop(11, 'the worktree is not clean after the reset', ...left.map((line) => `left: ${line}`));

  if (args.to === 'base') {
    try {
      removeRunFiles(deps, key, ['body.md', 'pr-body.md']);
    } catch (error) {
      throw new Stop(11, oneLine(error.message));
    }
  }
  const branchName = `t2pr-saved/${key}-${name.slice(name.lastIndexOf('/') + 1)}`;
  return { saved: name, restore: `git branch ${branchName} ${name}`, remove: `git update-ref -d ${name}` };
}

const EXIT_FOR_CODE = { 'run-superseded': 9, 'worktree-invalid': 10, 'record-invalid': 10, 'git-failed': 11 };

function run(argv, deps) {
  const state = { saved: null };
  const token = String(deps.env.T2PR_JIRA_TOKEN || '').trim();
  const hide = (text) => (token ? String(text).split(token).join('***') : String(text));
  try {
    deps.stdout(`${JSON.stringify(discard(argv, deps, state))}\n`);
    return 0;
  } catch (error) {
    let exitCode;
    let reasons;
    if (error instanceof Stop) {
      ({ exitCode, reasons } = error);
    } else if (error instanceof T2prError) {
      exitCode = EXIT_FOR_CODE[error.code] || 2;
      reasons = error.failures;
    } else {
      exitCode = 11;
      reasons = [`unexpected error: ${oneLine(error && error.message)}`];
    }
    if (exitCode === 11) {
      const head = runGit(deps, ['rev-parse', 'HEAD'], { cwd: worktreePathSafe(deps, argv) });
      if (head.code === 0) reasons.push(`the current head is ${head.stdout.trim()}`);
      if (state.saved) reasons.push(`the work was saved as ${state.saved}`);
    }
    for (const reason of reasons) deps.stderr(`${hide(oneLine(reason))}\n`);
    return exitCode;
  }
}

// The worktree for the report of a failure, or the working directory.
function worktreePathSafe(deps, argv) {
  try {
    return worktreePath(deps, normalizeIssueKey(parseArgs(argv).key));
  } catch {
    return deps.cwd;
  }
}

module.exports = { run };

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), realDeps());
}
