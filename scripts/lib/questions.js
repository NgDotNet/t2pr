'use strict';

/*
 * The saved state of the questions asked on a ticket, and the rules for asking
 * more. Shared by jira-fetch.js, which reports the state, run-state.js, which
 * saves answers, and jira-questions.js, which enforces the rules and is the only
 * script that writes it. Specs: docs/designs/t2pr-start-features.md, "Saved
 * state", and docs/designs/t2pr-start-interactive.md.
 *
 * A state is { rounds: [{ state, time, ticketHash, commentId, questions }] }.
 * round.state is 'posting', 'posted', 'refused' or 'unknown', and
 * round.questions is a list of { number, text }. 'posting' is what an
 * interrupted run leaves, and means the same as 'unknown'. Every round that is
 * not 'refused' is a counted round. Below, state may be null: no rounds yet.
 *
 * Exports
 *
 *   MAX_ROUNDS
 *
 *   stateFile(deps, key) -> ROOT/.t2pr/runs/KEY/questions.json
 *
 *   comparable(text) -> text trimmed, lower-cased, with spaces collapsed
 *     Two questions are the same when these are equal.
 *
 *   ticketHash(...fields) -> SHA-256 in hex
 *     Takes the raw values from Jira: description and criteria for a feature;
 *     description, steps and environment for a bug. A field Jira leaves out
 *     counts as null.
 *
 *   loadState(deps, key) -> state, or null when the file does not exist
 *     Throws T2prError 'state-invalid', which names the file and the problem.
 *
 *   saveState(deps, key, state) -> void
 *     Throws when the write fails. The error names a temporary file left behind.
 *
 *   countedRounds(state) -> list of rounds
 *
 *   settled(round, answers) -> true when every question of the round has a
 *     saved answer with the same number and text. answers is the content of
 *     answers.json, or null.
 *
 *   postingProblem(state, hash, answers = null) -> null when a post is allowed,
 *     or the reason. A settled round blocks nothing, but still counts toward
 *     the limit of rounds.
 *
 *   questionProblems(questions, state, { token, root }) -> { final, fixable }
 *     Two lists of reasons. fixable: other wording would help. No reason quotes
 *     a question.
 *
 *   nextRound(state, texts) -> { round, questions: [{ number, text }] }
 *
 *   commentText(key, round, questions) -> the Jira comment
 *
 * Files are read and written through deps.fs when it is set (for tests).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { T2prError, runFile, oneLine, stripBom, writeAtomic } = require('./config');

const MAX_ROUNDS = 2;
const MAX_QUESTIONS = 10;
const MAX_QUESTION_LENGTH = 500;
const STATES = ['posting', 'posted', 'refused', 'unknown'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';

// ---------------------------------------------------------------- file

const stateFile = (deps, key) => runFile(deps, key, 'questions.json');

function formatProblem(value) {
  if (!isObject(value) || !Array.isArray(value.rounds) || value.rounds.length === 0) {
    return '"rounds" must be a list with at least one entry';
  }
  for (const [index, round] of value.rounds.entries()) {
    const where = `round ${index + 1}`;
    if (!isObject(round)) return `${where} must be an object`;
    if (!STATES.includes(round.state)) return `${where}: "state" must be one of ${STATES.join(', ')}`;
    for (const name of ['time', 'ticketHash']) {
      if (!isText(round[name])) return `${where}: "${name}" must be text`;
    }
    if (round.commentId !== null && typeof round.commentId !== 'string') {
      return `${where}: "commentId" must be text or null`;
    }
    const isQuestion = (q) => isObject(q) && Number.isSafeInteger(q.number) && q.number > 0 && isText(q.text);
    if (!Array.isArray(round.questions) || round.questions.length === 0 || !round.questions.every(isQuestion)) {
      return `${where}: "questions" must be a list of { number, text } with at least one entry`;
    }
  }
  return null;
}

function loadState(deps, key) {
  const file = stateFile(deps, key);
  const invalid = (problem) => new T2prError('state-invalid', `cannot use the saved questions in ${file}: ${problem}`);
  let text;
  try {
    text = (deps.fs || fs).readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalid(error.code || oneLine(error.message));
  }
  let state;
  try {
    state = JSON.parse(stripBom(text));
  } catch {
    throw invalid('not valid JSON');
  }
  const problem = formatProblem(state);
  if (problem) throw invalid(problem);
  return state;
}

function saveState(deps, key, state) {
  const file = stateFile(deps, key);
  const leftovers = [];
  try {
    writeAtomic(deps.fs || fs, file, `${JSON.stringify(state, null, 2)}\n`, path.dirname(file), leftovers);
  } catch (error) {
    const left = leftovers.map((tmp) => `; a temporary file was left behind: ${tmp}`).join('');
    throw new Error(`cannot write ${file}: ${oneLine(error.message)}${left}`);
  }
}

// ---------------------------------------------------------------- rules

function ticketHash(...fields) {
  const normal = (value) => (value === undefined || value === null ? null : value.replace(/\r\n/g, '\n'));
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(fields.map(normal)))
    .digest('hex');
}

const countedRounds = (state) => (state === null ? [] : state.rounds.filter((round) => round.state !== 'refused'));

const comparable = (text) => text.trim().toLowerCase().replace(/\s+/g, ' ');

function settled(round, answers) {
  const saved = answers === null || answers === undefined ? [] : answers.answers;
  return round.questions.every((question) =>
    saved.some(
      (entry) => entry.postedNumber === question.number && comparable(entry.question) === comparable(question.text),
    ),
  );
}

function postingProblem(state, hash, answers = null) {
  const counted = countedRounds(state);
  const open = counted.filter((round) => !settled(round, answers));
  if (open.some((round) => round.state !== 'posted')) {
    return 'the outcome of an earlier post is unknown: check the ticket for the comment first';
  }
  if (counted.length >= MAX_ROUNDS) {
    return `${MAX_ROUNDS} rounds of questions were already posted`;
  }
  const last = counted[counted.length - 1];
  if (last && last.ticketHash === hash && !settled(last, answers)) {
    return 'the ticket text has not changed since the last round of questions';
  }
  return null;
}
const slashes = (text) => text.toLowerCase().replace(/\\/g, '/');

function questionProblems(questions, state, { token, root }) {
  const final = [];
  const fixable = [];
  if (questions.length === 0) final.push('there are no questions');
  if (questions.length > MAX_QUESTIONS) {
    final.push(`${questions.length} questions are too many: the limit is ${MAX_QUESTIONS}`);
  }

  const asked = new Set(countedRounds(state).flatMap((round) => round.questions.map((q) => comparable(q.text))));
  const folder = slashes(root).replace(/\/+$/, '');
  const forbidden = [
    ['the Jira token', (text) => Boolean(token) && text.includes(token)],
    ["the repository's folder path", (text) => folder !== '' && slashes(text).includes(folder)],
    ['a web address', (text) => text.includes('://')],
    ['a line break', (text) => /[\r\n\v\f\u0085\u2028\u2029]/.test(text)],
    ['"{", which Jira reads as formatting', (text) => text.includes('{')],
    ['"[~", which Jira reads as a user mention', (text) => text.includes('[~')],
  ];

  const seen = new Map();
  questions.forEach((text, index) => {
    const position = index + 1;
    const name = `question ${position}: `;
    const normal = comparable(text);
    if (normal === '') {
      fixable.push(`${name}it is blank`);
      return;
    }
    if (asked.has(normal)) final.push(`${name}it was already asked in an earlier round`);
    if (seen.has(normal)) fixable.push(`${name}it is the same as question ${seen.get(normal)}`);
    else seen.set(normal, position);
    if (text.length > MAX_QUESTION_LENGTH) {
      fixable.push(`${name}it has ${text.length} characters: the limit is ${MAX_QUESTION_LENGTH}`);
    }
    for (const [what, found] of forbidden) {
      if (found(text)) fixable.push(`${name}it contains ${what}`);
    }
  });
  return { final, fixable };
}

function nextRound(state, texts) {
  const counted = countedRounds(state);
  const last = Math.max(0, ...counted.flatMap((round) => round.questions.map((q) => q.number)));
  return {
    round: counted.length + 1,
    questions: texts.map((text, index) => ({ number: last + index + 1, text })),
  };
}

function commentText(key, round, questions) {
  return [
    `Questions before work on this ticket can continue (round ${round} of ${MAX_ROUNDS}).`,
    '',
    'Please copy the block below into the ticket description and fill in each answer. ' +
      'Replies in comments are not read. When the answers are in the description, tell the person who posted this comment. ' +
      `They will run /t2pr:start ${key} again. ` +
      'If you cannot edit the description, send them your answers instead.',
    '',
    'h3. Decisions',
    ...questions.flatMap(({ number, text }) => [`${number}. ${text}`, 'Answer:']),
  ].join('\n');
}

module.exports = {
  MAX_ROUNDS,
  stateFile,
  comparable,
  settled,
  ticketHash,
  loadState,
  saveState,
  countedRounds,
  postingProblem,
  questionProblems,
  nextRound,
  commentText,
};
