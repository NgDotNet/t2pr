'use strict';

/*
 * Reads one Jira ticket from the configured site. Spec: docs/designs/t2pr-start.md.
 *
 *   node scripts/jira-fetch.js <KEY>      run from the repository root
 *
 * stdout: one JSON object { key, site, account, type, kind, summary, description,
 *         environment, steps, ticketHash, questions, truncated }. kind is "bug"
 *         or "feature". A feature also has criteria (text or null). questions
 *         is null, or { file, countedRounds, canPost, reason, asked: [{ number,
 *         text, state }] }. ticketHash is computed from the raw description and
 *         criteria of a feature, or description, steps and environment of a
 *         bug. See docs/designs/t2pr-start-features.md and
 *         t2pr-start-interactive.md. stderr: one line on failure.
 * Exit codes: 0 success, 2 configuration or credentials missing (or a bad key),
 * 3 Jira refused the request or the issue was not found, 4 key does not belong
 * to the project, 5 not a bug or an enabled feature type, 6 network error,
 * timeout, 429, 5xx or unreadable response, 7 the saved questions
 * (questions.json) or answers (answers.json) cannot be read.
 */

const {
  CONFIG_FILE,
  realDeps,
  T2prError,
  normalizeIssueKey,
  assertKeyInProject,
  loadConfig,
  ticketKind,
  assertOriginMatches,
} = require('./lib/config');
const { JiraFailure, scrubber, credentials, readIssue, textValue } = require('./lib/jira');
const { stateFile, loadState, ticketHash, countedRounds, postingProblem } = require('./lib/questions');
const { loadAnswers } = require('./lib/run-record');

const MAX_FIELD_LENGTH = 30000;

class Failure extends Error {
  constructor(exitCode, reason) {
    super(reason);
    this.exitCode = exitCode;
  }
}

// Cuts to the limit without leaving half of a surrogate pair.
function cut(text) {
  const last = text.charCodeAt(MAX_FIELD_LENGTH - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_FIELD_LENGTH - 1 : MAX_FIELD_LENGTH;
  return text.slice(0, end);
}

async function fetchTicket(argv, deps, scrub) {
  if (argv.length !== 1) {
    throw new Failure(2, 'usage: jira-fetch.js <KEY> (exactly one issue key)');
  }
  const key = normalizeIssueKey(argv[0]);
  const { email, token } = credentials(deps.env);
  const config = loadConfig(deps);
  assertOriginMatches(deps, config.gitRemote);
  assertKeyInProject(key, config.projectKey);
  const site = config.jiraSite;

  const fieldIds = ['issuetype', 'summary', 'description', 'environment'];
  if (config.stepsField) fieldIds.push(config.stepsField);
  // Asked for on every ticket, since the type is not known yet.
  if (config.criteriaField && !fieldIds.includes(config.criteriaField)) fieldIds.push(config.criteriaField);
  const { issue } = await readIssue(deps, { site, key, fieldIds, email, token });

  const type = issue.fields.issuetype.name;
  const kind = ticketKind(type, config);
  if (kind === null) {
    const shown = scrub(type).replace(/[\p{Cc}\s]+/gu, ' ').trim();
    const reason =
      config.featureTypes.length > 0
        ? 'which is neither a bug nor a feature: not supported'
        : `which is not a bug. If it is a feature, add its type to featureTypes in ${CONFIG_FILE} and run again`;
    throw new Failure(5, `${key} has type "${shown}", ${reason}`);
  }

  const truncated = [];
  const rawField = (name, id) => (id ? textValue(issue, key, id, id === name ? name : `${name} (${id})`) : null);
  const textField = (name, id) => {
    const value = rawField(name, id);
    if (value === null) return null;
    // Scrubbed before cutting, so that no part of the token is left at the end.
    const text = scrub(value);
    if (text.length <= MAX_FIELD_LENGTH) return text;
    truncated.push(name);
    return cut(text);
  };

  const ticket = {
    key,
    site,
    account: scrub(email),
    type: scrub(type),
    kind,
    summary: textField('summary', 'summary'),
    description: textField('description', 'description'),
    environment: textField('environment', 'environment'),
    steps: textField('steps', config.stepsField),
  };
  let hash;
  if (kind === 'feature') {
    ticket.criteria = textField('criteria', config.criteriaField);
    hash = ticketHash(rawField('description', 'description'), rawField('criteria', config.criteriaField));
  } else {
    hash = ticketHash(
      rawField('description', 'description'),
      rawField('steps', config.stepsField),
      rawField('environment', 'environment'),
    );
  }
  ticket.ticketHash = hash;
  ticket.questions = savedQuestions(deps, key, hash, scrub);
  return { ...ticket, truncated };
}

// What was already asked on this machine, or null.
function savedQuestions(deps, key, hash, scrub) {
  // Read first, so that a damaged file is reported even without questions.
  const answers = loadAnswers(deps, key);
  const state = loadState(deps, key);
  if (state === null) return null;
  const reason = postingProblem(state, hash, answers);
  return {
    file: stateFile(deps, key),
    countedRounds: countedRounds(state).length,
    canPost: reason === null,
    reason,
    asked: state.rounds.flatMap((round) =>
      round.questions.map(({ number, text }) => ({
        number,
        text: scrub(text),
        state: round.state === 'posting' ? 'unknown' : round.state,
      })),
    ),
  };
}

async function run(argv, deps) {
  const scrub = scrubber(deps.env);
  try {
    const ticket = await fetchTicket(argv, deps, scrub);
    deps.stdout(`${JSON.stringify(ticket)}\n`);
    return 0;
  } catch (error) {
    let exitCode = 6;
    let reason = 'unexpected error';
    if (error instanceof Failure) {
      exitCode = error.exitCode;
      reason = error.message;
    } else if (error instanceof JiraFailure) {
      // A refusal or a redirect is final; anything else may pass.
      exitCode = error.kind === 'refused' || error.kind === 'redirect' ? 3 : 6;
      reason = error.message;
    } else if (error instanceof T2prError) {
      exitCode = { 'key-mismatch': 4, 'state-invalid': 7, 'record-invalid': 7 }[error.code] || 2;
      reason = error.message;
    }
    deps.stderr(`${scrub(reason).replace(/[\r\n]+/g, ' ')}\n`);
    return exitCode;
  }
}

module.exports = { run };

if (require.main === module) {
  run(process.argv.slice(2), realDeps()).then((code) => {
    process.exitCode = code;
  });
}
