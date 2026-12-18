'use strict';

/*
 * Saves the answers and the progress of a ticket, and tells a rerun what it
 * found. Spec: docs/designs/t2pr-start-interactive.md, "The record".
 *
 *   node scripts/run-state.js <command> --key <KEY> [--run <id>] [--input <file>] [--ticket-hash <hash>]
 *
 * Run it from the main checkout. It runs git in the ticket's worktree itself,
 * and never fetches or reads Jira. --input names a file with one JSON object.
 *
 *   command        needs                      prints
 *   show           --ticket-hash              { situation, worktree, record, answers,
 *                                                commits, changes, commitsBehind, ticketChanged }
 *   answer         --input { answers }        {}
 *   clear          -                          {}
 *   start          --input { kind, ticketHash, parts }   { runId }
 *   revise         --run --input { ticketHash, parts }   {}
 *   baseline       --run --input { failing }  {}
 *   attempt        --run --input { summary }  { used, left }
 *   stop           --run --input { note, startOverOnly? }  {}
 *   continue       -                          { runId }
 *   part-done      --run                      {}
 *   check-subject  --run --input { subject }  {}
 *
 * situation is one of on-host, published, new, empty, no-record, mismatch,
 * one-extra, start-over-only, all-finished, some-finished, none-finished.
 * stderr: reasons for a refusal, one per line.
 *
 * Exit codes: 0 success; 2 bad arguments, settings or input file; 7 a saved
 * file cannot be read; 9 the run id is not the current one; 10 refused by a
 * rule, a missing record or a worktree that is not the ticket's own, nothing
 * changed; 11 a git command failed or a file could not be written.
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  realDeps,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  countFiles,
  worktreePath,
  runGit,
  gitError,
  oneLine,
  stripBom,
} = require('./lib/config');
const { loadState, countedRounds, comparable } = require('./lib/questions');
const {
  LIMITS,
  loadRecord,
  loadAnswers,
  saveRecord,
  saveAnswers,
  removeRunFiles,
  branchRef,
  branchExists,
  branchCommits,
  compareWithGit,
  finishedCount,
  subjectFits,
  assertRunId,
  assertOwnWorktree,
  newRunId,
} = require('./lib/run-record');

const USAGE =
  'usage: run-state.js <show|answer|clear|start|revise|baseline|attempt|stop|continue|part-done|check-subject> --key <KEY> [--run <id>] [--input <file>] [--ticket-hash <hash>]';
const MAX_INPUT_BYTES = 256 * 1024;

// What each command needs, besides --key.
const COMMANDS = {
  show: ['ticketHash'],
  answer: ['input'],
  clear: [],
  start: ['input'],
  revise: ['run', 'input'],
  baseline: ['run', 'input'],
  attempt: ['run', 'input'],
  stop: ['run', 'input'],
  continue: [],
  'part-done': ['run'],
  'check-subject': ['run', 'input'],
};

const REFUSED_TO_CONTINUE = ['on-host', 'published', 'new', 'empty', 'no-record', 'mismatch'];

class Stop extends Error {
  constructor(exitCode, ...reasons) {
    super(reasons.join('; '));
    this.exitCode = exitCode;
    this.reasons = reasons;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTextList = (value) => Array.isArray(value) && value.every(isText);

// ---------------------------------------------------------------- arguments

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, command || '')) throw new Stop(2, USAGE);
  const names = { '--key': 'key', '--run': 'run', '--input': 'input', '--ticket-hash': 'ticketHash' };
  const args = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = Object.prototype.hasOwnProperty.call(names, rest[i]) ? names[rest[i]] : null;
    if (!name || name in args || i + 1 >= rest.length) throw new Stop(2, USAGE);
    args[name] = rest[i + 1];
  }
  const wanted = ['key', ...COMMANDS[command]];
  const given = Object.keys(args);
  if (wanted.some((name) => !(name in args)) || given.some((name) => !wanted.includes(name))) {
    throw new Stop(2, `${command} needs ${wanted.map((name) => `--${name.replace('ticketHash', 'ticket-hash')}`).join(', ')} and nothing else`);
  }
  return { command, ...args };
}

function readInput(deps, file) {
  const fsx = deps.fs || fs;
  const full = path.resolve(deps.cwd, file);
  let bytes;
  try {
    if (fsx.statSync(full).size <= MAX_INPUT_BYTES) bytes = fsx.readFileSync(full);
  } catch (error) {
    throw new Stop(2, `cannot read the input file: ${error.code || oneLine(error.message)}`);
  }
  if (!bytes) throw new Stop(2, `the input file is larger than ${MAX_INPUT_BYTES} bytes`);
  let value;
  try {
    value = JSON.parse(stripBom(bytes.toString('utf8')));
  } catch {
    throw new Stop(2, 'the input file is not valid JSON');
  }
  if (!isObject(value)) throw new Stop(2, 'the input file must hold one JSON object');
  return value;
}

// True when any text in the value contains the token.
function holdsToken(value, token) {
  if (!token) return false;
  if (typeof value === 'string') return value.includes(token);
  if (Array.isArray(value)) return value.some((each) => holdsToken(each, token));
  if (isObject(value)) return Object.values(value).some((each) => holdsToken(each, token));
  return false;
}

// ---------------------------------------------------------------- git

function git(deps, args, options = {}) {
  const result = runGit(deps, args, { noReplace: true, ...options });
  if (result.code !== 0) throw gitError(args, result);
  return result.stdout;
}

function onHost(deps, key) {
  const ref = branchRef(key);
  return git(deps, ['ls-remote', 'origin', ref])
    .split('\n')
    .some((line) => line.replace(/\r$/, '').split('\t')[1] === ref);
}

const changesIn = (deps, folder) =>
  git(deps, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { cwd: folder })
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter(Boolean);

// ---------------------------------------------------------------- parts

function partsProblems(kind, parts, config, finishedParts = []) {
  if (!Array.isArray(parts) || parts.length === 0) return ['"parts" must be a list with at least one part'];
  const problems = [];
  const total = finishedParts.length + parts.length;
  if (kind === 'bug' && total !== 1) problems.push('a bug has exactly one part');
  if (total > LIMITS.parts) problems.push(`${total} parts are too many: the limit is ${LIMITS.parts}`);
  const seen = new Map(finishedParts.flatMap((part, i) => part.criteria.map((c) => [comparable(c), i + 1])));
  parts.forEach((part, index) => {
    const number = finishedParts.length + index + 1;
    const where = `part ${number}`;
    if (!isObject(part)) {
      problems.push(`${where} must be an object`);
      return;
    }
    const known = ['name', 'criteria', 'files', 'newTestFiles', 'noFailingTestReason'];
    for (const name of Object.keys(part)) {
      if (!known.includes(name)) problems.push(`${where}: unknown field "${name}"`);
    }
    if (!isText(part.name)) problems.push(`${where}: "name" must be text`);
    for (const name of ['criteria', 'files', 'newTestFiles']) {
      if (!isTextList(part[name])) problems.push(`${where}: "${name}" must be a list of text`);
    }
    if (part.noFailingTestReason !== undefined && part.noFailingTestReason !== null && !isText(part.noFailingTestReason)) {
      problems.push(`${where}: "noFailingTestReason" must be text or null`);
    }
    if (!isTextList(part.criteria) || !isTextList(part.files) || !isTextList(part.newTestFiles)) return;
    if (kind === 'bug') {
      if (part.criteria.length + part.files.length + part.newTestFiles.length > 0) {
        problems.push(`${where}: a bug has empty lists of criteria, files and new test files`);
      }
      return;
    }
    if (part.criteria.length === 0) problems.push(`${where}: a feature part needs at least one criterion`);
    if (part.files.length === 0) problems.push(`${where}: a feature part needs at least one file`);
    if (part.criteria.length > LIMITS.criteria) {
      problems.push(`${where} has ${part.criteria.length} criteria: the limit is ${LIMITS.criteria}`);
    }
    const { countedFiles } = countFiles(part, config.translationPaths);
    if (countedFiles.length > LIMITS.countedFiles) {
      problems.push(`${where} has ${countedFiles.length} counted files: the limit is ${LIMITS.countedFiles}`);
    }
    for (const criterion of part.criteria) {
      const normal = comparable(criterion);
      if (seen.has(normal)) problems.push(`${where}: a criterion is also in part ${seen.get(normal)}`);
      else seen.set(normal, number);
    }
  });
  return problems;
}

const newPart = (part, attempts = []) => ({
  name: part.name,
  criteria: [...part.criteria],
  files: [...part.files],
  newTestFiles: [...part.newTestFiles],
  noFailingTestReason: part.noFailingTestReason === undefined ? null : part.noFailingTestReason,
  commit: null,
  subject: null,
  attempts,
});

// ---------------------------------------------------------------- situation

/*
 * Goes down the table in "Rerunning a ticket": the host first, then whether the
 * local branch and the worktree exist, and only then the record.
 */
function survey(deps, key, config) {
  const folder = worktreePath(deps, key);
  const result = {
    situation: null,
    worktree: fs.existsSync(folder) ? 'present' : 'missing',
    record: null,
    commits: [],
    changes: [],
    full: null,
  };
  if (onHost(deps, key)) return { ...result, situation: 'on-host' };
  const branch = branchExists(deps, key);
  if (!branch && result.worktree === 'missing') return { ...result, situation: 'new' };
  if (result.worktree === 'present') {
    try {
      assertOwnWorktree(deps, key);
    } catch (error) {
      if (error instanceof T2prError && error.code === 'worktree-invalid') {
        return { ...result, worktree: 'invalid', problem: error };
      }
      throw error;
    }
    result.changes = changesIn(deps, folder);
  }
  const record = loadRecord(deps, key);
  result.full = record;
  if (branch) {
    result.commits = branchCommits(deps, key, record ? record.base : `refs/remotes/origin/${config.defaultBranch}`);
  }
  if (record === null) {
    result.situation = result.commits.length === 0 && result.changes.length === 0 ? 'empty' : 'no-record';
    return result;
  }
  result.record = record;
  if (record.published) return { ...result, situation: 'published' };
  const compared = compareWithGit(record, result.commits);
  if (compared === 'mismatch' || (compared === 'one-extra' && result.changes.length > 0)) {
    return { ...result, situation: 'mismatch' };
  }
  if (compared === 'one-extra') return { ...result, situation: 'one-extra' };
  if (record.startOverOnly) return { ...result, situation: 'start-over-only' };
  const finished = finishedCount(record);
  if (finished === record.parts.length) return { ...result, situation: 'all-finished' };
  return { ...result, situation: finished > 0 ? 'some-finished' : 'none-finished' };
}

// ---------------------------------------------------------------- commands

function requireRecord(deps, key, runId) {
  const record = loadRecord(deps, key);
  if (record === null) throw new Stop(10, `${key} has no record: there is nothing to act on`);
  assertRunId(record, runId);
  if (record.published) throw new Stop(10, 'the record is marked as published');
  return record;
}

const firstUnfinished = (record) => record.parts.find((part) => part.commit === null) || null;
const activeAttempts = (part) => part.attempts.filter((attempt) => attempt.active).length;

const handlers = {
  show(ctx) {
    const { deps, key, config, args } = ctx;
    const answers = loadAnswers(deps, key);
    const found = survey(deps, key, config);
    const record = found.record;
    let commitsBehind = null;
    if (record) {
      const count = git(deps, ['rev-list', '--count', `${record.base}..refs/remotes/origin/${config.defaultBranch}`]);
      commitsBehind = Number(count.trim());
    }
    let shown = null;
    if (record) {
      const { runId, ...rest } = record;
      shown = rest;
    }
    const output = {
      situation: found.situation,
      worktree: found.worktree,
      record: shown,
      answers,
      commits: found.commits,
      changes: found.changes,
      commitsBehind,
      ticketChanged: record ? record.ticketHash !== args.ticketHash : null,
    };
    if (found.worktree === 'invalid') {
      ctx.print(output);
      throw new Stop(10, found.problem.message);
    }
    return output;
  },

  answer(ctx) {
    const { deps, key, input } = ctx;
    if (!Array.isArray(input.answers) || input.answers.length === 0) {
      throw new Stop(2, '"answers" must be a list with at least one entry');
    }
    const state = loadState(deps, key);
    const posted = countedRounds(state).flatMap((round) => round.questions);
    const problems = [];
    input.answers.forEach((entry, index) => {
      const where = `answer ${index + 1}`;
      if (!isObject(entry)) {
        problems.push(`${where} must be an object`);
        return;
      }
      if (!isText(entry.question)) problems.push(`${where}: the question is empty`);
      if (!isText(entry.answer)) problems.push(`${where}: the answer is empty`);
      const number = entry.postedNumber === undefined ? null : entry.postedNumber;
      if (number !== null) {
        const match = posted.find((q) => q.number === number);
        if (!Number.isSafeInteger(number) || !match) {
          problems.push(`${where}: question number ${JSON.stringify(number)} is not in a counted round`);
        } else if (isText(entry.question) && comparable(match.text) !== comparable(entry.question)) {
          problems.push(`${where}: question number ${number} was posted with another text`);
        }
      }
    });
    if (problems.length > 0) throw new Stop(10, ...problems);

    const saved = loadAnswers(deps, key) || { version: 1, answers: [] };
    const time = new Date().toISOString();
    for (const entry of input.answers) {
      const same = (other) => comparable(other.question) === comparable(entry.question);
      saved.answers = saved.answers.filter((other) => !same(other));
      saved.answers.push({
        question: entry.question.trim(),
        answer: entry.answer.trim(),
        postedNumber: entry.postedNumber === undefined ? null : entry.postedNumber,
        time,
      });
    }
    ctx.write(() => saveAnswers(deps, key, saved));
    return {};
  },

  clear(ctx) {
    const { deps, key } = ctx;
    if (branchExists(deps, key) || fs.existsSync(worktreePath(deps, key))) {
      throw new Stop(10, `the branch t2pr/${key} or its worktree still exists: remove them first`);
    }
    ctx.write(() => removeRunFiles(deps, key, ['run.json', 'body.md', 'pr-body.md']));
    return {};
  },

  start(ctx) {
    const { deps, key, config, input } = ctx;
    if (input.kind !== 'bug' && input.kind !== 'feature') throw new Stop(2, '"kind" must be "bug" or "feature"');
    if (!isText(input.ticketHash)) throw new Stop(2, '"ticketHash" must be text');
    const problems = partsProblems(input.kind, input.parts, config);
    if (problems.length > 0) throw new Stop(10, ...problems);
    if (!branchExists(deps, key)) throw new Stop(10, `the branch t2pr/${key} does not exist: create the worktree first`);
    const base = git(deps, ['rev-parse', '--verify', `${branchRef(key)}^{commit}`]).trim();
    const ahead = Number(git(deps, ['rev-list', '--count', `refs/remotes/origin/${config.defaultBranch}..${base}`]).trim());
    if (ahead > 0) throw new Stop(10, `the branch t2pr/${key} already has commits: a new record needs a branch without any`);
    const runId = newRunId();
    const record = {
      version: 1,
      key,
      kind: input.kind,
      runId,
      ticketHash: input.ticketHash,
      base,
      lastActivity: '',
      stopNote: null,
      startOverOnly: false,
      baseline: null,
      published: false,
      parts: input.parts.map((part) => newPart(part)),
    };
    // A new record replaces an old or damaged one, and the body of the old run.
    ctx.write(() => {
      removeRunFiles(deps, key, ['body.md', 'pr-body.md']);
      saveRecord(deps, key, record);
    });
    return { runId };
  },

  revise(ctx) {
    const { deps, key, config, input } = ctx;
    const record = requireRecord(deps, key, ctx.args.run);
    if (!isText(input.ticketHash)) throw new Stop(2, '"ticketHash" must be text');
    const finished = record.parts.slice(0, finishedCount(record));
    if (finished.length === record.parts.length) throw new Stop(10, 'every part is finished: there is nothing to revise');
    const problems = partsProblems(record.kind, input.parts, config, finished);
    if (problems.length > 0) throw new Stop(10, ...problems);
    const kept = firstUnfinished(record).attempts;
    record.parts = [...finished, ...input.parts.map((part, index) => newPart(part, index === 0 ? kept : []))];
    record.ticketHash = input.ticketHash;
    ctx.write(() => saveRecord(deps, key, record));
    return {};
  },

  baseline(ctx) {
    const { deps, key, input } = ctx;
    const record = requireRecord(deps, key, ctx.args.run);
    if (!Array.isArray(input.failing) || !input.failing.every((name) => typeof name === 'string')) {
      throw new Stop(2, '"failing" must be a list of test names');
    }
    if (record.baseline !== null) throw new Stop(10, 'a baseline is already saved and is never replaced');
    record.baseline = [...input.failing];
    ctx.write(() => saveRecord(deps, key, record));
    return {};
  },

  attempt(ctx) {
    const { deps, key, input } = ctx;
    const record = requireRecord(deps, key, ctx.args.run);
    if (!isText(input.summary)) throw new Stop(2, '"summary" must be text');
    const part = firstUnfinished(record);
    if (part === null) throw new Stop(10, 'every part is finished');
    if (activeAttempts(part) >= LIMITS.attempts) {
      throw new Stop(10, `all ${LIMITS.attempts} attempts at this part are used: the run must stop`);
    }
    part.attempts.push({ time: new Date().toISOString(), summary: input.summary.trim(), active: true });
    ctx.write(() => saveRecord(deps, key, record));
    const used = activeAttempts(part);
    return { used, left: LIMITS.attempts - used };
  },

  stop(ctx) {
    const { deps, key, input } = ctx;
    const record = requireRecord(deps, key, ctx.args.run);
    if (!isText(input.note)) throw new Stop(2, '"note" must be text');
    if (input.startOverOnly !== undefined && typeof input.startOverOnly !== 'boolean') {
      throw new Stop(2, '"startOverOnly" must be true or false');
    }
    record.stopNote = input.note.trim();
    if (input.startOverOnly === true) record.startOverOnly = true;
    ctx.write(() => saveRecord(deps, key, record));
    return {};
  },

  continue(ctx) {
    const { deps, key, config } = ctx;
    const found = survey(deps, key, config);
    if (found.worktree === 'invalid') throw new Stop(10, found.problem.message);
    if (REFUSED_TO_CONTINUE.includes(found.situation)) {
      throw new Stop(10, `cannot continue: the situation is ${found.situation}`);
    }
    const record = found.full;
    record.runId = newRunId();
    record.stopNote = null;
    const part = firstUnfinished(record);
    if (part !== null) {
      for (const attempt of part.attempts) attempt.active = false;
    }
    ctx.write(() => saveRecord(deps, key, record));
    return { runId: record.runId };
  },

  'part-done'(ctx) {
    const { deps, key } = ctx;
    assertOwnWorktree(deps, key);
    const record = requireRecord(deps, key, ctx.args.run);
    const finished = finishedCount(record);
    if (finished === record.parts.length) throw new Stop(10, 'every part is already finished');
    const commits = branchCommits(deps, key, record.base);
    const compared = compareWithGit(record, commits);
    if (compared === 'match') throw new Stop(10, 'there is no new commit after the last finished part');
    if (compared === 'mismatch') {
      const extra = commits[finished];
      const reason =
        commits.length === finished + 1 && extra && extra.parents.length === 1
          ? subjectFits(extra.subject, key, finished + 1, record.parts.length)
          : null;
      throw new Stop(
        10,
        reason
          ? `the new commit does not fit part ${finished + 1}: ${reason}`
          : `the commits on the branch differ from the record: expected exactly one new ordinary commit after part ${finished}`,
      );
    }
    const changes = changesIn(deps, worktreePath(deps, key));
    if (changes.length > 0) throw new Stop(10, 'the worktree has uncommitted changes');
    const commit = commits[finished];
    record.parts[finished].commit = commit.id;
    record.parts[finished].subject = commit.subject;
    ctx.write(() => saveRecord(deps, key, record));
    return {};
  },

  'check-subject'(ctx) {
    const { deps, key, input } = ctx;
    const record = requireRecord(deps, key, ctx.args.run);
    if (typeof input.subject !== 'string') throw new Stop(2, '"subject" must be text');
    const finished = finishedCount(record);
    if (finished === record.parts.length) throw new Stop(10, 'every part is already finished');
    const reason = subjectFits(input.subject, key, finished + 1, record.parts.length);
    if (reason) throw new Stop(10, reason);
    return {};
  },
};

// ---------------------------------------------------------------- run

const EXIT_FOR_CODE = {
  'record-invalid': 7,
  'state-invalid': 7,
  'run-superseded': 9,
  'worktree-invalid': 10,
  'git-failed': 11,
};

function run(argv, deps) {
  const token = String(deps.env.T2PR_JIRA_TOKEN || '').trim();
  const hide = (text) => (token ? String(text).split(token).join('***') : String(text));
  const print = (value) => deps.stdout(`${JSON.stringify(value)}\n`);
  try {
    const args = parseArgs(argv);
    const key = normalizeIssueKey(args.key);
    const config = loadConfig(deps, { fetch: false });
    assertKeyInProject(key, config.projectKey);
    const input = args.input === undefined ? null : readInput(deps, args.input);
    if (input && holdsToken(input, token)) throw new Stop(10, 'the input contains the Jira token');
    const write = (action) => {
      try {
        action();
      } catch (error) {
        if (error instanceof T2prError) throw error;
        throw new Stop(11, oneLine(error.message));
      }
    };
    print(handlers[args.command]({ deps, key, config, args, input, print, write }));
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
    for (const reason of reasons) deps.stderr(`${hide(oneLine(reason))}\n`);
    return exitCode;
  }
}

module.exports = { run };

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), realDeps());
}
