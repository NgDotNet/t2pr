'use strict';

/*
 * The record of a ticket's runs (run.json) and the answers given in the
 * session (answers.json), both in the run folder ROOT/.t2pr/runs/KEY/. Shared
 * by run-state.js, discard-work.js and publish.js, so that all three load the
 * record, check the run id and compare the record with git in the same way.
 * Spec: docs/designs/t2pr-start-interactive.md, "Shared formats".
 *
 * Exports
 *
 *   LIMITS -> { parts: 4, countedFiles: 15, criteria: 8, attempts: 3 }
 *
 *   loadRecord(deps, key), loadAnswers(deps, key) -> content, or null when the
 *     file does not exist. Every field is checked. Throws T2prError
 *     'record-invalid', which names the file and the problem.
 *
 *   saveRecord(deps, key, record), saveAnswers(deps, key, answers) -> void
 *     Atomic writes. saveRecord sets lastActivity. Throws a plain Error, which
 *     names the file, when the write fails.
 *
 *   removeRunFiles(deps, key, names) -> void
 *     Deletes the named files of the run folder; a missing one is skipped.
 *
 *   branchRef(key) -> 'refs/heads/t2pr/KEY'
 *
 *   branchExists(deps, key) -> boolean
 *
 *   branchCommits(deps, key, base) -> [{ id, parents: [id], subject }]
 *     The commits after base on the ticket's branch, oldest first. Every git
 *     call here ignores replace refs.
 *
 *   compareWithGit(record, commits) -> 'match', 'one-extra' or 'mismatch'
 *     one-extra: every recorded commit matches, and exactly one more follows,
 *     with one parent and a subject that fits the next part.
 *
 *   finishedCount(record) -> the number of finished parts
 *
 *   subjectFits(subject, key, number, total) -> null when the form fits, or
 *     the reason. One line of at most 100 characters that contains the key;
 *     with total above 1 it ends with " (part <number>)", with one part it has
 *     no such ending.
 *
 *   assertRunId(record, id) -> void. Throws 'run-superseded'.
 *
 *   assertOwnWorktree(deps, key) -> void
 *     WT must be listed by `git worktree list` and be its own top level.
 *     Throws 'worktree-invalid'.
 *
 *   newRunId() -> random text
 *
 * Files are read and written through deps.fs when it is set (for tests).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  T2prError,
  runFile,
  worktreePath,
  runGit,
  gitError,
  canonical,
  oneLine,
  stripBom,
  writeAtomic,
} = require('./config');

const LIMITS = Object.freeze({ parts: 4, countedFiles: 15, criteria: 8, attempts: 3 });
const MAX_SUBJECT_LENGTH = 100;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTextList = (value) => Array.isArray(value) && value.every(isText);
const isCommitId = (value) => typeof value === 'string' && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const isNullOr = (test) => (value) => value === null || test(value);

// ---------------------------------------------------------------- formats

function partProblem(part, where) {
  if (!isObject(part)) return `${where} must be an object`;
  if (!isText(part.name)) return `${where}: "name" must be text`;
  for (const name of ['criteria', 'files', 'newTestFiles']) {
    if (!isTextList(part[name])) return `${where}: "${name}" must be a list of text`;
  }
  if (!isNullOr(isText)(part.noFailingTestReason)) return `${where}: "noFailingTestReason" must be text or null`;
  if (!isNullOr(isCommitId)(part.commit)) return `${where}: "commit" must be a commit id or null`;
  if (!isNullOr(isText)(part.subject)) return `${where}: "subject" must be text or null`;
  if ((part.commit === null) !== (part.subject === null)) return `${where}: "commit" and "subject" must both be set or both be null`;
  const isAttempt = (a) => isObject(a) && isText(a.time) && isText(a.summary) && typeof a.active === 'boolean';
  if (!Array.isArray(part.attempts) || !part.attempts.every(isAttempt)) {
    return `${where}: "attempts" must be a list of { time, summary, active }`;
  }
  return null;
}

function recordProblem(value, key) {
  if (!isObject(value)) return 'the file must hold one JSON object';
  if (value.version !== 1) return '"version" must be 1';
  if (value.key !== key) return `"key" must be ${key}`;
  if (value.kind !== 'bug' && value.kind !== 'feature') return '"kind" must be "bug" or "feature"';
  for (const name of ['runId', 'ticketHash', 'lastActivity']) {
    if (!isText(value[name])) return `"${name}" must be text`;
  }
  if (!isCommitId(value.base)) return '"base" must be a commit id';
  if (!isNullOr(isText)(value.stopNote)) return '"stopNote" must be text or null';
  for (const name of ['startOverOnly', 'published']) {
    if (typeof value[name] !== 'boolean') return `"${name}" must be true or false`;
  }
  if (!isNullOr((list) => Array.isArray(list) && list.every((name) => typeof name === 'string'))(value.baseline)) {
    return '"baseline" must be a list of test names or null';
  }
  const most = value.kind === 'bug' ? 1 : LIMITS.parts;
  if (!Array.isArray(value.parts) || value.parts.length === 0 || value.parts.length > most) {
    return `"parts" must be a list of 1 to ${most} parts`;
  }
  for (const [index, part] of value.parts.entries()) {
    const problem = partProblem(part, `part ${index + 1}`);
    if (problem) return problem;
  }
  const finished = finishedCount(value);
  if (value.parts.slice(finished).some((part) => part.commit !== null)) {
    return 'only the first parts can be finished, in order';
  }
  return null;
}

function answersProblem(value) {
  if (!isObject(value)) return 'the file must hold one JSON object';
  if (value.version !== 1) return '"version" must be 1';
  if (!Array.isArray(value.answers)) return '"answers" must be a list';
  for (const [index, entry] of value.answers.entries()) {
    const where = `answer ${index + 1}`;
    if (!isObject(entry)) return `${where} must be an object`;
    for (const name of ['question', 'answer', 'time']) {
      if (!isText(entry[name])) return `${where}: "${name}" must be text`;
    }
    if (!isNullOr((n) => Number.isSafeInteger(n) && n > 0)(entry.postedNumber)) {
      return `${where}: "postedNumber" must be a positive whole number or null`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- files

function readChecked(deps, file, problemOf) {
  const invalid = (problem) => new T2prError('record-invalid', `cannot use ${file}: ${problem}`);
  let text;
  try {
    text = (deps.fs || fs).readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalid(error.code || oneLine(error.message));
  }
  let value;
  try {
    value = JSON.parse(stripBom(text));
  } catch {
    throw invalid('not valid JSON');
  }
  const problem = problemOf(value);
  if (problem) throw invalid(problem);
  return value;
}

function writeChecked(deps, file, value) {
  const leftovers = [];
  try {
    writeAtomic(deps.fs || fs, file, `${JSON.stringify(value, null, 2)}\n`, path.dirname(file), leftovers);
  } catch (error) {
    const left = leftovers.map((tmp) => `; a temporary file was left behind: ${tmp}`).join('');
    throw new Error(`cannot write ${file}: ${oneLine(error.message)}${left}`);
  }
}

const loadRecord = (deps, key) => readChecked(deps, runFile(deps, key, 'run.json'), (value) => recordProblem(value, key));
const loadAnswers = (deps, key) => readChecked(deps, runFile(deps, key, 'answers.json'), answersProblem);

function saveRecord(deps, key, record) {
  record.lastActivity = new Date().toISOString();
  writeChecked(deps, runFile(deps, key, 'run.json'), record);
}

const saveAnswers = (deps, key, answers) => writeChecked(deps, runFile(deps, key, 'answers.json'), answers);

function removeRunFiles(deps, key, names) {
  for (const name of names) {
    const file = runFile(deps, key, name);
    try {
      (deps.fs || fs).unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`cannot delete ${file}: ${oneLine(error.message)}`);
    }
  }
}

// ---------------------------------------------------------------- git

const branchRef = (key) => `refs/heads/t2pr/${key}`;

function git(deps, args, options = {}) {
  const result = runGit(deps, args, { noReplace: true, ...options });
  if (result.code !== 0) throw gitError(args, result);
  return result.stdout;
}

function branchExists(deps, key) {
  const result = runGit(deps, ['rev-parse', '--verify', '--quiet', `${branchRef(key)}^{commit}`], { noReplace: true });
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw gitError(['rev-parse', '--verify', branchRef(key)], result);
}

function branchCommits(deps, key, base) {
  // %x1f between fields and %x1e after each commit: a subject has neither.
  const out = git(deps, [
    'log', '--reverse', '--topo-order', '--no-decorate', '--format=%H%x1f%P%x1f%s%x1e', `${base}..${branchRef(key)}`, '--',
  ]);
  return out
    .split('\x1e')
    .map((entry) => entry.replace(/^\r?\n/, ''))
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [id, parents, subject] = entry.split('\x1f');
      return { id, parents: parents.split(' ').filter(Boolean), subject };
    });
}

const finishedCount = (record) => record.parts.filter((part) => part.commit !== null).length;

function subjectFits(subject, key, number, total) {
  if (typeof subject !== 'string' || subject.trim() === '') return 'the subject is empty';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(subject)) return 'the subject must be one line';
  if (subject.length > MAX_SUBJECT_LENGTH) {
    return `the subject has ${subject.length} characters: the limit is ${MAX_SUBJECT_LENGTH}`;
  }
  if (!subject.includes(key)) return `the subject does not contain ${key}`;
  const ending = /\(part \d+\)$/.test(subject);
  if (total > 1 && !subject.endsWith(` (part ${number})`)) return `the subject must end with " (part ${number})"`;
  if (total === 1 && ending) return 'with one part, the subject must not end with a part number';
  return null;
}

function compareWithGit(record, commits) {
  const finished = finishedCount(record);
  if (commits.length < finished || commits.length > finished + 1) return 'mismatch';
  let parent = record.base;
  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    if (commit.parents.length !== 1 || commit.parents[0] !== parent) return 'mismatch';
    if (i < finished && commit.id !== record.parts[i].commit) return 'mismatch';
    parent = commit.id;
  }
  if (commits.length === finished) return 'match';
  if (finished >= record.parts.length) return 'mismatch';
  const extra = commits[finished];
  return subjectFits(extra.subject, record.key, finished + 1, record.parts.length) === null ? 'one-extra' : 'mismatch';
}

function assertRunId(record, id) {
  if (record.runId !== id) {
    throw new T2prError('run-superseded', 'another session took over this ticket: this run id is no longer current');
  }
}

function assertOwnWorktree(deps, key) {
  const folder = worktreePath(deps, key);
  const invalid = (why) =>
    new T2prError(
      'worktree-invalid',
      `${folder} is not the ticket's own worktree (${why}): run git worktree prune, or remove the folder`,
    );
  const same = (other) => {
    try {
      return canonical(other) === canonical(folder);
    } catch {
      return false;
    }
  };
  const listed = git(deps, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  if (!listed.some(same)) throw invalid('git does not list it');
  const top = runGit(deps, ['rev-parse', '--show-toplevel'], { cwd: folder });
  if (top.code !== 0 || !same(top.stdout.replace(/\r?\n$/, ''))) throw invalid('git in it works on another folder');
}

const newRunId = () => crypto.randomBytes(12).toString('hex');

module.exports = {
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
};
