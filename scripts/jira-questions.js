'use strict';

/*
 * Posts one comment with numbered questions to a bug or feature ticket. The
 * only t2pr script that writes to Jira. Specs: docs/designs/t2pr-start-features.md
 * and docs/designs/t2pr-start-interactive.md.
 *
 *   node scripts/jira-questions.js --key <KEY> --questions-file <path> [--preview]
 *
 * Run it in the main checkout or the worktree. The file is a JSON list of
 * strings. The result is saved in .t2pr/runs/<KEY>/questions.json. Saved
 * answers (answers.json) can settle an earlier round.
 *
 * --preview runs every check, prints { round, comment } and exits 0. It writes
 * no state and sends nothing. Its failures use the exit codes below.
 *
 * stdout: exit 0 { round, commentId, file }; exits 3 and 12 { round, comment,
 *         file }, so that the comment can be shown. stderr: reasons, one per line.
 * Exit codes: 0 posted and saved. Nothing was sent: 2 arguments, settings,
 * credentials, origin or git; 4 the key belongs to another project or Jira
 * returned another key; 5 neither a bug nor a feature ticket; 6 the ticket
 * could not be read, or an unexpected error; 7 the state file or the answers
 * file cannot be read; 8 every problem is in the wording of a question; 10 a
 * posting rule or limit failed, the questions file is unusable, or the state
 * could not be saved. Sent: 3 Jira refused the comment, treated as not
 * created; 12 the result is unknown or was not saved, so the comment may exist.
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  realDeps,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  ticketKind,
  assertOriginMatches,
  mainCheckout,
  oneLine,
  stripBom,
} = require('./lib/config');
const { JiraFailure, scrubber, credentials, authHeaders, readIssue, textValue, postJson } = require('./lib/jira');
const {
  stateFile,
  ticketHash,
  loadState,
  saveState,
  postingProblem,
  questionProblems,
  nextRound,
  commentText,
} = require('./lib/questions');
const { loadAnswers } = require('./lib/run-record');

const USAGE = 'usage: jira-questions.js --key <KEY> --questions-file <path> [--preview]';
const MAX_FILE_BYTES = 64 * 1024;

// result, when set, is printed as JSON on stdout.
class Stop extends Error {
  constructor(exitCode, reasons, result) {
    super(reasons.join('; '));
    this.exitCode = exitCode;
    this.reasons = reasons;
    this.result = result;
  }
}

function parseArgs(argv) {
  const names = { '--key': 'key', '--questions-file': 'questionsFile' };
  const args = {};
  let preview = false;
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--preview') {
      if (preview) throw new Stop(2, [USAGE]);
      preview = true;
      i -= 1;
      continue;
    }
    const name = Object.prototype.hasOwnProperty.call(names, argv[i]) ? names[argv[i]] : null;
    if (!name || name in args || i + 1 >= argv.length) throw new Stop(2, [USAGE]);
    args[name] = argv[i + 1];
  }
  if (Object.keys(args).length !== 2) throw new Stop(2, [USAGE]);
  return { ...args, preview };
}

function readQuestions(deps, questionsFile) {
  const fsx = deps.fs || fs;
  const file = path.resolve(deps.cwd, questionsFile);
  let bytes;
  try {
    if (fsx.statSync(file).size <= MAX_FILE_BYTES) bytes = fsx.readFileSync(file);
  } catch (error) {
    throw new Stop(10, [`cannot read the questions file: ${error.code || oneLine(error.message)}`]);
  }
  if (!bytes || bytes.length > MAX_FILE_BYTES) {
    throw new Stop(10, [`the questions file is larger than ${MAX_FILE_BYTES} bytes`]);
  }
  let questions;
  try {
    questions = JSON.parse(stripBom(bytes.toString('utf8')));
  } catch {
    // Reported below.
  }
  if (!Array.isArray(questions) || !questions.every((text) => typeof text === 'string')) {
    throw new Stop(10, ['the questions file must hold a JSON list of strings']);
  }
  return questions;
}

// Every stop in here means that nothing was sent.
async function prepare(argv, deps) {
  const args = parseArgs(argv);
  const key = normalizeIssueKey(args.key);
  const { email, token } = credentials(deps.env);
  const config = loadConfig(deps, { fetch: false });
  assertOriginMatches(deps, config.gitRemote);
  assertKeyInProject(key, config.projectKey);
  const texts = readQuestions(deps, args.questionsFile);

  // Every field that either hash needs, in one request: the type is not known yet.
  const fieldIds = ['issuetype', 'description', 'environment'];
  for (const id of [config.stepsField, config.criteriaField]) {
    if (id && !fieldIds.includes(id)) fieldIds.push(id);
  }
  const { cloudId, issue } = await readIssue(deps, { site: config.jiraSite, key, fieldIds, email, token });
  const kind = ticketKind(issue.fields.issuetype.name, config);
  if (kind === null) {
    throw new Stop(5, [`${key} is neither a bug nor a feature ticket: questions are posted only for those types`]);
  }
  const custom = (id, name) => (id ? textValue(issue, key, id, `${name} (${id})`) : null);
  const description = textValue(issue, key, 'description');
  const hash =
    kind === 'feature'
      ? ticketHash(description, custom(config.criteriaField, 'criteria'))
      : ticketHash(description, custom(config.stepsField, 'steps'), textValue(issue, key, 'environment'));

  const answers = loadAnswers(deps, key);
  const state = loadState(deps, key);
  const blocked = postingProblem(state, hash, answers);
  const { final, fixable } = questionProblems(texts, state, { token: token.trim(), root: mainCheckout(deps) });
  const reasons = [...(blocked ? [blocked] : []), ...final, ...fixable];
  if (reasons.length > 0) throw new Stop(blocked || final.length > 0 ? 10 : 8, reasons);

  const { round, questions } = nextRound(state, texts);
  if (args.preview) return { preview: { round, comment: commentText(key, round, questions) } };
  const entry = {
    state: 'posting',
    time: new Date().toISOString(),
    ticketHash: hash,
    commentId: null,
    questions,
  };
  const earlier = state === null ? [] : [...state.rounds];
  if (earlier.length > 0 && earlier[earlier.length - 1].state === 'refused') earlier.pop();
  const save = (changes) => saveState(deps, key, { rounds: [...earlier, { ...entry, ...changes }] });

  const comment = commentText(key, round, questions);
  const file = stateFile(deps, key);
  try {
    save({});
  } catch (error) {
    if (error instanceof T2prError) throw error;
    throw new Stop(10, [error.message]);
  }
  const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/2/issue/${key}/comment`;
  return { key, round, comment, file, save, send: () => postJson(deps, url, authHeaders(email, token), { body: comment }, `posting questions to ${key}`) };
}

// From here on, an error means that the comment may exist.
async function post({ key, round, comment, file, save, send }) {
  const result = { round, comment, file };
  let commentId = null;
  let failure = null;
  try {
    const answer = await send();
    if (typeof answer.id === 'string' && answer.id !== '') commentId = answer.id;
    else failure = new JiraFailure('unreadable', undefined, `posting questions to ${key}: unreadable response (no comment id)`);
  } catch (error) {
    failure = error;
  }

  const refused = failure instanceof JiraFailure && (failure.kind === 'refused' || failure.kind === 'redirect');
  const reasons = [];
  if (failure) reasons.push(failure instanceof JiraFailure ? failure.message : 'unexpected error');
  try {
    save({ state: failure === null ? 'posted' : refused ? 'refused' : 'unknown', commentId });
  } catch (error) {
    if (failure === null) reasons.push(`the comment was posted with id ${commentId}`);
    throw new Stop(12, [...reasons, `the result could not be saved: ${error.message}`], result);
  }
  if (failure) throw new Stop(refused ? 3 : 12, reasons, result);
  return { round, commentId, file };
}

const EXIT_FOR_CODE = { 'key-mismatch': 4, 'state-invalid': 7, 'record-invalid': 7 };

async function run(argv, deps) {
  const scrub = scrubber(deps.env);
  // Scrubbed as values, so that the output stays valid JSON.
  const print = (result) =>
    deps.stdout(`${JSON.stringify(result, (name, value) => (typeof value === 'string' ? scrub(value) : value))}\n`);
  try {
    const prepared = await prepare(argv, deps);
    print(prepared.preview || (await post(prepared)));
    return 0;
  } catch (error) {
    let exitCode = 6;
    let reasons = ['unexpected error'];
    if (error instanceof Stop) {
      ({ exitCode, reasons } = error);
      if (error.result) print(error.result);
    } else if (error instanceof JiraFailure) {
      reasons = [error.message];
    } else if (error instanceof T2prError) {
      exitCode = EXIT_FOR_CODE[error.code] || 2;
      reasons = [error.message];
    }
    for (const reason of reasons) deps.stderr(`${scrub(reason).replace(/[\r\n]+/g, ' ')}\n`);
    return exitCode;
  }
}

module.exports = { run };

if (require.main === module) {
  run(process.argv.slice(2), realDeps()).then((code) => {
    process.exitCode = code;
  });
}
